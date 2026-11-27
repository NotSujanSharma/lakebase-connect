import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { TOOLS } from '../src/ai/tools';

const root = path.join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

function normalize(schema: Record<string, unknown>): unknown {
  const { $schema: _s, additionalProperties: _a, ...rest } = schema;
  const props = (rest.properties ?? {}) as Record<string, Record<string, unknown>>;
  const properties = Object.fromEntries(
    Object.entries(props).map(([k, v]) => {
      const { minimum: _min, maximum: _max, ...p } = v;
      return [k, p];
    }),
  );
  const required = rest.required as string[] | undefined;
  return { type: 'object', properties, ...(required?.length ? { required: [...required].sort() } : {}) };
}

test('every MCP tool has a matching Language Model Tool in package.json with the same input schema', () => {
  const contributed = pkg.contributes.languageModelTools as Array<{ name: string; inputSchema: Record<string, unknown>; modelDescription: string }>;
  assert.equal(contributed.length, TOOLS.length);
  for (const tool of TOOLS) {
    const lm = contributed.find((t) => t.name === `lakebase_${tool.name}`);
    assert.ok(lm, `missing languageModelTools entry for ${tool.name}`);
    assert.equal(lm.modelDescription, tool.description, `${tool.name} description differs`);
    const fromZod = z.toJSONSchema(z.object(tool.inputSchema)) as Record<string, unknown>;
    assert.deepEqual(normalize(lm.inputSchema), normalize(fromZod), `${tool.name} schema differs`);
  }
});

test('every contributed command is registered, and every registered command is contributed', () => {
  const source = readFileSync(path.join(root, 'src', 'commands.ts'), 'utf8');
  const registered = new Set([...source.matchAll(/'(lakebaseConnect\.[A-Za-z]+)': \(/g)].map((m) => m[1]));
  const contributed = new Set((pkg.contributes.commands as Array<{ command: string }>).map((c) => c.command));
  assert.deepEqual([...registered].sort(), [...contributed].sort());
});

test('no setting can hold a secret, and security settings cannot be set by a workspace', () => {
  const props = pkg.contributes.configuration.properties as Record<string, { scope?: string }>;
  for (const key of Object.keys(props)) {
    assert.doesNotMatch(key, /secret|password|token/i, key);
  }
  for (const key of ['lakebaseConnect.mcp.allowWrites', 'lakebaseConnect.mcp.allowedConnections', 'lakebaseConnect.tls.allowInvalidCertificates']) {
    assert.equal(props[key].scope, 'application', key);
  }
  for (const key of ['lakebaseConnect.databricksCliPath', 'lakebaseConnect.tls.caFile']) {
    assert.equal(props[key].scope, 'machine', key);
  }
});

test('cannot be published to npm by accident, and activates only on demand', () => {
  assert.equal(pkg.private, true);
  assert.deepEqual(pkg.activationEvents, []);
  assert.equal(pkg.contributes.mcpServerDefinitionProviders[0].id, 'lakebaseConnect.mcp');
});

test('has what the Marketplace needs', () => {
  assert.equal(pkg.publisher, 'notsujansharma');
  assert.equal(pkg.license, 'MIT');
  assert.match(pkg.repository.url, /^https:\/\/github\.com\//);
  assert.ok(readFileSync(path.join(root, pkg.icon)).length > 0);
  assert.ok(readFileSync(path.join(root, 'LICENSE'), 'utf8').startsWith('MIT License'));
});
