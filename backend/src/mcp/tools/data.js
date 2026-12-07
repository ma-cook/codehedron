import pool from '../../db.js';
import {
  getSpaceAccess,
  canReadSpace,
  canWriteSpace,
} from '../../auth/spaceAccess.js';

// Shared data helpers for the CodeHedron MCP tools.

// Tool-facing error carrying an HTTP-ish code the tool layer maps onto
// isError content messages.
export class McpToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 'invalid' | 'not_found' | 'forbidden'
  }
}

export async function assertSpaceReadable(spaceId, userId) {
  const space = await getSpaceAccess(spaceId, userId);
  if (!space) throw new McpToolError('not_found', 'Space not found');
  if (!canReadSpace(space, userId)) {
    throw new McpToolError('forbidden', 'Access denied for this space');
  }
  return space;
}

export async function assertSpaceWritable(spaceId, userId) {
  const space = await getSpaceAccess(spaceId, userId);
  if (!space) throw new McpToolError('not_found', 'Space not found');
  if (!canWriteSpace(space, userId)) {
    throw new McpToolError('forbidden', 'Write access denied for this space');
  }
  return space;
}

export async function resolvePlanForTools(planId) {
  const result = await pool.query(`SELECT * FROM plans WHERE id = $1`, [planId]);
  const plan = result.rows[0];
  if (!plan) throw new McpToolError('not_found', 'Plan not found');
  return plan;
}

// The node view used across graph tools. Nodes are objects carrying a
// merfolkData block (scan-generated); label falls back to header text, then
// content, then the node id.
const GRAPH_NODE_CAP = 2000;
const GRAPH_EDGE_CAP = 20000;

export async function loadSpaceGraph(spaceId) {
  const nodesResult = await pool.query(
    `SELECT id,
            type,
            header_text,
            content,
            metadata->'merfolkData' AS md
       FROM objects
      WHERE space_id = $1
      ORDER BY created_at ASC
      LIMIT $2`,
    [spaceId, GRAPH_NODE_CAP]
  );

  const nodes = new Map();
  for (const row of nodesResult.rows) {
    const md = row.md || {};
    const nodeId = md.nodeId || row.id;
    if (!nodeId) continue;
    if (nodes.has(nodeId)) continue;
    nodes.set(nodeId, {
      objectId: row.id,
      nodeId,
      label:
        (row.header_text && String(row.header_text)) ||
        (row.content && String(row.content)) ||
        nodeId,
      nodeType: md.nodeType || null,
      objectType: row.type,
      codeFilePath: md.codeFilePath || null,
      isContainer: !!md.isContainer,
      parentNodeId: md.parentNodeId || null,
      planned: !!md.planned,
    });
  }

  const edgesResult = await pool.query(
    `SELECT id, start_obj, end_obj, start_data, end_data, text, metadata, line_style
       FROM connections
      WHERE space_id = $1
      LIMIT $2`,
    [spaceId, GRAPH_EDGE_CAP]
  );

  // Edges reference object ids; map back to node ids via the object rows.
  const objectIdToNode = new Map();
  for (const node of nodes.values()) {
    objectIdToNode.set(node.objectId, node.nodeId);
  }

  const edges = [];
  for (const row of edgesResult.rows) {
    const source = objectIdToNode.get(row.start_obj);
    const target = objectIdToNode.get(row.end_obj);
    if (!source || !target) continue;
    const startData = row.start_data || {};
    const endData = row.end_data || {};
    edges.push({
      id: row.id,
      source,
      target,
      label: row.text || startData.label || endData.label || null,
      connectionType:
        row.metadata?.connectionType ||
        startData.type ||
        endData.type ||
        null,
      lineStyle: row.line_style || 'straight',
    });
  }

  return {
    nodes,
    edges,
    truncated: nodesResult.rows.length >= GRAPH_NODE_CAP,
  };
}

// Breadth-first traversal over the edge list.
export function traverseEdges(edges, startNodeId, { direction = 'both', maxDepth = 20 } = {}) {
  const forward = new Map();
  const backward = new Map();
  for (const edge of edges) {
    if (!forward.has(edge.source)) forward.set(edge.source, []);
    if (!backward.has(edge.target)) backward.set(edge.target, []);
    forward.get(edge.source).push(edge);
    backward.get(edge.target).push(edge);
  }

  const frontier = [{ id: startNodeId, depth: 0 }];
  const visited = new Map([[startNodeId, 0]]);
  const pathEdges = [];

  while (frontier.length > 0) {
    const current = frontier.shift();
    if (current.depth >= maxDepth) continue;
    const candidates =
      direction === 'upstream'
        ? (backward.get(current.id) || []).map((e) => ({ via: e, next: e.source }))
        : direction === 'downstream'
          ? (forward.get(current.id) || []).map((e) => ({ via: e, next: e.target }))
          : [
              ...(forward.get(current.id) || []).map((e) => ({ via: e, next: e.target })),
              ...(backward.get(current.id) || []).map((e) => ({ via: e, next: e.source })),
            ];
    for (const { via, next } of candidates) {
      if (visited.has(next)) continue;
      visited.set(next, current.depth + 1);
      pathEdges.push({ from: via.source, to: via.target, edgeId: via.id, label: via.label });
      frontier.push({ id: next, depth: current.depth + 1 });
    }
  }

  visited.delete(startNodeId);
  return { visited, pathEdges };
}

// Shortest path (edge count) between two nodes.
export function findShortestPath(edges, sourceId, targetId) {
  const adjacency = new Map();
  for (const edge of edges) {
    if (!adjacency.has(edge.source)) adjacency.set(edge.source, []);
    adjacency.get(edge.source).push(edge);
  }

  const queue = [{ id: sourceId, path: [] }];
  const visited = new Set([sourceId]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current.id === targetId) return current.path;
    for (const edge of adjacency.get(current.id) || []) {
      if (visited.has(edge.target)) continue;
      visited.add(edge.target);
      queue.push({
        id: edge.target,
        path: [...current.path, { from: edge.source, to: edge.target, edgeId: edge.id, label: edge.label }],
      });
    }
  }
  return null;
}
