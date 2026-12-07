import { z } from 'zod';
import pool from '../../db.js';
import {
  McpToolError,
  assertSpaceReadable,
  loadSpaceGraph,
  traverseEdges,
  findShortestPath,
} from './data.js';

function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

export function registerGraphTools(server, user) {
  const userId = user?.sub || null;

  server.registerTool(
    'list_spaces',
    {
      title: 'List spaces',
      description:
        'List the CodeHedron spaces the authenticated user can read (owned, shared with them, or shared with one of their organizations).',
      inputSchema: {},
    },
    async () => {
      const result = await pool.query(
        `SELECT DISTINCT s.id, s.name, s.slug, s.is_public, s.owner_id, s.updated_at
           FROM spaces s
           LEFT JOIN org_members m ON m.user_id = $1
          WHERE s.owner_id = $1
             OR s.shared_with @> $2::jsonb
             OR (m.org_id IS NOT NULL AND s.shared_with_orgs ? m.org_id::text)
          ORDER BY s.updated_at DESC
          LIMIT 100`,
        [userId, JSON.stringify([userId || ''])]
      );
      return json({ spaces: result.rows });
    }
  );

  server.registerTool(
    'get_space_graph',
    {
      title: 'Get space graph',
      description:
        'Get the architecture graph of a space: typed nodes (with code file paths) and labelled edges. Capped at 2000 nodes — prefer search_nodes/get_dependencies for large spaces.',
      inputSchema: { spaceId: z.string().describe('Space id (uuid)') },
    },
    async ({ spaceId }) => {
      await assertSpaceReadable(spaceId, userId);
      const graph = await loadSpaceGraph(spaceId);
      return json({
        nodes: [...graph.nodes.values()],
        edges: graph.edges,
        truncated: graph.truncated,
      });
    }
  );

  server.registerTool(
    'search_nodes',
    {
      title: 'Search nodes',
      description: 'Search graph nodes by name or id (case-insensitive substring).',
      inputSchema: {
        spaceId: z.string().describe('Space id (uuid)'),
        query: z.string().describe('Name or id substring to search for'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 25)'),
      },
    },
    async ({ spaceId, query, limit }) => {
      await assertSpaceReadable(spaceId, userId);
      const cap = Math.min(Math.max(limit ?? 25, 1), 50);
      const result = await pool.query(
        `SELECT id,
                type,
                header_text,
                content,
                metadata->'merfolkData' AS md
           FROM objects
          WHERE space_id = $1
            AND metadata->'merfolkData' IS NOT NULL
            AND (
              metadata->'merfolkData'->>'nodeId' ILIKE $2
              OR header_text ILIKE $2
              OR content ILIKE $2
              OR metadata->'merfolkData'->>'codeFilePath' ILIKE $2
            )
          ORDER BY created_at ASC
          LIMIT $3`,
        [spaceId, `%${query}%`, cap]
      );
      const nodes = result.rows.map((row) => {
        const md = row.md || {};
        return {
          nodeId: md.nodeId || row.id,
          objectId: row.id,
          label: row.header_text || row.content || (md.nodeId || row.id),
          nodeType: md.nodeType || null,
          objectType: row.type,
          codeFilePath: md.codeFilePath || null,
          isContainer: !!md.isContainer,
          planned: !!md.planned,
        };
      });
      return json({ query, count: nodes.length, nodes });
    }
  );

  server.registerTool(
    'get_node_info',
    {
      title: 'Get node info',
      description:
        'Get one graph node: type, code file path + line range, parent/children, and its direct connections (labelled, with neighbour node ids).',
      inputSchema: {
        spaceId: z.string().describe('Space id (uuid)'),
        nodeId: z.string().describe('Node id from the architecture graph'),
      },
    },
    async ({ spaceId, nodeId }) => {
      await assertSpaceReadable(spaceId, userId);
      const graph = await loadSpaceGraph(spaceId);
      const node = graph.nodes.get(nodeId);
      if (!node) throw new McpToolError('not_found', `Node not found: ${nodeId}`);

      const direct = graph.edges.filter(
        (e) => e.source === nodeId || e.target === nodeId
      );
      return json({
        node,
        parent: node.parentNodeId ? graph.nodes.get(node.parentNodeId) || null : null,
        children: [...graph.nodes.values()].filter((n) => n.parentNodeId === nodeId),
        connections: {
          outbound: direct
            .filter((e) => e.source === nodeId)
            .map((e) => ({ edgeId: e.id, to: e.target, toLabel: graph.nodes.get(e.target)?.label, label: e.label, connectionType: e.connectionType })),
          inbound: direct
            .filter((e) => e.target === nodeId)
            .map((e) => ({ edgeId: e.id, from: e.source, fromLabel: graph.nodes.get(e.source)?.label, label: e.label, connectionType: e.connectionType })),
        },
      });
    }
  );

  server.registerTool(
    'get_dependencies',
    {
      title: 'Get dependencies',
      description:
        'Traverse the graph from a node: upstream (what feeds it), downstream (what it feeds), or both. Returns visited nodes per depth and the traversed edges.',
      inputSchema: {
        spaceId: z.string().describe('Space id (uuid)'),
        nodeId: z.string().describe('Node id to traverse from'),
        direction: z.enum(['upstream', 'downstream', 'both']).optional().describe('Traversal direction (default both)'),
        maxDepth: z.number().int().min(1).max(20).optional().describe('Traversal depth cap (default 20)'),
      },
    },
    async ({ spaceId, nodeId, direction, maxDepth }) => {
      await assertSpaceReadable(spaceId, userId);
      const graph = await loadSpaceGraph(spaceId);
      if (!graph.nodes.has(nodeId)) {
        throw new McpToolError('not_found', `Node not found: ${nodeId}`);
      }
      const { visited, pathEdges } = traverseEdges(graph.edges, nodeId, {
        direction: direction ?? 'both',
        maxDepth: maxDepth ?? 20,
      });
      return json({
        nodeId,
        direction: direction ?? 'both',
        nodes: [...visited.entries()].map(([id, depth]) => ({
          nodeId: id,
          depth,
          label: graph.nodes.get(id)?.label,
          nodeType: graph.nodes.get(id)?.nodeType,
          codeFilePath: graph.nodes.get(id)?.codeFilePath,
        })),
        edges: pathEdges,
      });
    }
  );

  server.registerTool(
    'find_path',
    {
      title: 'Find data-flow path',
      description: 'Shortest connection path between two nodes (BFS over edges).',
      inputSchema: {
        spaceId: z.string().describe('Space id (uuid)'),
        source: z.string().describe('Start node id'),
        target: z.string().describe('End node id'),
      },
    },
    async ({ spaceId, source, target }) => {
      await assertSpaceReadable(spaceId, userId);
      const graph = await loadSpaceGraph(spaceId);
      if (!graph.nodes.has(source)) throw new McpToolError('not_found', `Node not found: ${source}`);
      if (!graph.nodes.has(target)) throw new McpToolError('not_found', `Node not found: ${target}`);
      const path = findShortestPath(graph.edges, source, target);
      if (!path) {
        return json({ found: false, source, target, message: 'No connection path between the nodes' });
      }
      return json({
        found: true,
        source,
        target,
        length: path.length,
        path: path.map((step) => ({
          from: step.from,
          fromLabel: graph.nodes.get(step.from)?.label,
          to: step.to,
          toLabel: graph.nodes.get(step.to)?.label,
          edgeId: step.edgeId,
          label: step.label,
        })),
      });
    }
  );

  server.registerTool(
    'detect_communities',
    {
      title: 'Detect architectural communities',
      description:
        'Run Louvain community detection over the space graph to find subsystem clusters. Returns communities with their member node ids.',
      inputSchema: {
        spaceId: z.string().describe('Space id (uuid)'),
      },
    },
    async ({ spaceId }) => {
      await assertSpaceReadable(spaceId, userId);
      const graph = await loadSpaceGraph(spaceId);
      const { detectCommunitiesSync } = await import(
        '../../../src/services/context/communityDetection.js'
      );
      const assignments = detectCommunitiesSync([
        {
          nodes: graph.nodes,
          connections: new Map(
            graph.edges.map((edge) => [
              edge.id,
              {
                source: edge.source,
                target: edge.target,
                type: edge.connectionType || 'DataFlow',
              },
            ])
          ),
        },
      ]);

      const communities = new Map();
      for (const [nodeId, communityId] of assignments) {
        if (!communities.has(communityId)) communities.set(communityId, []);
        communities.get(communityId).push(nodeId);
      }
      return json({
        communityCount: communities.size,
        communities: [...communities.entries()].map(([id, members]) => ({
          id,
          size: members.length,
          members: members.slice(0, 50),
          membersTruncated: members.length > 50,
        })),
      });
    }
  );
}
