import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { checkAiSql, isConnectionAllowed } from '../src/ai/guard';
import { pgpassPath, upsertPgpassLine, writePgpassEntry } from '../src/pgpass';
import { describeToken, redact, registerSecret } from '../src/redact';
import { formatPgError, formatStatementResult, formatTable, toCsv } from '../src/results';
import { countStatements, firstKeyword, positionToLineColumn, splitStatements } from '../src/sqlText';
import { fakeJwt } from './helpers';

test('statement splitting understands quotes, comments and dollar quoting', () => {
  assert.equal(countStatements('select 1'), 1);
  assert.equal(countStatements('select 1;'), 1);
  assert.equal(countStatements('select 1; select 2;'), 2);
  assert.equal(countStatements("select ';' as x; -- one; two\n"), 1);
  assert.equal(countStatements('select 1 /* ; /* nested ; */ ; */'), 1);
  assert.equal(countStatements('select "a;b" from t'), 1);
  assert.equal(countStatements("select E'it\\'s; fine'"), 1);
  assert.equal(countStatements('do $$ begin perform 1; perform 2; end $$;'), 1);
  assert.equal(countStatements('create function f() returns int as $body$ select 1; $body$ language sql; select 2'), 2);
  assert.equal(countStatements('select $1; select 2'), 2);
  assert.equal(countStatements('-- only a comment\n/* and another */'), 0);
  assert.equal(splitStatements('select 1;  ')[0].text, 'select 1');
});

test('firstKeyword skips comments and parentheses', () => {
  assert.equal(firstKeyword('-- hi\n/* x */ (select 1)'), 'SELECT');
  assert.equal(firstKeyword('  commit'), 'COMMIT');
  assert.equal(firstKeyword(''), '');
});

test('positionToLineColumn', () => {
  assert.deepEqual(positionToLineColumn('select\n  frm x', 10), { line: 2, column: 3 });
});

test('AI guard: one statement, no transaction control, side effects need the write path', () => {
  assert.deepEqual(checkAiSql('select 1;'), { ok: true, statement: 'select 1', mayWrite: false });
  assert.equal(checkAiSql('select 1; delete from t').ok, false);
  for (const sql of ['BEGIN', 'commit', '/* x */ ROLLBACK', 'set role admin', 'reset all', 'copy t to stdout', 'start transaction read write', 'prepare transaction \'x\'']) {
    assert.equal(checkAiSql(sql).ok, false, sql);
  }
  assert.equal(checkAiSql('').ok, false);
  for (const sql of ['select pg_terminate_backend(123)', "select set_config('role','x',false)", "select * from dblink('x','y') as t(a int)", "select nextval('s')", 'select pg_advisory_lock(1)']) {
    const r = checkAiSql(sql);
    assert.ok(r.ok && r.mayWrite, sql);
  }
  const quoted = checkAiSql('select pg_catalog."pg_terminate_backend"(1)');
  assert.ok(quoted.ok && quoted.mayWrite, 'quoted identifiers are caught');
  const dynamic = checkAiSql("do $$ begin execute 'select pg_terminate_backend(1)'; end $$");
  assert.ok(dynamic.ok && dynamic.mayWrite, 'strings are scanned too, since DO blocks can EXECUTE them');
  const plain = checkAiSql('select count(*) from pg_stat_activity');
  assert.ok(plain.ok && !plain.mayWrite);
});

test('AI allow list', () => {
  assert.equal(isConnectionAllowed('Dev', ['dev']), true);
  assert.equal(isConnectionAllowed('prod', ['dev']), false);
  assert.equal(isConnectionAllowed('prod', ['*']), true);
  assert.equal(isConnectionAllowed('prod', []), false);
});

test('results: aligned table, numbers right-aligned, NULL shown', () => {
  const table = formatTable(
    [
      { name: 'id', dataTypeID: 23 },
      { name: 'name', dataTypeID: 25 },
    ],
    [
      [1, 'alice'],
      [100, null],
    ],
  );
  assert.equal(table, [' id  | name', '-----+-------', '   1 | alice', ' 100 | NULL'].join('\n'));
});

test('results: summaries for row and no-row statements', () => {
  assert.match(formatStatementResult({ command: 'SELECT', rowCount: 2, fields: [{ name: 'a', dataTypeID: 25 }], rows: [['x'], ['y']], truncated: false }), /\(2 rows\)$/);
  assert.match(formatStatementResult({ command: 'SELECT', rowCount: null, fields: [{ name: 'a', dataTypeID: 25 }], rows: [['x']], truncated: true }), /more rows are available/);
  assert.equal(formatStatementResult({ command: 'UPDATE', rowCount: 3, fields: [], rows: [], truncated: false }), 'UPDATE: 3 rows affected');
  assert.equal(formatStatementResult({ command: 'CREATE', rowCount: null, fields: [], rows: [], truncated: false }), 'CREATE');
});

test('CSV quoting', () => {
  assert.equal(toCsv([{ name: 'a', dataTypeID: 25 }, { name: 'b,c', dataTypeID: 25 }], [['x "y"', null], ['line\nbreak', 2]]), 'a,"b,c"\r\n"x ""y""",\r\n"line\nbreak",2\r\n');
});

test('Postgres errors are shown with a caret, detail and hint', () => {
  const text = formatPgError({ message: 'syntax error at or near "frm"', severity: 'ERROR', code: '42601', position: '10', hint: 'Check spelling' }, 'select *\nfrm t');
  assert.equal(text, ['ERROR:  syntax error at or near "frm" (SQLSTATE 42601)', 'LINE 2: frm t', '        ^', 'HINT:  Check spelling'].join('\n'));
});

test('redact removes JWTs, bearer tokens, passwords and registered secrets', () => {
  registerSecret('azure~secret~value~123');
  // Fake token-shaped values are built at runtime so secret scanners do not flag the source.
  const jwt = fakeJwt(1, { sub: 'abc' });
  const pat = ['dapi', '0123456789abcdef'.repeat(2)].join('');
  const out = redact(`token ${jwt} Authorization: Bearer abcdefghijklmnop12 password=hunter2 postgres://u:p4ss@h/db azure~secret~value~123 ${pat}`);
  for (const secret of [jwt, 'abcdefghijklmnop12', 'hunter2', 'p4ss', 'azure~secret~value~123', pat]) {
    assert.ok(!out.includes(secret), `${secret} leaked: ${out}`);
  }
  assert.equal(describeToken('abcdef'), '<token, 6 chars>');
});

test('pgpass: escaping, replacing the line for the same host/user, keeping others', () => {
  const entry = { host: 'h.example', port: 5432, database: '*', user: 'a:b', password: 'p\\w' };
  const first = upsertPgpassLine('other:5432:*:x:y\n', entry);
  assert.equal(first, 'other:5432:*:x:y\nh.example:5432:*:a\\:b:p\\\\w\n');
  const second = upsertPgpassLine(first, { ...entry, password: 'new' });
  assert.equal(second, 'other:5432:*:x:y\nh.example:5432:*:a\\:b:new\n');
});

test('pgpass paths per platform, and PGPASSFILE wins', () => {
  assert.equal(pgpassPath('win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'C:\\Users\\u'), path.join('C:\\Users\\u\\AppData\\Roaming', 'postgresql', 'pgpass.conf'));
  assert.equal(pgpassPath('darwin', {}, '/Users/u'), '/Users/u/.pgpass');
  assert.equal(pgpassPath('linux', { PGPASSFILE: '/tmp/pp' }, '/home/u'), '/tmp/pp');
});

test('pgpass file is written with mode 0600', { skip: process.platform === 'win32' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbc-'));
  try {
    const file = path.join(dir, 'sub', '.pgpass');
    await writePgpassEntry(file, { host: 'h', port: 5432, database: '*', user: 'u', password: 'p' }, process.platform);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal(await fs.readFile(file, 'utf8'), 'h:5432:*:u:p\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
