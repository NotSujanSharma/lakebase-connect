import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ColumnInfo, Queryable, TableInfo } from '../src/catalog';
import { SchemaCache } from '../src/schemaCache';
import { CatalogView, completionContext, hoverText, nameAt, statementTokens, suggest, tableRefs } from '../src/sqlAssist';
import { splitStatements, statementAt, tokenize } from '../src/sqlText';

/** Text with a | marking the cursor. */
function at(textWithCursor: string): { text: string; offset: number } {
  const offset = textWithCursor.indexOf('|');
  return { text: textWithCursor.replace('|', ''), offset };
}

test('statements carry their offsets, from the first comment or code to just after the semicolon', () => {
  const sql = '-- users\nSELECT 1;\n\n  SELECT 2 -- two\n;\nSELECT 3';
  const s = splitStatements(sql);
  assert.deepEqual(
    s.map((x) => sql.slice(x.start, x.end)),
    ['-- users\nSELECT 1;', 'SELECT 2 -- two\n;', 'SELECT 3'],
  );
  assert.deepEqual(s.map((x) => x.text), ['-- users\nSELECT 1', 'SELECT 2 -- two', 'SELECT 3']);
});

test('statementAt: inside, right after the semicolon, in gaps, before the first and after the last', () => {
  const sql = 'SELECT 1;\nSELECT 2;   \n\nSELECT 3';
  const pick = (offset: number) => statementAt(sql, offset)?.code;
  assert.equal(pick(3), 'SELECT 1');
  assert.equal(pick(9), 'SELECT 1', 'just after ;');
  assert.equal(pick(sql.indexOf('2;') + 4), 'SELECT 2', 'trailing spaces on the same line');
  assert.equal(pick(sql.indexOf('\n\n') + 1), 'SELECT 3', 'blank line goes to the next statement');
  assert.equal(pick(sql.length), 'SELECT 3', 'end of a file without a final semicolon');
  assert.equal(statementAt('\n\n  SELECT 1;', 0)?.code, 'SELECT 1', 'before the first statement');
  assert.equal(statementAt('SELECT 1;\n-- the end\n', 15)?.code, 'SELECT 1', 'trailing comment');
  assert.equal(statementAt('-- nothing\n', 3), undefined);
  assert.equal(statementAt("SELECT ';'; SELECT 2", 4)?.code, "SELECT ';'", 'semicolons inside strings do not split');
});

test('every character belongs to one token', () => {
  const sql = "SELECT E'a\\'b', \"Q\"\"x\", $f$ ; $f$, $1 -- c\n/* a /* b */ */ ;";
  const tokens = tokenize(sql);
  assert.equal(tokens[0].start, 0);
  for (let i = 1; i < tokens.length; i++) {
    assert.equal(tokens[i].start, tokens[i - 1].end);
  }
  assert.equal(tokens[tokens.length - 1].end, sql.length);
  assert.equal(tokens.filter((t) => t.type === 'semicolon').length, 1, 'only the last ; is real');
});

test('completion context: tables after FROM/JOIN, members after a dot, nothing in strings or comments', () => {
  const ctx = (s: string) => {
    const { text, offset } = at(s);
    return completionContext(text, offset);
  };
  assert.deepEqual(ctx('SELECT * FROM |'), { kind: 'table', prefix: '' });
  assert.deepEqual(ctx('SELECT * FROM ite|'), { kind: 'table', prefix: 'ite' });
  assert.deepEqual(ctx('SELECT * FROM a JOIN |'), { kind: 'table', prefix: '' });
  assert.deepEqual(ctx('SELECT * FROM a x, |'), { kind: 'table', prefix: '' });
  assert.deepEqual(ctx('SELECT f(a, |'), { kind: 'any', prefix: '' }, 'a comma inside a function call is not a FROM list');
  assert.deepEqual(ctx('SELECT i.| FROM items i'), { kind: 'member', qualifier: ['i'], prefix: '' });
  assert.deepEqual(ctx('SELECT * FROM sales.or|'), { kind: 'member', qualifier: ['sales'], prefix: 'or' });
  assert.deepEqual(ctx('SELECT sales.orders.| FROM sales.orders'), { kind: 'member', qualifier: ['sales', 'orders'], prefix: '' });
  assert.deepEqual(ctx('SELECT "My Table".|'), { kind: 'member', qualifier: ['My Table'], prefix: '' });
  assert.deepEqual(ctx("SELECT 'FROM |"), { kind: 'none' });
  assert.deepEqual(ctx('SELECT 1 -- FROM |'), { kind: 'none' });
  assert.deepEqual(ctx('SELECT na|'), { kind: 'any', prefix: 'na' });
  assert.deepEqual(ctx('SELECT 1; SELECT * FROM |'), { kind: 'table', prefix: '' }, 'only the current statement counts');
});

test('table references with aliases, schemas, quoted names and lists', () => {
  const refs = (sql: string) => tableRefs(sql, tokenize(sql));
  assert.deepEqual(refs('SELECT * FROM items i JOIN sales.orders AS o ON o.id = i.id'), [
    { table: 'items', alias: 'i' },
    { schema: 'sales', table: 'orders', alias: 'o' },
  ]);
  assert.deepEqual(refs('select * from A, "B" b where 1=1'), [
    { table: 'a', alias: undefined },
    { table: 'B', alias: 'b' },
  ]);
  assert.deepEqual(refs('UPDATE items SET x = 1'), [{ table: 'items', alias: undefined }]);
  assert.deepEqual(refs('INSERT INTO public.items (name) VALUES (1)'), [{ schema: 'public', table: 'items', alias: undefined }]);
  assert.deepEqual(refs('SELECT * FROM generate_series(1, 3) g'), [], 'function calls are not tables');
  assert.deepEqual(refs('SELECT * FROM (SELECT 1) s'), []);
});

const TABLES: TableInfo[] = [
  { schema: 'public', name: 'items', type: 'table', estimated_rows: '50' },
  { schema: 'public', name: 'order', type: 'view', estimated_rows: '-1' },
  { schema: 'sales', name: 'orders', type: 'table', estimated_rows: '1200' },
  { schema: 'sales', name: 'items', type: 'table', estimated_rows: '3' },
];
const COLUMNS: Record<string, ColumnInfo[]> = {
  'public.items': [
    { name: 'id', type: 'integer', nullable: false, default: "nextval('items_id_seq'::regclass)", comment: null, primary_key: true },
    { name: 'name', type: 'text', nullable: false, default: null, comment: 'Display name', primary_key: false },
  ],
  'sales.orders': [
    { name: 'order_id', type: 'bigint', nullable: false, default: null, comment: null, primary_key: true },
    { name: 'Amount', type: 'numeric(10,2)', nullable: true, default: null, comment: null, primary_key: false },
  ],
};
const catalog: CatalogView = {
  tables: async () => TABLES,
  searchPath: async () => ['public'],
  columns: async (schema, table) => COLUMNS[`${schema}.${table}`] ?? [],
};

async function suggestAt(s: string) {
  const { text, offset } = at(s);
  return suggest(completionContext(text, offset), tableRefs(text, statementTokens(text, offset).all), catalog);
}

test('suggestions: columns through aliases, tables of a schema, and quoting where needed', async () => {
  const byAlias = await suggestAt('SELECT o.| FROM sales.orders o');
  assert.deepEqual(byAlias.map((s) => [s.label, s.insertText]), [['order_id', 'order_id'], ['Amount', '"Amount"']]);
  const inSchema = await suggestAt('SELECT * FROM sales.|');
  assert.deepEqual(inSchema.map((s) => s.label).sort(), ['items', 'orders']);
  const tables = await suggestAt('SELECT * FROM |');
  const insert = Object.fromEntries(tables.filter((s) => s.kind !== 'schema').map((s) => [`${s.detail}`, s.insertText]));
  assert.equal(insert['table · public'], 'items', 'visible on the search path: no schema needed');
  assert.equal(insert['table · sales'] === 'sales.orders' || insert['table · sales'] === 'sales.items', true);
  assert.ok(tables.some((s) => s.insertText === 'sales.items'), 'hidden by public.items: qualified');
  assert.ok(tables.some((s) => s.insertText === '"order"'), 'reserved word: quoted');
  assert.deepEqual(tables.filter((s) => s.kind === 'schema').map((s) => s.label), ['public', 'sales']);
});

test('suggestions anywhere else: columns of the tables in the statement first, then tables and keywords', async () => {
  const items = await suggestAt('SELECT | FROM items');
  assert.equal(items[0].kind, 'column');
  assert.equal(items[0].label, 'id', 'primary key first');
  assert.ok(items.some((s) => s.kind === 'keyword' && s.label === 'WHERE'));
  assert.deepEqual(await suggestAt("SELECT 'x|' FROM items"), []);
  assert.deepEqual(await suggestAt('SELECT nope.| FROM items'), []);
});

test('hover: tables, aliases and columns', async () => {
  const hover = async (s: string) => {
    const { text, offset } = at(s);
    const target = nameAt(text, offset);
    return target ? hoverText(target, tableRefs(text, statementTokens(text, offset).all), catalog) : undefined;
  };
  const table = await hover('SELECT * FROM ite|ms');
  assert.match(table ?? '', /public\\\.items\*\* · table · about 50 rows/);
  assert.match(table ?? '', /id +integer +PK/);
  const column = await hover('SELECT o.Am|ount FROM sales.orders o');
  assert.equal(column, undefined, 'unquoted Amount folds to amount, which does not exist');
  const quoted = await hover('SELECT o."Am|ount" FROM sales.orders o');
  assert.match(quoted ?? '', /`numeric\(10,2\)` · nullable/);
  const plain = await hover('SELECT na|me FROM items');
  assert.match(plain ?? '', /items\\\.name\*\* `text` · not null\n\nDisplay name/);
  assert.equal(await hover('SELECT 1 + |  2'), undefined);
});

test('schema cache: loads once, retries after a failure, and can be invalidated', async () => {
  let now = 0;
  const calls: string[] = [];
  let fail = true;
  const db = {
    query: async (text: string, values?: unknown[]) => {
      calls.push(text.includes('current_schemas') ? 'path' : text.includes('pg_attribute') ? `cols:${values?.join('.')}` : 'tables');
      if (text.includes('pg_class') && !text.includes('pg_attribute') && fail) {
        fail = false;
        throw new Error('connection reset');
      }
      return { rows: text.includes('current_schemas') ? [{ schema: 'public' }] : [] };
    },
  };
  const cache = new SchemaCache(async () => db as unknown as Queryable, 60_000, () => now);
  const view = cache.view('c1', 'db');
  await assert.rejects(view.tables(), /connection reset/);
  await view.tables();
  await view.tables();
  await view.searchPath();
  await view.columns('public', 'items');
  await view.columns('public', 'items');
  assert.deepEqual(calls, ['tables', 'tables', 'path', 'cols:public.items']);
  cache.invalidate('c1');
  await view.tables();
  now = 120_000;
  await view.searchPath();
  assert.deepEqual(calls.slice(4), ['tables', 'path'], 'reloaded after invalidate and after the TTL');
});
