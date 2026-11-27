// Runs against a real Postgres with TLS. Skipped unless LBC_IT_PORT, LBC_IT_CA,
// LBC_IT_USER and LBC_IT_TOKEN_FILE point at a test server (see README, "Testing").
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import type { Pool } from 'pg';
import { AiContext, AiSettings, callTool } from '../src/ai/tools';
import { AzureSpnAuth } from '../src/auth/azure';
import { listColumns, listDatabases, listSchemas, listTables, qualifiedName } from '../src/catalog';
import { TrustCache } from '../src/certs';
import { SchemaCache } from '../src/schemaCache';
import { completionContext, hoverText, nameAt, statementTokens, suggest, tableRefs } from '../src/sqlAssist';
import { ConnectionConfig, ConnectionStore } from '../src/connections';
import { createPool, execute, openClient, PgTarget } from '../src/db';
import { printTlsCheck } from '../src/diagnostics';
import { explainError } from '../src/errors';
import { checkHttpsTls, checkPostgresTls, createHttpsFetch } from '../src/net';
import { LakebaseService } from '../src/service';
import { ActiveSession } from '../src/session';
import { buildSsl } from '../src/tls';
import { fakeJwt, MemorySecrets, MemoryState } from './helpers';

const env = process.env;
const enabled = !!(env.LBC_IT_PORT && env.LBC_IT_CA && env.LBC_IT_USER && env.LBC_IT_TOKEN_FILE);
const token = enabled ? readFileSync(env.LBC_IT_TOKEN_FILE!, 'utf8').trim() : '';

function target(database = 'databricks_postgres', password: () => Promise<string> = async () => token, caFile = env.LBC_IT_CA ?? ''): PgTarget {
  return {
    host: 'localhost',
    port: Number(env.LBC_IT_PORT),
    user: env.LBC_IT_USER!,
    database,
    password,
    ssl: buildSsl({ caFile, useSystemCertificates: false, allowInvalidCertificates: false }, {}, os.homedir()).ssl,
  };
}

const connection: ConnectionConfig = {
  id: 'it',
  name: 'it',
  authMode: 'azure-spn',
  host: 'https://adb-1.2.azuredatabricks.net',
  lakebaseType: 'autoscaling',
  endpoint: 'projects/p/branches/b/endpoints/e',
  port: Number(env.LBC_IT_PORT),
  database: 'databricks_postgres',
  sslMode: 'require',
};

/** Stands in for LakebaseService: real Postgres, fake Databricks. */
function fakeService(passwords: string[] = []) {
  const pools = new Map<string, Pool>();
  let forced = 0;
  const next = () => passwords.shift() ?? token;
  const service = {
    pgTarget: async (_c: ConnectionConfig, db: string) => target(db, async () => next()),
    getCredential: async (_c: ConnectionConfig, force?: boolean) => {
      if (force) {
        forced++;
      }
      return { token, expiresAt: Date.now() + 3600_000, issuedAt: Date.now(), refreshAt: Date.now() + 3000_000 };
    },
    pool: async (_c: ConnectionConfig, db: string) => {
      let pool = pools.get(db);
      if (!pool) {
        pool = createPool(target(db), () => undefined);
        pools.set(db, pool);
      }
      return pool;
    },
    end: async () => Promise.all([...pools.values()].map((p) => p.end())),
    get forced() {
      return forced;
    },
  };
  return service;
}

describe('integration with a real Postgres over TLS', { skip: !enabled && 'set LBC_IT_* to run' }, () => {
  test('a long token works as the password, with full certificate checks', async () => {
    assert.ok(token.length > 1000);
    let calls = 0;
    const client = await openClient(target('databricks_postgres', async () => (calls++, token)));
    const res = await client.query('SELECT current_user, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    assert.equal(res.rows[0].current_user, env.LBC_IT_USER);
    assert.equal(res.rows[0].ssl, true);
    assert.equal(calls, 1);
    await client.end();
  });

  test('without the corporate CA the certificate is rejected, with the TLS advice', async () => {
    const err = await openClient(target('databricks_postgres', async () => token, '')).catch((e) => e);
    assert.ok(err instanceof Error);
    assert.equal(explainError(err).kind, 'tls');
  });

  test('host IP address: connects to the IP, and still checks the certificate against the host name', async () => {
    // lakebase.private.test does not resolve, so this only works if the IP address is used.
    const client = await openClient({ ...target(), host: 'lakebase.private.test', hostAddress: '127.0.0.1' });
    const res = await client.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    assert.equal(res.rows[0].ssl, true);
    await client.end();
    const wrongName = await openClient({ ...target(), host: 'wrong.private.test', hostAddress: '127.0.0.1' }).catch((e) => e);
    assert.equal(wrongName.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
    const ca = target().ssl.ca as string[];
    const check = await checkPostgresTls('lakebase.private.test', Number(env.LBC_IT_PORT), ca, '127.0.0.1');
    assert.equal(check.ok, true);
    assert.match(check.target, /lakebase\.private\.test:\d+ via 127\.0\.0\.1/);
    assert.equal((await checkPostgresTls('wrong.private.test', Number(env.LBC_IT_PORT), ca, '127.0.0.1')).ok, false);
  });

  test('a wrong token gives the Roles-page advice', async () => {
    const err = await openClient(target('databricks_postgres', async () => 'wrong')).catch((e) => e);
    assert.equal(explainError(err).kind, 'postgres-auth');
  });

  test('execute: row limit through a cursor, command tags, several statements', async () => {
    const client = await openClient(target());
    try {
      const [limited] = await execute(client, 'SELECT g AS n, g::text AS t, g > 5 AS big FROM generate_series(1, 10) g', 3);
      assert.equal(limited.truncated, true);
      assert.deepEqual(limited.rows, [
        [1, '1', false],
        [2, '2', false],
        [3, '3', false],
      ]);
      const [all] = await execute(client, 'SELECT 1 AS a, 1 AS a', 10);
      assert.deepEqual(all.fields.map((f) => f.name), ['a', 'a']);
      assert.equal(all.truncated, false);
      const multi = await execute(client, "CREATE TEMP TABLE t(x int); INSERT INTO t VALUES (1),(2); UPDATE t SET x = x + 1; SELECT * FROM t ORDER BY x; -- done", 100);
      assert.deepEqual(multi.map((r) => r.command), ['CREATE', 'INSERT', 'UPDATE', 'SELECT']);
      assert.equal(multi[1].rowCount, 2);
      assert.deepEqual(multi[3].rows, [[2], [3]]);
      const [insert] = await execute(client, 'INSERT INTO t VALUES (9)', 100);
      assert.equal(insert.command, 'INSERT');
      assert.equal(insert.rowCount, 1);
      assert.deepEqual(await execute(client, '-- nothing here', 10), []);
      const [ts] = await execute(client, "SELECT '2026-01-02 03:04:05+00'::timestamptz AT TIME ZONE 'UTC' AS ts, 12345678901234567890::numeric AS big", 10);
      assert.deepEqual(ts.rows[0], ['2026-01-02 03:04:05', '12345678901234567890']);
    } finally {
      await client.end();
    }
  });

  test('catalog queries used by the sidebar', async () => {
    const pool = createPool(target(), () => undefined);
    try {
      assert.ok((await listDatabases(pool)).includes('other_db'));
      const schemas = await listSchemas(pool);
      assert.ok(schemas.includes('public') && schemas.includes('sales'));
      assert.ok(!schemas.some((s) => s.startsWith('pg_') || s === 'information_schema'));
      const tables = await listTables(pool, 'sales');
      assert.deepEqual(tables.map((t) => [t.name, t.type]), [['orders', 'table']]);
      const columns = await listColumns(pool, 'public', 'items');
      assert.deepEqual(columns.map((c) => [c.name, c.primary_key, c.nullable]), [['id', true, false], ['name', false, false], ['note', false, true], ['created', false, true]]);
      assert.match(columns[0].default ?? '', /nextval/);
      const client = await pool.connect();
      try {
        const [preview] = await execute(client, `SELECT * FROM ${qualifiedName('sales', 'orders')} LIMIT 5`, 5);
        assert.deepEqual(preview.fields.map((f) => f.name), ['order_id', 'amount']);
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  test('autocomplete and hover against the real catalog', async () => {
    const pool = createPool(target(), () => undefined);
    try {
      const catalog = new SchemaCache(async () => pool).view('it', 'databricks_postgres');
      assert.deepEqual(await catalog.searchPath(), ['public'], 'current_schemas without pg_catalog');
      const complete = async (withCursor: string) => {
        const offset = withCursor.indexOf('|');
        const text = withCursor.replace('|', '');
        return suggest(completionContext(text, offset), tableRefs(text, statementTokens(text, offset).all), catalog);
      };
      assert.deepEqual((await complete('SELECT o.| FROM sales.orders o')).map((x) => x.label), ['order_id', 'amount']);
      const tables = await complete('SELECT * FROM |');
      assert.ok(tables.some((x) => x.insertText === 'items'), 'public table unqualified');
      assert.ok(tables.some((x) => x.insertText === 'sales.orders'), 'other schema qualified');
      assert.deepEqual((await complete('SELECT * FROM sales.|')).map((x) => x.label), ['orders']);
      const text = 'SELECT i.name FROM items i';
      const offset = text.indexOf('name') + 1;
      const hover = await hoverText(nameAt(text, offset)!, tableRefs(text, statementTokens(text, offset).all), catalog);
      assert.match(hover ?? '', /items\\\.name\*\* `text` · not null/);
    } finally {
      await pool.end();
    }
  });

  test('editor session: keeps session state, applies statement_timeout, cancels, and retries a rejected login', async () => {
    const service = fakeService(['stale-token']);
    const session = new ActiveSession(connection, 'databricks_postgres', env.LBC_IT_USER!, undefined, service as unknown as LakebaseService, () => undefined);
    try {
      await session.run('CREATE TEMP TABLE keep(x int)', 10, 60);
      assert.equal(service.forced, 1, 'stale credential was refreshed after 28P01');
      const [r] = await session.run('SELECT count(*) AS n FROM keep', 10, 60);
      assert.equal(r.rows[0][0], '0');

      const timeout = await session.run('SELECT pg_sleep(3)', 10, 0.5).catch((e) => e);
      assert.equal(timeout.code, '57014');

      const running = session.run('SELECT pg_sleep(30)', 10, 60).catch((e) => e);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(session.isRunning, true);
      assert.equal(await session.cancel(), 'cancelled');
      const cancelled = await running;
      assert.equal(cancelled.code, '57014');
      assert.equal(session.isRunning, false);

      // A second session on another database runs alongside the first (one session per file target).
      assert.ok((await session.listDatabases()).includes('other_db'));
      const other = new ActiveSession(connection, 'other_db', env.LBC_IT_USER!, undefined, service as unknown as LakebaseService, () => undefined);
      try {
        const [[db], [stillTemp]] = await Promise.all([other.run('SELECT current_database()', 10, 60), session.run('SELECT count(*) FROM keep', 10, 60)]);
        assert.equal(db.rows[0][0], 'other_db');
        assert.equal(stillTemp.rows[0][0], '0', 'the first session kept its temp table');
      } finally {
        await other.close();
      }
    } finally {
      await session.close();
      await service.end();
    }
  });

  describe('AI tools', () => {
    const settings: AiSettings = { allowWrites: false, allowedConnections: ['it'], maxRows: 200, queryTimeoutSeconds: 2, maxResultChars: 60000 };
    let confirm = false;
    const confirmed: string[] = [];
    const logs: string[] = [];
    const service = fakeService();
    const marker = `ai-${Date.now()}`;
    let ctx: AiContext;

    test('setup', async () => {
      const store = new ConnectionStore(new MemoryState(), new MemorySecrets());
      const saved = await store.add({ ...connection, name: 'it' });
      const active = new ActiveSession(saved, 'databricks_postgres', env.LBC_IT_USER!, { userName: env.LBC_IT_USER!, isServicePrincipal: true }, service as unknown as LakebaseService, () => undefined);
      ctx = {
        store,
        service: service as unknown as LakebaseService,
        active: () => active,
        settings: () => settings,
        confirmWrite: async ({ sql }) => {
          confirmed.push(sql);
          return confirm;
        },
        onNotAllowed: () => undefined,
        log: (line) => logs.push(line),
      };
    });

    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await callTool(name, args, ctx, 'MCP');
      return { ...r, json: r.isError ? undefined : JSON.parse(r.text) };
    };

    test('metadata tools', async () => {
      assert.ok((await call('list_databases', {})).json.includes('other_db'));
      assert.ok((await call('list_schemas', {})).json.some((s: { schema_name: string }) => s.schema_name === 'sales'));
      const tables = (await call('list_tables', { schema: 'sales' })).json.tables;
      assert.deepEqual(tables.map((t: { name: string }) => t.name), ['orders']);
      const items = (await call('describe_table', { table: 'items' })).json;
      assert.deepEqual(items.primaryKey, ['id']);
      assert.equal(items.comment, 'test items');
      assert.deepEqual(items.columns.map((c: { name: string; nullable: boolean }) => [c.name, c.nullable]), [['id', false], ['name', false], ['note', true], ['created', true]]);
      assert.ok(items.indexes.some((i: { name: string }) => i.name === 'items_name_idx'));
      assert.equal((await call('describe_table', { table: 'sales.orders' })).json.primaryKey[0], 'order_id');
      assert.match((await call('describe_table', { table: 'missing' })).text, /not found/);
      const active = (await call('get_active_connection', {})).json;
      assert.equal(active.connection, 'it');
    });

    test('run_query returns columns and rows, capped by row count and size', async () => {
      const r = (await call('run_query', { sql: 'SELECT id, name FROM items ORDER BY id', max_rows: 5 })).json;
      assert.deepEqual(r.columns, [{ name: 'id', type: 'int4' }, { name: 'name', type: 'text' }]);
      assert.equal(r.rows.length, 5);
      assert.equal(r.truncated, true);
      settings.maxResultChars = 2000;
      const big = (await call('run_query', { sql: "SELECT repeat('x', 500) FROM generate_series(1, 50)" })).json;
      assert.ok(big.rows.length < 50);
      assert.equal(big.truncated, true);
      settings.maxResultChars = 60000;
      assert.ok(logs.some((l) => l.startsWith('[MCP] run_query on it/databricks_postgres: SELECT id, name FROM items')));
    });

    test('writes are refused while AI writes are off, without asking', async () => {
      for (const sql of [`INSERT INTO items(name) VALUES ('${marker}')`, 'CREATE TABLE ai_table(x int)', "SELECT nextval('s')", 'SELECT pg_advisory_lock(1)']) {
        const r = await call('run_query', { sql });
        assert.equal(r.isError, true, sql);
        assert.match(r.text, /AI writes are turned off/, sql);
      }
      assert.equal(confirmed.length, 0);
      const count = (await call('run_query', { sql: `SELECT count(*) FROM items WHERE name = '${marker}'` })).json;
      assert.equal(count.rows[0][0], '0');
    });

    test('with AI writes on, each write needs confirmation and is committed only if approved', async () => {
      settings.allowWrites = true;
      confirm = false;
      const declined = await call('run_query', { sql: `INSERT INTO items(name) VALUES ('${marker}')` });
      assert.match(declined.text, /declined/);
      confirm = true;
      const approved = await call('run_query', { sql: `INSERT INTO items(name) VALUES ('${marker}') RETURNING id` });
      assert.equal(approved.isError, false);
      assert.deepEqual(confirmed, [`INSERT INTO items(name) VALUES ('${marker}')`, `INSERT INTO items(name) VALUES ('${marker}') RETURNING id`]);
      const count = (await call('run_query', { sql: `SELECT count(*) FROM items WHERE name = '${marker}'` })).json;
      assert.equal(count.rows[0][0], '1');
      assert.equal(confirmed.length, 2, 'reads never ask');
      settings.allowWrites = false;
    });

    test('timeouts and explain', async () => {
      const slow = await call('run_query', { sql: 'SELECT pg_sleep(5)' });
      assert.match(slow.text, /57014/);
      const before = (await call('run_query', { sql: 'SELECT count(*) FROM items' })).json.rows[0][0];
      const plan = (await call('explain_query', { sql: 'SELECT * FROM items WHERE id = 1' })).json.plan;
      assert.match(plan, /Index Scan|Seq Scan/);
      const explainWrite = (await call('explain_query', { sql: 'DELETE FROM items' })).json.plan;
      assert.match(explainWrite, /Delete on items/);
      const still = (await call('run_query', { sql: 'SELECT count(*) FROM items' })).json;
      assert.equal(still.rows[0][0], before, 'EXPLAIN without ANALYZE changed nothing');
    });

    test('cleanup', async () => {
      await service.end();
    });
  });
});

describe('corporate certificate, end to end over HTTPS and Postgres', { skip: !enabled && 'set LBC_IT_* to run' }, () => {
  // Stands in for a network whose TLS is signed by a corporate CA: the fake Databricks and
  // Microsoft sign-in servers use certificates from the same test CA as the Postgres server.
  const tlsDir = enabled ? path.dirname(env.LBC_IT_CA!) : '';
  let server: https.Server;
  let base = '';
  const tenant = 'contoso-tenant';
  const clientId = env.LBC_IT_USER ?? '';

  test('setup', async () => {
    server = https.createServer({ key: readFileSync(path.join(tlsDir, 'server.key')), cert: readFileSync(path.join(tlsDir, 'server.crt')) }, (req, res) => {
      const url = new URL(req.url ?? '/', base);
      const json = (body: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      req.resume();
      req.on('end', () => {
        if (url.pathname === '/oidc/v1/token') return json({ access_token: fakeJwt(Math.floor(Date.now() / 1000) + 3600), expires_in: 3600, token_type: 'Bearer' });
        if (url.pathname === '/api/2.0/preview/scim/v2/Me') return json({ userName: clientId, schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServicePrincipal'] });
        if (url.pathname === '/api/2.0/postgres/credentials') return json({ token, expire_time: new Date(Date.now() + 3600_000).toISOString() });
        if (url.pathname === `/api/2.0/postgres/${connection.endpoint}`) return json({ name: connection.endpoint, status: { hosts: { host: 'localhost' } } });
        if (url.pathname === `/${tenant}/v2.0/.well-known/openid-configuration`) {
          return json({
            token_endpoint: `${base}/${tenant}/oauth2/v2.0/token`,
            authorization_endpoint: `${base}/${tenant}/oauth2/v2.0/authorize`,
            end_session_endpoint: `${base}/${tenant}/oauth2/v2.0/logout`,
            issuer: `${base}/${tenant}/v2.0`,
            jwks_uri: `${base}/${tenant}/discovery/v2.0/keys`,
          });
        }
        if (url.pathname === `/${tenant}/oauth2/v2.0/token`) {
          return json({ token_type: 'Bearer', expires_in: 3600, ext_expires_in: 3600, access_token: fakeJwt(Math.floor(Date.now() / 1000) + 3600, { aud: '2ff814a6-3304-4ab8-85cb-cd0e6f879c1d' }) });
        }
        res.writeHead(404).end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `https://localhost:${(server.address() as AddressInfo).port}`;
  });

  const serviceWith = async (caFile: string) => {
    const store = new ConnectionStore(new MemoryState(), new MemorySecrets());
    const conn = await store.add({ ...connection, name: 'corp', authMode: 'databricks-m2m', host: base, clientId }, 'dose-test-secret-1234');
    const service = new LakebaseService({
      store,
      settings: () => ({ tls: { caFile, useSystemCertificates: false, allowInvalidCertificates: false }, databricksCliPath: 'databricks' }),
      getMicrosoftSession: async () => {
        throw new Error('unused');
      },
      runCli: async () => {
        throw new Error('unused');
      },
      log: () => undefined,
      env: {},
    });
    return { service, conn };
  };

  test('with the corporate certificate: sign in, get a credential, connect to Postgres', async () => {
    const { service, conn } = await serviceWith(env.LBC_IT_CA!);
    try {
      const signIn = await service.signIn(conn);
      assert.equal(signIn.username, clientId);
      assert.equal(await service.resolvePgHost(conn), 'localhost');
      const client = await openClient(await service.pgTarget(conn, 'databricks_postgres'));
      const res = await client.query('SELECT current_user');
      assert.equal(res.rows[0].current_user, clientId);
      await client.end();
      // A saved host IP address reaches Postgres: the looked-up host name is used for TLS only.
      const viaIp = await openClient(await service.pgTarget({ ...conn, pgHost: 'lakebase.private.test', hostAddress: '127.0.0.1' }, 'databricks_postgres'));
      assert.equal((await viaIp.query('SELECT current_user')).rows[0].current_user, clientId);
      await viaIp.end();
    } finally {
      await service.dispose();
    }
  });

  test('without it: sign-in fails with the corporate-certificate advice', async () => {
    const { service, conn } = await serviceWith('');
    try {
      const err = await service.signIn(conn).catch((e) => e);
      const friendly = explainError(err, 'databricks-m2m');
      assert.equal(friendly.kind, 'tls');
      assert.match(friendly.hint ?? '', /Set Up Corporate Certificate/);
    } finally {
      await service.dispose();
    }
  });

  test('Azure SPN sign-in (Mode A) passes the corporate certificate to Microsoft sign-in', async () => {
    const ca = new TrustCache().get({ caFile: env.LBC_IT_CA!, useSystemCertificates: false }, {}, os.homedir()).ca;
    const withCa = new AzureSpnAuth(base, tenant, clientId, 'azure~test~secret', { now: Date.now, httpCa: () => ca }, 'azure-spn', base);
    const tokenValue = await withCa.getDatabricksToken();
    assert.equal(tokenValue.split('.').length, 3);
    const without = new AzureSpnAuth(base, tenant, clientId, 'azure~test~secret', { now: Date.now }, 'azure-spn', base);
    const err = await without.getDatabricksToken().catch((e) => e);
    const friendly = explainError(err, 'azure-spn');
    assert.equal(friendly.kind, 'tls');
    assert.match(friendly.detail, /Microsoft sign-in \(localhost:\d+\) presented a certificate that is not trusted.*Lakebase Connect Test CA/);
  });

  test('certificate checks report the chain each server presents', async () => {
    const ca = new TrustCache().get({ caFile: env.LBC_IT_CA!, useSystemCertificates: false }, {}, os.homedir()).ca;
    const port = (server.address() as AddressInfo).port;
    const untrusted = await checkHttpsTls('localhost', port, undefined);
    assert.equal(untrusted.ok, false);
    assert.equal(untrusted.chain[0].subject, 'localhost');
    assert.equal(untrusted.chain[untrusted.chain.length - 1].issuer, 'Lakebase Connect Test CA');
    const lines: string[] = [];
    printTlsCheck((l) => lines.push(l), untrusted);
    assert.match(lines.join('\n'), /issued by "Lakebase Connect Test CA".*Set Up Corporate Certificate/s);
    assert.equal((await checkHttpsTls('localhost', port, ca)).ok, true);
    assert.equal((await checkPostgresTls('localhost', Number(env.LBC_IT_PORT), ca)).ok, true);
    const pgUntrusted = await checkPostgresTls('localhost', Number(env.LBC_IT_PORT), undefined);
    assert.equal(pgUntrusted.ok, false);
    assert.equal(pgUntrusted.chain[0].issuer, 'Lakebase Connect Test CA');
    const wrongName = await checkPostgresTls('127.0.0.2', Number(env.LBC_IT_PORT), ca).catch((e) => e);
    assert.equal(wrongName.ok, false);
  });

  test('the https-based fetch honors the CA and reports TLS errors like fetch does', async () => {
    const ca = new TrustCache().get({ caFile: env.LBC_IT_CA!, useSystemCertificates: false }, {}, os.homedir()).ca;
    const ok = await createHttpsFetch(() => ca)(`${base}/api/2.0/preview/scim/v2/Me`, { headers: { Authorization: 'Bearer x' } });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { userName: string }).userName, clientId);
    const missing = await createHttpsFetch(() => ca)(`${base}/nope`);
    assert.equal(missing.status, 404);
    const err = await createHttpsFetch(() => undefined)(`${base}/api/2.0/preview/scim/v2/Me`).catch((e) => e);
    assert.ok(err instanceof TypeError);
    assert.equal(explainError(err).kind, 'tls');
  });

  test('cleanup', async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
});
