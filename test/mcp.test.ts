import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LakebaseMcpServer } from '../src/ai/mcpServer';
import { AiContext, AiSettings, callTool } from '../src/ai/tools';
import { ConnectionStore } from '../src/connections';
import { LakebaseService } from '../src/service';
import { MemorySecrets, MemoryState } from './helpers';

async function context(allowedConnections: string[] = []): Promise<{ ctx: AiContext; logs: string[] }> {
  const store = new ConnectionStore(new MemoryState(), new MemorySecrets());
  await store.add({ name: 'dev', authMode: 'azure-spn', host: 'https://adb-1.2.azuredatabricks.net', tenantId: 't', clientId: 'c', lakebaseType: 'autoscaling', endpoint: 'projects/p/branches/b/endpoints/e' }, 'very-secret-value');
  await store.add({ name: 'prod', authMode: 'azure-cli', host: 'https://adb-3.4.azuredatabricks.net', lakebaseType: 'autoscaling', endpoint: 'projects/q/branches/b/endpoints/e' });
  const logs: string[] = [];
  const settings: AiSettings = { allowWrites: false, allowedConnections, maxRows: 200, queryTimeoutSeconds: 30, maxResultChars: 60000 };
  const service = {} as LakebaseService; // Never reached by these tests.
  const ctx: AiContext = {
    store,
    service,
    active: () => undefined,
    settings: () => settings,
    confirmWrite: async () => false,
    onNotAllowed: (name) => logs.push(`not allowed: ${name}`),
    log: (line) => logs.push(line),
  };
  return { ctx, logs };
}

function rawPost(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
}

test('MCP server: loopback only, bearer token required, Host header checked', async () => {
  const { ctx } = await context();
  const server = new LakebaseMcpServer(ctx, '0.0.0-test');
  const url = await server.start();
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(await rawPost(url, {}), 401);
    assert.equal(await rawPost(url, { Authorization: 'Bearer wrong' }), 401);
    assert.equal(await rawPost(url, { Authorization: `Bearer ${server.token}`, Host: 'evil.example:80' }), 403);
  } finally {
    await server.stop();
  }
});

test('MCP server: lists the tools and answers list_connections without secrets', async () => {
  const { ctx } = await context(['dev']);
  const server = new LakebaseMcpServer(ctx, '0.0.0-test');
  const url = await server.start();
  const client = new Client({ name: 'test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${server.token}` } } }));
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((t) => t.name).sort(),
      ['describe_table', 'explain_query', 'get_active_connection', 'list_connections', 'list_databases', 'list_schemas', 'list_tables', 'run_query'],
    );
    const result = await client.callTool({ name: 'list_connections', arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.ok(!text.includes('very-secret-value'));
    const list = JSON.parse(text);
    assert.deepEqual(list.map((c: { name: string; aiAllowed: boolean }) => [c.name, c.aiAllowed]), [['dev', true], ['prod', false]]);
    assert.equal(server.requestCount > 0, true);
  } finally {
    await client.close();
    await server.stop();
  }
});

test('tools refuse connections that are not on the allow list, and ask the user', async () => {
  const { ctx, logs } = await context(['dev']);
  const result = await callTool('run_query', { sql: 'select 1', connection: 'prod' }, ctx, 'MCP');
  assert.equal(result.isError, true);
  assert.match(result.text, /not allowed/);
  assert.deepEqual(logs, ['not allowed: prod']);
});

test('tools need an active connection or a name', async () => {
  const { ctx } = await context(['*']);
  const result = await callTool('list_databases', {}, ctx, 'MCP');
  assert.equal(result.isError, true);
  assert.match(result.text, /no active Lakebase connection/);
});

test('tool arguments are validated', async () => {
  const { ctx } = await context(['*']);
  const result = await callTool('run_query', { sql: 42 }, ctx, 'MCP');
  assert.equal(result.isError, true);
  assert.match(result.text, /Invalid arguments/);
});

test('explain_query refuses ANALYZE while writes are off, and the guard runs before any connection', async () => {
  const { ctx } = await context(['dev']);
  const analyze = await callTool('explain_query', { sql: 'select 1', connection: 'dev', analyze: true }, ctx, 'MCP');
  assert.match(analyze.text, /only allowed when the user turns on AI writes/);
  const multi = await callTool('run_query', { sql: 'select 1; drop table x', connection: 'dev' }, ctx, 'MCP');
  assert.match(multi.text, /one SQL statement/);
  const tx = await callTool('run_query', { sql: 'commit', connection: 'dev' }, ctx, 'MCP');
  assert.match(tx.text, /not allowed from AI tools/);
});
