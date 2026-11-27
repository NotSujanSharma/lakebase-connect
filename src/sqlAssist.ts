// Autocomplete and hover logic for SQL files. Works on tokens (see sqlText.ts) and a
// catalog interface, so it needs neither VS Code nor a database to test.
import { ColumnInfo, quoteIdent, TableInfo } from './catalog';
import { Token, tokenize } from './sqlText';

export interface CatalogView {
  tables(): Promise<TableInfo[]>;
  /** Schemas that unqualified names resolve to, in order. */
  searchPath(): Promise<string[]>;
  columns(schema: string, table: string): Promise<ColumnInfo[]>;
}

export interface TableRef {
  schema?: string;
  table: string;
  alias?: string;
}

export type CompletionContext =
  | { kind: 'none' }
  /** After `a.` or `a.b.`: members of a schema, table or alias. */
  | { kind: 'member'; qualifier: string[]; prefix: string }
  /** Where a table name goes: after FROM, JOIN, UPDATE, INTO, TABLE. */
  | { kind: 'table'; prefix: string }
  | { kind: 'any'; prefix: string };

export type SuggestionKind = 'schema' | 'table' | 'view' | 'column' | 'keyword';

export interface Suggestion {
  label: string;
  kind: SuggestionKind;
  insertText: string;
  /** What the editor matches the typed text against. */
  filterText: string;
  sortText: string;
  detail?: string;
  documentation?: string;
}

const TABLE_KEYWORDS = new Set(['from', 'join', 'update', 'into', 'table', 'truncate']);
const CLAUSE_WORDS = new Set(['select', 'from', 'where', 'group', 'order', 'having', 'limit', 'offset', 'set', 'values', 'on', 'join', 'returning', 'union', 'with', 'using']);
const ALIAS_STOP = new Set([
  'where', 'join', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'natural', 'on', 'using', 'group', 'order', 'limit', 'offset',
  'having', 'set', 'values', 'union', 'intersect', 'except', 'returning', 'window', 'fetch', 'for', 'lateral', 'tablesample', 'select',
  'default', 'do', 'when', 'then', 'as',
]);

export const KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT JOIN', 'INNER JOIN', 'ON', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT',
  'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS NULL', 'IS NOT NULL', 'IN', 'EXISTS', 'BETWEEN', 'LIKE', 'ILIKE', 'CASE', 'WHEN', 'THEN',
  'ELSE', 'END', 'WITH', 'UNION ALL', 'INSERT INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM', 'RETURNING', 'CREATE TABLE',
  'ALTER TABLE', 'DROP TABLE', 'CREATE INDEX', 'EXPLAIN', 'EXPLAIN ANALYZE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'COUNT(*)', 'COALESCE',
  'NOW()', 'CURRENT_DATE', 'ASC', 'DESC', 'TRUE', 'FALSE',
];

const lower = (s: string) => s.toLowerCase();

/** Identifier text as Postgres sees it: quoted names keep their case, others are folded to lower case. */
export function unquote(text: string): string {
  if (text.startsWith('"')) {
    const inner = text.length > 1 && text.endsWith('"') ? text.slice(1, -1) : text.slice(1);
    return inner.replace(/""/g, '"');
  }
  return text.toLowerCase();
}

/** Tokens of the statement around `offset`: all of it, and the part before the cursor (a token crossing the cursor is cut there). */
export function statementTokens(sql: string, offset: number): { before: Token[]; all: Token[] } {
  const tokens = tokenize(sql);
  let from = 0;
  let to = tokens.length;
  tokens.forEach((t, i) => {
    if (t.type === 'semicolon') {
      if (t.end <= offset) from = i + 1;
      else if (to === tokens.length && t.start >= offset) to = i;
    }
  });
  const all = tokens.slice(from, to);
  const before: Token[] = [];
  for (const t of all) {
    if (t.start >= offset) break;
    before.push(t.end > offset ? { ...t, end: offset, closed: t.type === 'word' || t.type === 'space' || t.type === 'other' } : t);
  }
  return { before, all };
}

function isName(t: Token | undefined): boolean {
  return !!t && (t.type === 'word' || (t.type === 'ident' && t.closed));
}

/** Walks back over `name.` pairs ending just before index `dotIndex` (the last dot). */
function qualifierBefore(sql: string, tokens: Token[], dotIndex: number): string[] {
  const parts: string[] = [];
  let j = dotIndex;
  while (j >= 1 && tokens[j].type === 'other' && sql.slice(tokens[j].start, tokens[j].end) === '.' && isName(tokens[j - 1]) && parts.length < 2) {
    parts.unshift(unquote(sql.slice(tokens[j - 1].start, tokens[j - 1].end)));
    j -= 2;
  }
  return parts;
}

/** The nearest clause keyword before index k, ignoring anything inside parentheses. */
function clauseBefore(sql: string, tokens: Token[], k: number): string | undefined {
  let depth = 0;
  for (let i = k; i >= 0; i--) {
    const text = sql.slice(tokens[i].start, tokens[i].end);
    if (tokens[i].type === 'other' && text === ')') depth++;
    else if (tokens[i].type === 'other' && text === '(') depth = Math.max(0, depth - 1);
    else if (depth === 0 && tokens[i].type === 'word' && CLAUSE_WORDS.has(lower(text))) return lower(text);
  }
  return undefined;
}

export function completionContext(sql: string, offset: number): CompletionContext {
  const { before } = statementTokens(sql, offset);
  const last = before[before.length - 1];
  const text = (t: Token) => sql.slice(t.start, t.end);
  if (last && last.end === offset && !last.closed && (last.type === 'string' || last.type === 'comment' || last.type === 'dollar')) {
    return { kind: 'none' };
  }
  let i = before.length - 1;
  let prefix = '';
  if (last && last.end === offset && (last.type === 'word' || (last.type === 'ident' && !last.closed))) {
    prefix = text(last);
    i--;
  }
  if (i >= 0 && before[i].type === 'other' && text(before[i]) === '.') {
    const qualifier = qualifierBefore(sql, before, i);
    if (qualifier.length) {
      return { kind: 'member', qualifier, prefix };
    }
  }
  let k = i;
  while (k >= 0 && (before[k].type === 'space' || before[k].type === 'comment')) k--;
  const prev = before[k];
  if (prev && prev.type === 'word' && TABLE_KEYWORDS.has(lower(text(prev)))) {
    return { kind: 'table', prefix };
  }
  if (prev && prev.type === 'other' && text(prev) === ',' && clauseBefore(sql, before, k - 1) === 'from') {
    return { kind: 'table', prefix };
  }
  return { kind: 'any', prefix };
}

/** Tables a statement refers to, with their aliases: FROM a x, b AS y, JOIN c, UPDATE d, INSERT INTO e. */
export function tableRefs(sql: string, tokens: Token[]): TableRef[] {
  const code = tokens.filter((t) => t.type !== 'space' && t.type !== 'comment');
  const text = (t: Token | undefined) => (t ? sql.slice(t.start, t.end) : '');
  const refs: TableRef[] = [];
  const readName = (j: number): { name: { schema?: string; table: string }; next: number } | undefined => {
    if (!isName(code[j]) || (code[j].type === 'word' && ALIAS_STOP.has(lower(text(code[j]))))) return undefined;
    if (text(code[j + 1]) === '.') {
      // "schema." still being typed is not a table yet.
      return isName(code[j + 2]) ? { name: { schema: unquote(text(code[j])), table: unquote(text(code[j + 2])) }, next: j + 3 } : undefined;
    }
    return { name: { table: unquote(text(code[j])) }, next: j + 1 };
  };
  for (let i = 0; i < code.length; i++) {
    const keyword = code[i].type === 'word' ? lower(text(code[i])) : '';
    if (!['from', 'join', 'update', 'into'].includes(keyword)) continue;
    let j = i + 1;
    for (;;) {
      if (lower(text(code[j])) === 'only') j++;
      const read = readName(j);
      // A function call such as generate_series(...) is not a table (but INSERT INTO t (cols) is).
      if (!read || (keyword !== 'into' && text(code[read.next]) === '(')) break;
      j = read.next;
      if (lower(text(code[j])) === 'as') j++;
      let alias: string | undefined;
      if (isName(code[j]) && !(code[j].type === 'word' && ALIAS_STOP.has(lower(text(code[j]))))) {
        alias = unquote(text(code[j]));
        j++;
      }
      refs.push({ ...read.name, alias });
      if (keyword === 'from' && text(code[j]) === ',') {
        j++;
        continue;
      }
      break;
    }
  }
  return refs;
}

async function resolveTable(catalog: CatalogView, schema: string | undefined, table: string): Promise<TableInfo | undefined> {
  const tables = await catalog.tables();
  if (schema) {
    return tables.find((t) => t.schema === schema && t.name === table);
  }
  for (const s of await catalog.searchPath()) {
    const found = tables.find((t) => t.schema === s && t.name === table);
    if (found) return found;
  }
  return tables.find((t) => t.name === table);
}

function findRef(refs: TableRef[], name: string): TableRef | undefined {
  return refs.find((r) => r.alias === name) ?? refs.find((r) => !r.alias && r.table === name) ?? refs.find((r) => r.table === name);
}

function columnSuggestions(table: TableInfo, columns: ColumnInfo[], showTable: boolean): Suggestion[] {
  return columns.map((c) => ({
    label: c.name,
    kind: 'column',
    insertText: quoteIdent(c.name),
    filterText: c.name,
    sortText: `0${c.primary_key ? '0' : '1'}${c.name}`,
    detail: showTable ? `${c.type} · ${table.name}` : c.type,
    documentation: columnText(table, c),
  }));
}

async function tableSuggestions(catalog: CatalogView, onlySchema?: string): Promise<Suggestion[]> {
  const [tables, path] = await Promise.all([catalog.tables(), catalog.searchPath()]);
  const firstVisible = new Map<string, string>();
  for (const s of path) {
    for (const t of tables) {
      if (t.schema === s && !firstVisible.has(t.name)) firstVisible.set(t.name, s);
    }
  }
  return tables
    .filter((t) => !onlySchema || t.schema === onlySchema)
    .map((t) => {
      const visible = onlySchema !== undefined || firstVisible.get(t.name) === t.schema;
      const rows = Number(t.estimated_rows);
      return {
        label: t.name,
        kind: t.type.includes('view') ? 'view' : 'table',
        insertText: visible ? quoteIdent(t.name) : `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`,
        filterText: t.name,
        sortText: `1${visible ? '0' : '1'}${t.name}`,
        detail: `${t.type} · ${t.schema}`,
        documentation: rows >= 0 ? `About ${rows.toLocaleString('en-US')} rows (Postgres estimate)` : undefined,
      } satisfies Suggestion;
    });
}

async function schemaSuggestions(catalog: CatalogView): Promise<Suggestion[]> {
  const schemas = [...new Set((await catalog.tables()).map((t) => t.schema))];
  return schemas.map((s) => ({ label: s, kind: 'schema', insertText: quoteIdent(s), filterText: s, sortText: `2${s}`, detail: 'schema' }));
}

/** Suggestions for a completion context, from the live schema. */
export async function suggest(ctx: CompletionContext, refs: TableRef[], catalog: CatalogView): Promise<Suggestion[]> {
  switch (ctx.kind) {
    case 'none':
      return [];
    case 'member': {
      if (ctx.qualifier.length === 2) {
        const table = await resolveTable(catalog, ctx.qualifier[0], ctx.qualifier[1]);
        return table ? columnSuggestions(table, await catalog.columns(table.schema, table.name), false) : [];
      }
      const q = ctx.qualifier[0];
      const ref = findRef(refs, q);
      const referenced = ref && (await resolveTable(catalog, ref.schema, ref.table));
      if (referenced) {
        return columnSuggestions(referenced, await catalog.columns(referenced.schema, referenced.name), false);
      }
      if ((await catalog.tables()).some((t) => t.schema === q)) {
        return tableSuggestions(catalog, q);
      }
      const table = await resolveTable(catalog, undefined, q);
      return table ? columnSuggestions(table, await catalog.columns(table.schema, table.name), false) : [];
    }
    case 'table':
      return [...(await tableSuggestions(catalog)), ...(await schemaSuggestions(catalog))];
    case 'any': {
      const seen = new Set<string>();
      const columns: Suggestion[] = [];
      for (const ref of refs) {
        const table = await resolveTable(catalog, ref.schema, ref.table);
        if (!table || seen.has(`${table.schema}.${table.name}`)) continue;
        seen.add(`${table.schema}.${table.name}`);
        columns.push(...columnSuggestions(table, await catalog.columns(table.schema, table.name), refs.length > 1));
      }
      const keywords: Suggestion[] = KEYWORDS.map((k) => ({ label: k, kind: 'keyword', insertText: k, filterText: k, sortText: `9${k}` }));
      return [...columns, ...(await tableSuggestions(catalog)), ...(await schemaSuggestions(catalog)), ...keywords];
    }
  }
}

/** The name under the cursor, with any `a.` / `a.b.` qualifier in front of it. */
export function nameAt(sql: string, offset: number): { qualifier: string[]; name: string; start: number; end: number } | undefined {
  const tokens = tokenize(sql);
  const index = tokens.findIndex((t) => t.start <= offset && offset <= t.end && isName(t));
  if (index < 0) return undefined;
  const t = tokens[index];
  const qualifier = index >= 1 ? qualifierBefore(sql, tokens, index - 1) : [];
  return { qualifier, name: unquote(sql.slice(t.start, t.end)), start: t.start, end: t.end };
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

function columnText(table: TableInfo, c: ColumnInfo): string {
  const lines = [c.primary_key ? 'Primary key' : c.nullable ? 'Nullable' : 'Not null'];
  if (c.default) lines.push(`Default: ${c.default}`);
  if (c.comment) lines.push(c.comment);
  return `${table.schema}.${table.name}.${c.name} ${c.type}\n${lines.join('\n')}`;
}

function tableMarkdown(table: TableInfo, columns: ColumnInfo[]): string {
  const rows = Number(table.estimated_rows);
  const head = `**${escapeMarkdown(`${table.schema}.${table.name}`)}** · ${table.type}${rows >= 0 ? ` · about ${rows.toLocaleString('en-US')} rows` : ''}`;
  const width = Math.min(30, Math.max(...columns.map((c) => c.name.length), 4));
  const shown = columns.slice(0, 40).map((c) => `${c.name.padEnd(width)}  ${c.type}${c.primary_key ? '  PK' : !c.nullable ? '  NOT NULL' : ''}`);
  if (columns.length > 40) shown.push(`… ${columns.length - 40} more`);
  return `${head}\n\n\`\`\`\n${shown.join('\n')}\n\`\`\``;
}

function columnMarkdown(table: TableInfo, c: ColumnInfo): string {
  const facts = [c.primary_key ? 'primary key' : c.nullable ? 'nullable' : 'not null'];
  if (c.default) facts.push(`default \`${c.default.replace(/`/g, "'")}\``);
  let md = `**${escapeMarkdown(`${table.name}.${c.name}`)}** \`${c.type}\` · ${facts.join(' · ')}`;
  if (c.comment) md += `\n\n${escapeMarkdown(c.comment)}`;
  return md;
}

/** Hover text (Markdown) for the name under the cursor, or undefined when it is not a known table or column. */
export async function hoverText(target: { qualifier: string[]; name: string }, refs: TableRef[], catalog: CatalogView): Promise<string | undefined> {
  const columnOf = async (table: TableInfo | undefined, name: string) => {
    if (!table) return undefined;
    const column = (await catalog.columns(table.schema, table.name)).find((c) => c.name === name);
    return column ? columnMarkdown(table, column) : undefined;
  };
  const tableInfo = async (table: TableInfo | undefined) => (table ? tableMarkdown(table, await catalog.columns(table.schema, table.name)) : undefined);
  const { qualifier, name } = target;
  if (qualifier.length === 2) {
    return columnOf(await resolveTable(catalog, qualifier[0], qualifier[1]), name);
  }
  if (qualifier.length === 1) {
    const ref = findRef(refs, qualifier[0]);
    const referenced = ref && (await resolveTable(catalog, ref.schema, ref.table));
    if (referenced) return columnOf(referenced, name);
    if ((await catalog.tables()).some((t) => t.schema === qualifier[0])) {
      return tableInfo(await resolveTable(catalog, qualifier[0], name));
    }
    return columnOf(await resolveTable(catalog, undefined, qualifier[0]), name);
  }
  const aliased = refs.find((r) => r.alias === name);
  if (aliased) return tableInfo(await resolveTable(catalog, aliased.schema, aliased.table));
  const referenced = refs.find((r) => r.table === name);
  if (referenced) return tableInfo(await resolveTable(catalog, referenced.schema, referenced.table));
  for (const ref of refs) {
    const text = await columnOf(await resolveTable(catalog, ref.schema, ref.table), name);
    if (text) return text;
  }
  return tableInfo(await resolveTable(catalog, undefined, name));
}
