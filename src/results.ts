import { positionToLineColumn } from './sqlText';

export interface ResultField {
  name: string;
  dataTypeID: number;
}

export interface StatementResult {
  /** Command tag, for example SELECT, INSERT, CREATE. */
  command: string;
  /** Rows returned or affected, when Postgres reports it. */
  rowCount: number | null;
  fields: ResultField[];
  rows: unknown[][];
  /** True when more rows were available than were fetched. */
  truncated: boolean;
}

/** Postgres type OIDs that are numeric, so their columns are right-aligned. */
const NUMERIC_OIDS = new Set([20, 21, 23, 26, 700, 701, 1700, 790]);

/** Common type OIDs, so results can carry readable type names. */
export const TYPE_NAMES: Record<number, string> = {
  16: 'bool',
  17: 'bytea',
  18: 'char',
  19: 'name',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  25: 'text',
  26: 'oid',
  114: 'json',
  142: 'xml',
  700: 'float4',
  701: 'float8',
  790: 'money',
  869: 'inet',
  1042: 'bpchar',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1186: 'interval',
  1266: 'timetz',
  1700: 'numeric',
  2950: 'uuid',
  3802: 'jsonb',
  1000: 'bool[]',
  1007: 'int4[]',
  1016: 'int8[]',
  1009: 'text[]',
  1015: 'varchar[]',
};

export function typeName(oid: number): string {
  return TYPE_NAMES[oid] ?? `oid:${oid}`;
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }
  if (typeof value === 'string') {
    return value.replace(/\r?\n/g, '↵').replace(/\t/g, ' ');
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    return `\\x${value.toString('hex')}`;
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function clip(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, Math.max(1, width - 1))}…` : text;
}

/** psql-style aligned text table. */
export function formatTable(fields: ResultField[], rows: unknown[][], maxColumnWidth = 60): string {
  if (fields.length === 0) {
    return '';
  }
  const header = fields.map((f) => clip(f.name, maxColumnWidth));
  const body = rows.map((row) => fields.map((_, i) => clip(formatValue(row[i]), maxColumnWidth)));
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)));
  const numeric = fields.map((f) => NUMERIC_OIDS.has(f.dataTypeID));

  const lines: string[] = [];
  lines.push(' ' + header.map((h, i) => h.padEnd(widths[i])).join(' | '));
  lines.push(widths.map((w) => '-'.repeat(w + 2)).join('+'));
  for (const row of body) {
    lines.push(' ' + row.map((cell, i) => (numeric[i] && cell !== 'NULL' ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))).join(' | '));
  }
  return lines.map((l) => l.trimEnd()).join('\n');
}

/** One result block for the output channel: table (if any) plus a summary line. */
export function formatStatementResult(result: StatementResult, maxColumnWidth = 60): string {
  const parts: string[] = [];
  if (result.fields.length > 0) {
    parts.push(formatTable(result.fields, result.rows, maxColumnWidth));
    const n = result.rows.length;
    parts.push(
      result.truncated
        ? `(first ${n} row${n === 1 ? '' : 's'} shown; more rows are available. Change lakebaseConnect.maxRows to see more.)`
        : `(${n} row${n === 1 ? '' : 's'})`,
    );
  } else {
    parts.push(commandSummary(result));
  }
  return parts.join('\n');
}

export function commandSummary(result: StatementResult): string {
  const command = result.command || 'OK';
  if (result.rowCount === null || result.rowCount === undefined) {
    return command;
  }
  if (['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'COPY'].includes(command)) {
    return `${command}: ${result.rowCount} row${result.rowCount === 1 ? '' : 's'} affected`;
  }
  return command;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const text = typeof value === 'string' ? value : value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(fields: ResultField[], rows: unknown[][]): string {
  const lines = [fields.map((f) => csvCell(f.name)).join(',')];
  for (const row of rows) {
    lines.push(fields.map((_, i) => csvCell(row[i])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

export interface PgErrorLike {
  message: string;
  severity?: string;
  code?: string;
  detail?: string;
  hint?: string;
  position?: string;
  where?: string;
}

export function isPgError(err: unknown): err is PgErrorLike {
  const e = err as PgErrorLike | undefined;
  return !!e && typeof e.message === 'string' && typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && 'severity' in e;
}

/** psql-style error text: message, the line with a caret at the error position, detail and hint. */
export function formatPgError(err: PgErrorLike, sql: string): string {
  const lines = [`${err.severity ?? 'ERROR'}:  ${err.message}${err.code ? ` (SQLSTATE ${err.code})` : ''}`];
  const position = err.position ? Number(err.position) : NaN;
  if (Number.isFinite(position) && position > 0) {
    const { line, column } = positionToLineColumn(sql, position);
    const sourceLine = (sql.split('\n')[line - 1] ?? '').replace(/\t/g, ' ').replace(/\r$/, '');
    const prefix = `LINE ${line}: `;
    lines.push(`${prefix}${sourceLine}`);
    lines.push(`${' '.repeat(prefix.length + column - 1)}^`);
  }
  if (err.detail) {
    lines.push(`DETAIL:  ${err.detail}`);
  }
  if (err.hint) {
    lines.push(`HINT:  ${err.hint}`);
  }
  if (err.where) {
    lines.push(`CONTEXT:  ${err.where}`);
  }
  return lines.join('\n');
}

/** A statement result shaped for the results grid webview (plain JSON). */
export interface StatementView {
  command: string;
  summary: string;
  rowCount: number | null;
  truncated: boolean;
  columns: Array<{ name: string; type: string; numeric: boolean }>;
  rows: unknown[][];
}

export function toStatementView(result: StatementResult): StatementView {
  return {
    command: result.command || 'OK',
    summary: result.fields.length
      ? `${result.rows.length}${result.truncated ? '+' : ''} row${result.rows.length === 1 ? '' : 's'}`
      : commandSummary(result),
    rowCount: result.rowCount,
    truncated: result.truncated,
    columns: result.fields.map((f) => ({ name: f.name, type: typeName(f.dataTypeID), numeric: NUMERIC_OIDS.has(f.dataTypeID) })),
    rows: result.rows.map((row) => row.map((v) => (v === undefined ? null : typeof v === 'object' && v !== null ? formatValue(v) : v))),
  };
}
