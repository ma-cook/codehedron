// MCP smoke harness for the CodeHedron MCP server.
//
// Mode 1 (default, no infra needed): in-process protocol check. Spins up the
// real McpServer over an in-memory transport pair with a stub user and
// verifies the initialize handshake, the full tool list, and that a tool call
// flows through registration + zod validation (a DB-backed call fails with an
// error RESULT, not a crash).
//
// Mode 2 (live): set MCP_SMOKE_URL (e.g. http://localhost:8080/mcp) and
// MCP_SMOKE_KEY (a chd_… API key) to run the same checks over real HTTP with
// a real database.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const EXPECTED_TOOLS = [
  // graph / spaces
  'list_spaces',
  'get_space_graph',
  'search_nodes',
  'get_node_info',
  'get_dependencies',
  'find_path',
  'detect_communities',
  // plans / workflow (worker surface)
  'list_plans',
  'get_plan',
  'create_plan',
  'add_task',
  'update_task_status',
  'claim_next_task',
  'heartbeat_task',
  'finish_task',
  'release_task',
  'submit_workflow_ticket',
  'get_workflow_ticket',
  'list_workflow_tickets',
  // scans
  'list_scan_jobs',
  'get_scan_job',
];

let failures = 0;
const check = (name, cond, detail) => {
  if (cond) console.log(`PASS ${name}`);
  else { failures++; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

const stubUser = { sub: 'smoke-user', name: 'Smoke', email: 'smoke@test' };

const { createMcpServerForUser } = await import('../src/mcp/transport.js');

const server = createMcpServerForUser(stubUser);
const client = new Client({ name: 'mcp-smoke', version: '1.0.0' });
const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

const tools = await client.listTools();
const names = tools.tools.map((t) => t.name);
for (const expected of EXPECTED_TOOLS) {
  check(`tool registered: ${expected}`, names.includes(expected));
}
check('no unexpected tools', names.length === EXPECTED_TOOLS.length, names.join(', '));

// Tool-call pipeline: get_node_info with a valid-shaped call must reach the
// DB layer and fail as a tool ERROR result (no DB in smoke mode), proving
// zod parsing, auth-shaped user, and handler dispatch all work.
const call = await client.callTool({
  name: 'get_node_info',
  arguments: { spaceId: '00000000-0000-0000-0000-000000000000', nodeId: 'x' },
});
check('tool call returns error result without DB (not a crash)', call.isError === true, JSON.stringify(call).slice(0, 200));

// Zod validation: missing required args must be rejected by the schema.
const badCall = await client.callTool({ name: 'search_nodes', arguments: {} });
check('schema validation rejects missing args', badCall.isError === true, JSON.stringify(badCall).slice(0, 200));

await client.close();

// Live mode
if (process.env.MCP_SMOKE_URL && process.env.MCP_SMOKE_KEY) {
  const url = process.env.MCP_SMOKE_URL;
  const key = process.env.MCP_SMOKE_KEY;
  let nextId = 1;
  const rpc = async (method, params) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'mcp-smoke-http', version: '1.0.0' },
  });
  check('live initialize', init.status === 200 && !!init.body?.result?.serverInfo, JSON.stringify(init.body).slice(0, 200));

  const list = await rpc('tools/list', {});
  const liveNames = (list.body?.result?.tools || []).map((t) => t.name);
  check('live tools/list', EXPECTED_TOOLS.every((n) => liveNames.includes(n)), liveNames.join(', '));

  const unauthorized = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'tools/list' }),
  });
  check('live rejects missing auth', unauthorized.status === 401, `status=${unauthorized.status}`);
}

console.log(failures ? `\n${failures} FAILURES` : '\nALL PASS');
process.exit(failures ? 1 : 0);
