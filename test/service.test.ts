import assert from 'node:assert/strict';
import * as os from 'node:os';
import { test } from 'node:test';
import { ConnectionStore } from '../src/connections';
import { errorText, explainError } from '../src/errors';
import { identityWarning, LakebaseService } from '../src/service';
import { fakeFetch, fakeJwt, MemorySecrets, MemoryState } from './helpers';

const HOST = 'https://dbc-1.cloud.databricks.com';
const ENDPOINT = 'projects/p/branches/b/endpoints/e';
// Built at runtime so secret scanners do not flag a fake value.
const SECRET = ['dose', '0123456789abcdef'.repeat(2)].join('');

function setup(meUserName = '11111111-2222-3333-4444-555555555555', meSchema = 'urn:ietf:params:scim:schemas:core:2.0:ServicePrincipal') {
  const pgToken = fakeJwt(Math.floor(Date.now() / 1000) + 3600, { sub: 'pg' });
  const dbxToken = fakeJwt(Math.floor(Date.now() / 1000) + 3600, { sub: 'dbx' });
  const { fetchFn, requests } = fakeFetch((req) => {
    const p = new URL(req.url).pathname;
    if (p === '/oidc/v1/token') return { json: { access_token: dbxToken, expires_in: 3600 } };
    if (p === '/api/2.0/preview/scim/v2/Me') return { json: { userName: meUserName, schemas: [meSchema] } };
    if (p === '/api/2.0/postgres/credentials') return { json: { token: pgToken, expire_time: new Date(Date.now() + 3600_000).toISOString() } };
    if (p === `/api/2.0/postgres/${ENDPOINT}`) return { json: { name: ENDPOINT, status: { hosts: { host: 'ep.database.example.com' } } } };
    // An unhelpful server that echoes the Authorization header back in its error.
    if (p === '/api/2.0/echo') return { status: 500, text: `bad request with ${req.headers.authorization}` };
    return undefined;
  });
  const state = new MemoryState();
  const store = new ConnectionStore(state, new MemorySecrets());
  const logs: string[] = [];
  const service = new LakebaseService({
    store,
    settings: () => ({ tls: { caFile: '', useSystemCertificates: false, allowInvalidCertificates: false }, databricksCliPath: 'databricks' }),
    getMicrosoftSession: async () => {
      throw new Error('unused');
    },
    runCli: async () => {
      throw new Error('unused');
    },
    log: (line) => logs.push(line),
    fetchFn,
    env: {},
    homeDir: os.homedir(),
  });
  return { service, store, state, logs, requests, pgToken, dbxToken };
}

test('sign-in, identity check, host lookup and credential for a Databricks SPN', async () => {
  const { service, store, requests } = setup();
  const conn = await store.add(
    { name: 'sp', authMode: 'databricks-m2m', host: HOST, clientId: '11111111-2222-3333-4444-555555555555', lakebaseType: 'autoscaling', endpoint: ENDPOINT },
    SECRET,
  );
  const signIn = await service.signIn(conn);
  assert.equal(signIn.username, '11111111-2222-3333-4444-555555555555');
  assert.equal(signIn.identity?.isServicePrincipal, true);
  assert.equal(signIn.warning, undefined);
  assert.equal(await service.resolvePgHost(conn), 'ep.database.example.com');
  const target = await service.pgTarget(conn, 'databricks_postgres');
  assert.equal(target.user, '11111111-2222-3333-4444-555555555555');
  assert.equal(target.host, 'ep.database.example.com');
  const password = await target.password();
  assert.equal(password, (await service.getCredential(conn)).token);
  // Token endpoint called once; credential generated once and cached.
  assert.equal(requests.filter((r) => r.url.endsWith('/oidc/v1/token')).length, 1);
  assert.equal(requests.filter((r) => r.url.endsWith('/api/2.0/postgres/credentials')).length, 1);
  await service.dispose();
});

test('an SPN connection that ends up signed in as a person is flagged', async () => {
  const { service, store } = setup('jane@contoso.com', 'urn:ietf:params:scim:schemas:core:2.0:User');
  const conn = await store.add({ name: 'sp', authMode: 'databricks-m2m', host: HOST, clientId: 'abc', lakebaseType: 'autoscaling', endpoint: ENDPOINT }, SECRET);
  const signIn = await service.signIn(conn);
  assert.match(signIn.warning ?? '', /looks like a person/);
  await service.dispose();
});

test('identityWarning: user modes signed in as an SPN, and SPN client ID mismatch', () => {
  const conn = { id: 'x', name: 'x', authMode: 'azure-spn' as const, host: HOST, clientId: 'aaa', lakebaseType: 'autoscaling' as const, port: 5432, database: 'd', sslMode: 'require' as const };
  const sp = { mode: 'azure-spn' as const, host: HOST, expectedPrincipal: 'service-principal' as const, summary: '', getDatabricksToken: async () => '', getPostgresUsername: async () => '' };
  assert.match(identityWarning(sp, conn, { userName: 'bbb', isServicePrincipal: true }) ?? '', /client ID is "aaa"/);
  assert.equal(identityWarning(sp, conn, { userName: 'AAA', isServicePrincipal: true }), undefined);
  const user = { ...sp, expectedPrincipal: 'user' as const };
  assert.match(identityWarning(user, conn, { userName: 'bbb', isServicePrincipal: true }) ?? '', /meant to sign in as you/);
});

test('no secret or token ends up in saved state, logs or error text', async () => {
  const { service, store, state, logs, pgToken, dbxToken } = setup();
  const conn = await store.add({ name: 'sp', authMode: 'databricks-m2m', host: HOST, clientId: 'abc', lakebaseType: 'autoscaling', endpoint: ENDPOINT }, SECRET);
  await service.signIn(conn);
  await service.getCredential(conn);
  const api = await service.api(conn);
  const err = await api.request('GET', '/api/2.0/echo').catch((e) => e);
  const outputs = [JSON.stringify([...state.data.values()]), ...logs, errorText(err), explainError(err).detail, explainError(err).message];
  for (const text of outputs) {
    for (const secret of [SECRET, pgToken, dbxToken]) {
      assert.ok(!text.includes(secret), `leaked into: ${text}`);
    }
  }
  await service.dispose();
});
