import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AUTH_MODE_LABELS, ConnectionConfig, ConnectionStore } from '../connections';
import { executeOne, TEXT_TYPES } from '../db';
import { errorText, explainError } from '../errors';
import { commandSummary, StatementResult, typeName } from '../results';
import { LakebaseService } from '../service';
import { ActiveSession, isPgAuthFailure, LIST_DATABASES_SQL } from '../session';
import { checkAiSql, isConnectionAllowed } from './guard';

export type ToolSource = 'MCP' | 'Copilot tool';

export interface AiSettings {
  allowWrites: boolean;
  allowedConnections: string[];
  maxRows: number;
  queryTimeoutSeconds: number;
  maxResultChars: number;
}

export interface AiContext {
  store: ConnectionStore;
  service: LakebaseService;
  active: () => ActiveSession | undefined;
  settings: () => AiSettings;
  /** Shows the full SQL in a modal dialog; resolves true only if the user approves. */
  confirmWrite: (request: { source: ToolSource; connection: string; database: string; sql: string }) => Promise<boolean>;
  /** Lets the user know an AI agent asked for a connection that is not on the allow list. */
  onNotAllowed: (connectionName: string) => void;
  log: (line: string) => void;
}

/** An error whose message is meant for the AI agent. */
export class ToolError extends Error {}

const connectionArg = z.string().optional().describe('Saved connection name. Defaults to the active connection.');
const databaseArg = z.string().optional().describe("Database name. Defaults to the connection's current database.");

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  readOnly: boolean;
  run: (args: Record<string, unknown>, ctx: AiContext, source: ToolSource) => Promise<unknown>;
}

interface Target {
  connection: ConnectionConfig;
  database: string;
}

function resolveTarget(ctx: AiContext, args: { connection?: unknown; database?: unknown }): Target {
  const active = ctx.active();
  let connection: ConnectionConfig | undefined;
  if (typeof args.connection === 'string' && args.connection.trim()) {
    connection = ctx.store.findByName(args.connection) ?? ctx.store.get(args.connection);
    if (!connection) {
      throw new ToolError(`There is no saved connection named "${args.connection}". Call list_connections to see the names.`);
    }
  } else if (active) {
    connection = active.connection;
  } else {
    throw new ToolError(
      'There is no active Lakebase connection. Ask the user to run "Lakebase: Connect" in VS Code, or pass a connection name from list_connections.',
    );
  }
  if (!isConnectionAllowed(connection.name, ctx.settings().allowedConnections)) {
    ctx.onNotAllowed(connection.name);
    throw new ToolError(
      `AI access to the connection "${connection.name}" is not allowed. The user can allow it with the VS Code command "Lakebase: Manage AI Access to Connections".`,
    );
  }
  const database =
    typeof args.database === 'string' && args.database.trim()
      ? args.database.trim()
      : active && active.connection.id === connection.id
        ? active.database
        : connection.database;
  return { connection, database };
}

async function borrow(ctx: AiContext, target: Target): Promise<PoolClient> {
  const pool = await ctx.service.pool(target.connection, target.database);
  try {
    return await pool.connect();
  } catch (err) {
    if (!isPgAuthFailure(err)) {
      throw err;
    }
    await ctx.service.getCredential(target.connection, true);
    return pool.connect();
  }
}

/** Runs work inside BEGIN [READ ONLY] ... ROLLBACK/COMMIT with a statement_timeout. */
async function inTransaction<T>(
  ctx: AiContext,
  target: Target,
  readOnly: boolean,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await borrow(ctx, target);
  let broken = false;
  try {
    await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    const timeoutMs = Math.max(1, Math.round(ctx.settings().queryTimeoutSeconds * 1000));
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    const result = await work(client);
    await client.query(readOnly ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

async function readOnlyQuery<R extends Record<string, unknown>>(ctx: AiContext, target: Target, text: string, values: unknown[] = []): Promise<R[]> {
  return inTransaction(ctx, target, true, async (client) => (await client.query<R>({ text, values, types: TEXT_TYPES })).rows);
}

function oneLine(sql: string, max = 500): string {
  const flat = sql.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Runs one AI-supplied statement: read-only first; writes only when allowed and confirmed. */
async function runStatement(ctx: AiContext, target: Target, sql: string, maxRows: number, source: ToolSource, tool: string): Promise<StatementResult> {
  const guard = checkAiSql(sql);
  if (!guard.ok) {
    throw new ToolError(guard.reason);
  }
  const where = `${target.connection.name}/${target.database}`;
  ctx.log(`[${source}] ${tool} on ${where}: ${oneLine(guard.statement)}`);
  const started = Date.now();

  const writePath = async (): Promise<StatementResult> => {
    if (!ctx.settings().allowWrites) {
      throw new ToolError(
        'This statement can change data or the database, and AI writes are turned off (setting lakebaseConnect.mcp.allowWrites). Show the SQL to the user so they can run it themselves.',
      );
    }
    const approved = await ctx.confirmWrite({ source, connection: target.connection.name, database: target.database, sql: guard.statement });
    if (!approved) {
      ctx.log(`[${source}] write declined by the user.`);
      throw new ToolError('The user declined to run this statement.');
    }
    ctx.log(`[${source}] write approved by the user.`);
    return inTransaction(ctx, target, false, (client) => executeOne(client, guard.statement, maxRows));
  };

  try {
    let result: StatementResult;
    if (guard.mayWrite) {
      result = await writePath();
    } else {
      try {
        result = await inTransaction(ctx, target, true, (client) => executeOne(client, guard.statement, maxRows));
      } catch (err) {
        // 25006: read_only_sql_transaction. Postgres itself tells us this statement writes.
        if ((err as { code?: string }).code !== '25006') {
          throw err;
        }
        result = await writePath();
      }
    }
    const rows = result.fields.length ? `${result.rows.length}${result.truncated ? '+' : ''} rows` : commandSummary(result);
    ctx.log(`[${source}] → ${rows} in ${Date.now() - started} ms`);
    return result;
  } catch (err) {
    if (!(err instanceof ToolError)) {
      ctx.log(`[${source}] → failed: ${errorText(err)}`);
    }
    throw err;
  }
}

const MAX_CELL_CHARS = 2000;

function shapeRows(result: StatementResult, maxChars: number) {
  const columns = result.fields.map((f) => ({ name: f.name, type: typeName(f.dataTypeID) }));
  const rows: unknown[][] = [];
  let size = JSON.stringify(columns).length + 200;
  let cut = false;
  for (const row of result.rows) {
    const cells = row.map((v) => (typeof v === 'string' && v.length > MAX_CELL_CHARS ? `${v.slice(0, MAX_CELL_CHARS)}…[truncated]` : v));
    const cost = JSON.stringify(cells).length + 1;
    if (size + cost > maxChars) {
      cut = true;
      break;
    }
    rows.push(cells);
    size += cost;
  }
  return {
    command: result.command,
    rowCount: result.rowCount,
    columns,
    rows,
    truncated: result.truncated || cut,
    ...(result.truncated || cut
      ? { note: `Only the first ${rows.length} rows are included. Add a WHERE clause, LIMIT or aggregation to see the rest.` }
      : {}),
  };
}

function clampRows(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(5000, Math.max(1, n));
}

export const TOOLS: ToolDefinition[] = [
  {
    name: 'list_connections',
    title: 'List Lakebase connections',
    description:
      'List saved Lakebase connections (names, sign-in modes, whether AI may use them, which one is active). Never returns secrets.',
    inputSchema: {},
    readOnly: true,
    run: async (_args, ctx) => {
      const active = ctx.active();
      const allowed = ctx.settings().allowedConnections;
      return ctx.store.list().map((c) => ({
        name: c.name,
        signInMode: AUTH_MODE_LABELS[c.authMode],
        lakebaseType: c.lakebaseType,
        defaultDatabase: c.database,
        aiAllowed: isConnectionAllowed(c.name, allowed),
        active: active?.connection.id === c.id,
      }));
    },
  },
  {
    name: 'get_active_connection',
    title: 'Get the active Lakebase connection',
    description: 'Get the Lakebase connection the user is currently connected to: connection name, database and the identity it is signed in as.',
    inputSchema: {},
    readOnly: true,
    run: async (_args, ctx) => {
      const active = ctx.active();
      if (!active) {
        return { connected: false, message: 'Not connected. The user can run "Lakebase: Connect" in VS Code.' };
      }
      return {
        connected: true,
        connection: active.connection.name,
        database: active.database,
        postgresUser: active.username,
        signedInAs: active.identity?.userName,
        signInMode: AUTH_MODE_LABELS[active.connection.authMode],
        aiAllowed: isConnectionAllowed(active.connection.name, ctx.settings().allowedConnections),
      };
    },
  },
  {
    name: 'list_databases',
    title: 'List databases',
    description: 'List the databases on a Lakebase Postgres endpoint.',
    inputSchema: { connection: connectionArg },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      ctx.log(`[${source}] list_databases on ${target.connection.name}`);
      const rows = await readOnlyQuery<{ datname: string }>(ctx, target, LIST_DATABASES_SQL);
      return rows.map((r) => r.datname);
    },
  },
  {
    name: 'list_schemas',
    title: 'List schemas',
    description: 'List the schemas in a Lakebase Postgres database (system schemas are left out).',
    inputSchema: { connection: connectionArg, database: databaseArg },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      ctx.log(`[${source}] list_schemas on ${target.connection.name}/${target.database}`);
      const rows = await readOnlyQuery<{ schema_name: string; owner: string }>(
        ctx,
        target,
        `SELECT n.nspname AS schema_name, pg_get_userbyid(n.nspowner) AS owner
           FROM pg_namespace n
          WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
          ORDER BY 1`,
      );
      return rows;
    },
  },
  {
    name: 'list_tables',
    title: 'List tables',
    description: 'List tables and views in a Lakebase Postgres database, optionally only in one schema.',
    inputSchema: {
      connection: connectionArg,
      database: databaseArg,
      schema: z.string().optional().describe('Only list tables in this schema.'),
    },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      const schema = typeof args.schema === 'string' && args.schema.trim() ? args.schema.trim() : null;
      ctx.log(`[${source}] list_tables on ${target.connection.name}/${target.database}${schema ? ` (schema ${schema})` : ''}`);
      const rows = await readOnlyQuery(
        ctx,
        target,
        `SELECT n.nspname AS schema, c.relname AS name,
                CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view'
                               WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' END AS type,
                c.reltuples::bigint AS estimated_rows
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
            AND ($1::text IS NULL OR n.nspname = $1)
          ORDER BY 1, 2
          LIMIT 1000`,
        [schema],
      );
      return { tables: rows, ...(rows.length === 1000 ? { note: 'Only the first 1000 are listed. Pass a schema to narrow it down.' } : {}) };
    },
  },
  {
    name: 'describe_table',
    title: 'Describe a table',
    description: 'Describe a Lakebase Postgres table: columns, types, nullability, defaults, primary key and indexes.',
    inputSchema: {
      connection: connectionArg,
      database: databaseArg,
      schema: z.string().optional().describe('Schema name. Defaults to public.'),
      table: z.string().describe('Table name.'),
    },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      let table = typeof args.table === 'string' ? args.table.trim() : '';
      let schema = typeof args.schema === 'string' && args.schema.trim() ? args.schema.trim() : '';
      if (!table) {
        throw new ToolError('Pass a table name.');
      }
      if (!schema && /^[^."]+\.[^."]+$/.test(table)) {
        [schema, table] = table.split('.');
      }
      schema ||= 'public';
      ctx.log(`[${source}] describe_table ${schema}.${table} on ${target.connection.name}/${target.database}`);
      return inTransaction(ctx, target, true, async (client) => {
        const rel = await client.query<{ oid: string; kind: string; comment: string | null }>(
          `SELECT c.oid::text AS oid, c.relkind::text AS kind, obj_description(c.oid, 'pg_class') AS comment
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1 AND c.relname = $2`,
          [schema, table],
        );
        if (rel.rows.length === 0) {
          throw new ToolError(`Table ${schema}.${table} was not found. Call list_tables to see what exists.`);
        }
        const oid = rel.rows[0].oid;
        const columns = await client.query(
          `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
                  pg_get_expr(d.adbin, d.adrelid) AS default, col_description(a.attrelid, a.attnum) AS comment
             FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
            WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY a.attnum`,
          [oid],
        );
        const primaryKey = await client.query<{ name: string }>(
          `SELECT a.attname AS name
             FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
            WHERE i.indrelid = $1::oid AND i.indisprimary
            ORDER BY array_position(i.indkey, a.attnum)`,
          [oid],
        );
        const indexes = await client.query(
          `SELECT ic.relname AS name, pg_get_indexdef(i.indexrelid) AS definition, i.indisunique AS unique
             FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
            WHERE i.indrelid = $1::oid
            ORDER BY 1`,
          [oid],
        );
        return {
          schema,
          table,
          kind: rel.rows[0].kind,
          comment: rel.rows[0].comment,
          columns: columns.rows,
          primaryKey: primaryKey.rows.map((r) => r.name),
          indexes: indexes.rows,
        };
      });
    },
  },
  {
    name: 'run_query',
    title: 'Run a SQL query',
    description:
      'Run one SQL statement on Lakebase Postgres and get rows back as JSON (columns plus rows as arrays). Runs in a read-only transaction with a timeout and a row limit. Writes are refused unless the user turned them on, and then each write needs the user\'s confirmation. Send one statement per call, without BEGIN/COMMIT.',
    inputSchema: {
      sql: z.string().describe('One SQL statement.'),
      connection: connectionArg,
      database: databaseArg,
      max_rows: z.number().int().min(1).max(5000).optional().describe('Maximum rows to return. Defaults to the lakebaseConnect.mcp.maxRows setting.'),
    },
    readOnly: false,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      const settings = ctx.settings();
      const result = await runStatement(ctx, target, String(args.sql ?? ''), clampRows(args.max_rows, settings.maxRows), source, 'run_query');
      return { connection: target.connection.name, database: target.database, ...shapeRows(result, settings.maxResultChars) };
    },
  },
  {
    name: 'explain_query',
    title: 'Explain a SQL query',
    description:
      'Get the Postgres EXPLAIN plan for one SQL statement on Lakebase. analyze=true (EXPLAIN ANALYZE, which really runs the statement) is only allowed when the user has turned on AI writes.',
    inputSchema: {
      sql: z.string().describe('One SQL statement to explain.'),
      connection: connectionArg,
      database: databaseArg,
      analyze: z.boolean().optional().describe('Use EXPLAIN ANALYZE. Only allowed when AI writes are turned on.'),
    },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      const guard = checkAiSql(String(args.sql ?? ''));
      if (!guard.ok) {
        throw new ToolError(guard.reason);
      }
      if (/^\s*EXPLAIN\b/i.test(guard.statement.replace(/^[\s(]+/, ''))) {
        throw new ToolError('Pass the statement itself, without EXPLAIN.');
      }
      const analyze = args.analyze === true;
      if (analyze && !ctx.settings().allowWrites) {
        throw new ToolError('EXPLAIN ANALYZE really runs the statement, so it is only allowed when the user turns on AI writes (lakebaseConnect.mcp.allowWrites). Use analyze=false.');
      }
      const sql = `EXPLAIN ${analyze ? '(ANALYZE, BUFFERS) ' : ''}${guard.statement}`;
      const result = await runStatement(ctx, target, sql, 5000, source, 'explain_query');
      const plan = result.rows.map((r) => String(r[0])).join('\n');
      const max = ctx.settings().maxResultChars;
      return { connection: target.connection.name, database: target.database, plan: plan.length > max ? `${plan.slice(0, max)}\n…[truncated]` : plan };
    },
  },
];

/** Runs a tool by name and returns text for the agent. Errors become plain messages, never stack traces or secrets. */
export async function callTool(name: string, rawArgs: unknown, ctx: AiContext, source: ToolSource): Promise<{ text: string; isError: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    return { text: `Unknown tool ${name}.`, isError: true };
  }
  const parsed = z.object(tool.inputSchema).safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return { text: `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`, isError: true };
  }
  try {
    const result = await tool.run(parsed.data as Record<string, unknown>, ctx, source);
    return { text: JSON.stringify(result, null, 1), isError: false };
  } catch (err) {
    if (err instanceof ToolError) {
      return { text: err.message, isError: true };
    }
    const pg = err as { code?: string; message?: string; detail?: string; hint?: string; position?: string };
    // Class 28 is a login problem, which the friendly message explains better.
    if (typeof pg.code === 'string' && /^[0-9A-Z]{5}$/.test(pg.code) && !pg.code.startsWith('28')) {
      const parts = [`Postgres error ${pg.code}: ${pg.message}`];
      if (pg.detail) parts.push(`Detail: ${pg.detail}`);
      if (pg.hint) parts.push(`Hint: ${pg.hint}`);
      if (pg.position) parts.push(`Position: ${pg.position}`);
      return { text: parts.join('\n'), isError: true };
    }
    const friendly = explainError(err);
    return { text: friendly.hint ? `${friendly.message} ${friendly.hint}` : friendly.message, isError: true };
  }
}
