import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { registerCodehedronTools } from './tools/index.js';

// Stateless Streamable-HTTP MCP endpoint: one server + transport per request
// (Cloud Run autoscaling-friendly — no session affinity required). The
// Express `authenticateApiKey` middleware has already attached req.user by
// the time this handler runs.
export function createMcpRequestHandler() {
  return async function mcpRequestHandler(req, res) {
    // Only POST (JSON-RPC) is meaningful in stateless mode; GET/DELETE are
    // answered by the transport itself (405) since there is no session.
    if (req.method !== 'POST') {
      return res.status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed' },
        id: null,
      });
    }
    try {
      const server = createMcpServerForUser(req.user);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless
        enableJsonResponse: true,
      });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('MCP request error:', err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  };
}

export function createMcpServerForUser(user) {
  const server = new McpServer(
    { name: 'codehedron', version: '1.0.0' },
    {
      instructions: [
        'CodeHedron is a 3D code-architecture visualization tool. GitHub repositories are scanned into "Faerie" diagrams: typed nodes (components, functions, services, stores) connected by data-flow / control-flow edges, rendered as an explorable 3D scene.',
        'Use the read tools to answer architecture questions about a scanned repository (what a node is, what depends on it, shortest data-flow paths, architectural communities).',
        'Use the plan tools to work as an agent on a space plan: claim the next task, heartbeat while working, then finish (submit a workflow ticket) or release with an error.',
        'All tools are scoped by spaceId. Access follows the same rules as the web app (owner / shared / public spaces).',
      ].join('\n'),
    }
  );
  registerCodehedronTools(server, user);
  return server;
}
