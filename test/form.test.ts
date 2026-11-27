import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qualifiedName, quoteIdent } from '../src/catalog';
import { ConnectionConfig } from '../src/connections';
import { clientConfig } from '../src/db';
import { checkForm, emptyForm, FormContext, formFromConnection, FormValues } from '../src/formModel';
import { toStatementView } from '../src/results';

const GUID = '11111111-2222-3333-4444-555555555555';
const ENDPOINT = 'projects/p/branches/b/endpoints/e';

function ctx(extra: Partial<FormContext> = {}): FormContext {
  return {
    validateName: (name) => (!name.trim() ? 'Enter a name.' : name === 'taken' ? 'A connection named "taken" already exists.' : undefined),
    hasSavedSecret: false,
    profiles: [{ name: 'dev', host: 'https://adb-9.9.azuredatabricks.net/', kind: 'databricks auth login', file: '/home/u/.databrickscfg' }],
    ...extra,
  };
}

function form(values: Partial<FormValues>): FormValues {
  return { ...emptyForm(), name: 'dev-spn', endpoint: ENDPOINT, ...values };
}

test('Azure SPN: every field is required, and the result is a clean connection', () => {
  const empty = checkForm(form({ authMode: 'azure-spn' }), ctx());
  assert.deepEqual(Object.keys(empty.errors).sort(), ['clientId', 'host', 'secret', 'tenantId']);
  const ok = checkForm(form({ authMode: 'azure-spn', host: 'adb-1.2.azuredatabricks.net', tenantId: GUID, clientId: GUID, secret: ' s3cret ', profile: 'dev' }), ctx());
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.secret, 's3cret');
  assert.deepEqual(ok.connection, {
    name: 'dev-spn',
    authMode: 'azure-spn',
    host: 'https://adb-1.2.azuredatabricks.net',
    tenantId: GUID,
    clientId: GUID,
    profile: undefined,
    lakebaseType: 'autoscaling',
    endpoint: ENDPOINT,
    instanceName: undefined,
    pgHost: undefined,
    hostAddress: undefined,
    port: 5432,
    database: 'databricks_postgres',
    sslMode: 'require',
  });
});

test('Azure modes warn about non-Azure workspaces but still allow them', () => {
  const r = checkForm(form({ authMode: 'azure-cli', host: 'https://dbc-1.cloud.databricks.com' }), ctx());
  assert.deepEqual(r.errors, {});
  assert.match(r.warnings.host ?? '', /only works with Azure Databricks/);
});

test('tenant is optional for personal logins but must look like a tenant', () => {
  assert.deepEqual(checkForm(form({ authMode: 'vscode-microsoft', host: 'adb-1.azuredatabricks.net' }), ctx()).errors, {});
  assert.match(checkForm(form({ authMode: 'vscode-microsoft', host: 'adb-1.azuredatabricks.net', tenantId: 'not a tenant' }), ctx()).errors.tenantId ?? '', /GUID/);
  assert.deepEqual(checkForm(form({ authMode: 'azure-cli', host: 'adb-1.azuredatabricks.net', tenantId: 'contoso.onmicrosoft.com' }), ctx()).errors, {});
});

test('editing keeps the saved secret only for the same sign-in mode', () => {
  const editing = { id: 'x', name: 'dev-spn', authMode: 'databricks-m2m', host: 'https://h', clientId: GUID, lakebaseType: 'autoscaling', port: 5432, database: 'd', sslMode: 'require' } as ConnectionConfig;
  const same = checkForm(form({ authMode: 'databricks-m2m', host: 'h.cloud.databricks.com', clientId: GUID }), ctx({ editing, hasSavedSecret: true }));
  assert.deepEqual(same.errors, {});
  assert.equal(same.secret, undefined, 'no new secret: keep the saved one');
  const switched = checkForm(form({ authMode: 'azure-spn', host: 'adb-1.azuredatabricks.net', clientId: GUID, tenantId: GUID }), ctx({ editing, hasSavedSecret: true }));
  assert.match(switched.errors.secret ?? '', /for this sign-in mode/);
});

test('profile mode takes the host from the profile', () => {
  const r = checkForm(form({ authMode: 'databricks-cli', profile: 'dev', host: 'ignored.example.com' }), ctx());
  assert.deepEqual(r.errors, {});
  assert.equal(r.connection?.host, 'https://adb-9.9.azuredatabricks.net');
  assert.equal(r.connection?.profile, 'dev');
  assert.equal(r.connection?.clientId, undefined);
  assert.match(checkForm(form({ authMode: 'databricks-cli', profile: 'gone' }), ctx()).errors.profile ?? '', /not in your Databricks config/);
  assert.match(checkForm(form({ authMode: 'databricks-cli' }), ctx({ profiles: [] })).errors.profile ?? '', /databricks auth login/);
});

test('Lakebase target, port and database are checked, except for Browse (sign-in only)', () => {
  const values = form({ authMode: 'azure-cli', host: 'adb-1.azuredatabricks.net', endpoint: 'my-endpoint', port: '99999', database: ' ' });
  const save = checkForm(values, ctx());
  assert.deepEqual(Object.keys(save.errors).sort(), ['database', 'endpoint', 'port']);
  assert.deepEqual(checkForm(values, ctx(), 'signin').errors, {});
  const provisioned = checkForm(form({ authMode: 'azure-cli', host: 'adb-1.azuredatabricks.net', lakebaseType: 'provisioned', endpoint: '' }), ctx());
  assert.match(provisioned.errors.instanceName ?? '', /instance name/);
  assert.match(checkForm(form({ authMode: 'azure-cli', host: 'adb-1.azuredatabricks.net', pgHost: 'https://x:5432' }), ctx()).errors.pgHost ?? '', /only the host name/);
});

test('the name is checked when saving, not when testing', () => {
  const values = form({ authMode: 'azure-cli', host: 'adb-1.azuredatabricks.net', name: 'taken' });
  assert.match(checkForm(values, ctx()).errors.name ?? '', /already exists/);
  assert.deepEqual(checkForm(values, ctx(), 'test').errors, {});
});

test('formFromConnection round-trips through checkForm', () => {
  const saved: ConnectionConfig = {
    id: 'x',
    name: 'prod',
    authMode: 'azure-cli',
    host: 'https://adb-1.2.azuredatabricks.net',
    tenantId: GUID,
    lakebaseType: 'provisioned',
    instanceName: 'inst',
    pgHost: 'inst.database.example.com',
    hostAddress: '10.1.2.3',
    port: 6543,
    database: 'app',
    sslMode: 'require',
  };
  const values = formFromConnection(saved, true);
  assert.equal(values.allowAi, true);
  assert.equal(values.secret, '');
  const r = checkForm(values, ctx({ editing: saved, validateName: () => undefined }));
  const { id: _id, ...rest } = saved;
  assert.deepEqual(r.connection, { ...rest, clientId: undefined, profile: undefined, endpoint: undefined });
});

test('host IP address: optional, must be an IP, and IPv6 brackets are dropped', () => {
  const base = { authMode: 'azure-cli' as const, host: 'adb-1.azuredatabricks.net' };
  assert.equal(checkForm(form(base), ctx()).connection?.hostAddress, undefined);
  assert.equal(checkForm(form({ ...base, hostAddress: ' 10.0.0.4 ' }), ctx()).connection?.hostAddress, '10.0.0.4');
  assert.equal(checkForm(form({ ...base, hostAddress: '[fd00::4]' }), ctx()).connection?.hostAddress, 'fd00::4');
  assert.match(checkForm(form({ ...base, hostAddress: 'db.internal' }), ctx()).errors.hostAddress ?? '', /IP address/);
  assert.match(checkForm(form({ ...base, hostAddress: '10.0.0.256' }), ctx()).errors.hostAddress ?? '', /IP address/);
  assert.deepEqual(checkForm(form({ ...base, hostAddress: 'nope' }), ctx(), 'signin').errors, {}, 'not needed to sign in');
});

test('client config: connect to the host IP address, keep the host name for SNI and the certificate check', () => {
  const target = { host: 'ep-1.database.azuredatabricks.net', port: 5432, user: 'u', database: 'd', password: async () => 't', ssl: { rejectUnauthorized: true } };
  const viaIp = clientConfig({ ...target, hostAddress: '10.0.0.4' });
  assert.equal(viaIp.host, '10.0.0.4');
  assert.deepEqual(viaIp.ssl, { rejectUnauthorized: true, servername: 'ep-1.database.azuredatabricks.net' });
  const plain = clientConfig(target);
  assert.equal(plain.host, 'ep-1.database.azuredatabricks.net');
  assert.deepEqual(plain.ssl, { rejectUnauthorized: true, servername: 'ep-1.database.azuredatabricks.net' });
  assert.deepEqual(clientConfig({ ...target, host: '10.0.0.4' }).ssl, { rejectUnauthorized: true }, 'no IP address as SNI');
});

test('identifiers are quoted only when needed', () => {
  assert.equal(quoteIdent('orders'), 'orders');
  assert.equal(quoteIdent('Orders'), '"Orders"');
  assert.equal(quoteIdent('order'), '"order"', 'reserved word');
  assert.equal(quoteIdent('my table'), '"my table"');
  assert.equal(quoteIdent('a"b'), '"a""b"');
  assert.equal(qualifiedName('public', 'user'), 'public."user"');
});

test('results are shaped as plain JSON for the grid', () => {
  const view = toStatementView({
    command: 'SELECT',
    rowCount: 2,
    fields: [
      { name: 'id', dataTypeID: 23 },
      { name: 'meta', dataTypeID: 3802 },
    ],
    rows: [
      [1, { a: 1 }],
      [2, null],
    ],
    truncated: false,
  });
  assert.equal(view.summary, '2 rows');
  assert.deepEqual(view.columns, [
    { name: 'id', type: 'int4', numeric: true },
    { name: 'meta', type: 'jsonb', numeric: false },
  ]);
  assert.deepEqual(view.rows, [
    [1, '{"a":1}'],
    [2, null],
  ]);
  assert.equal(toStatementView({ command: 'UPDATE', rowCount: 3, fields: [], rows: [], truncated: false }).summary, 'UPDATE: 3 rows affected');
});
