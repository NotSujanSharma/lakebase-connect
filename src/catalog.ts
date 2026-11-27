import type { QueryResultRow } from 'pg';

/** Anything with pg's query(text, values) shape: a Client, PoolClient or Pool. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export const LIST_DATABASES_SQL = 'SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname';

export const LIST_SCHEMAS_SQL = `SELECT n.nspname AS schema_name, pg_get_userbyid(n.nspowner) AS owner
  FROM pg_namespace n
 WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
 ORDER BY 1`;

export const MAX_TABLES = 1000;

export const LIST_TABLES_SQL = `SELECT n.nspname AS schema, c.relname AS name,
       CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view'
                      WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' END AS type,
       c.reltuples::bigint AS estimated_rows
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
   AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
   AND ($1::text IS NULL OR n.nspname = $1)
 ORDER BY 1, 2
 LIMIT $2`;

/** Schemas that unqualified names resolve to, in order (implicit schemas such as pg_catalog left out). */
export const SEARCH_PATH_SQL = 'SELECT unnest(current_schemas(false)) AS schema';

export const LIST_COLUMNS_SQL = `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
       pg_get_expr(d.adbin, d.adrelid) AS default, col_description(a.attrelid, a.attnum) AS comment,
       EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS primary_key
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
 ORDER BY a.attnum`;

export interface TableInfo {
  schema: string;
  name: string;
  type: string;
  /** Postgres' estimate; -1 when the table was never analyzed. Kept as text (bigint). */
  estimated_rows: string;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  comment: string | null;
  primary_key: boolean;
}

export async function listDatabases(db: Queryable): Promise<string[]> {
  return (await db.query<{ datname: string }>(LIST_DATABASES_SQL)).rows.map((r) => r.datname);
}

export async function listSchemas(db: Queryable): Promise<string[]> {
  return (await db.query<{ schema_name: string }>(LIST_SCHEMAS_SQL)).rows.map((r) => r.schema_name);
}

export async function listTables(db: Queryable, schema?: string, limit = MAX_TABLES): Promise<TableInfo[]> {
  return (await db.query<TableInfo & QueryResultRow>(LIST_TABLES_SQL, [schema ?? null, limit])).rows;
}

export async function searchPath(db: Queryable): Promise<string[]> {
  return (await db.query<{ schema: string }>(SEARCH_PATH_SQL)).rows.map((r) => r.schema);
}

export async function listColumns(db: Queryable, schema: string, table: string): Promise<ColumnInfo[]> {
  return (await db.query<ColumnInfo & QueryResultRow>(LIST_COLUMNS_SQL, [schema, table])).rows;
}

// Keywords that cannot be used as bare identifiers (Postgres reserved words).
const RESERVED = new Set(
  (
    'all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create ' +
    'current_catalog current_date current_role current_time current_timestamp current_user default deferrable desc ' +
    'distinct do else end except false fetch for foreign from grant group having in initially intersect into lateral ' +
    'leading limit localtime localtimestamp not null offset on only or order placing primary references returning ' +
    'select session_user some symmetric system_user table then to trailing true union unique user using variadic when where window with'
  ).split(' '),
);

/** Quotes an identifier only when it needs it, the way psql's \d shows names. */
export function quoteIdent(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) && !RESERVED.has(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

export function qualifiedName(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}
