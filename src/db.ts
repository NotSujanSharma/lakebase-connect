import { isIP } from 'node:net';
import type * as tls from 'node:tls';
import { Client, ClientBase, ClientConfig, CustomTypesConfig, Pool, QueryArrayResult } from 'pg';
import Cursor from 'pg-cursor';
import { ResultField, StatementResult } from './results';
import { countStatements } from './sqlText';

export const APPLICATION_NAME = 'lakebase-connect-vscode';

export interface PgTarget {
  host: string;
  /** Connect to this IP address instead of looking up `host`, which is still used for TLS (libpq's hostaddr). */
  hostAddress?: string;
  port: number;
  user: string;
  database: string;
  /** Called for every new connection, so a fresh Lakebase token is always used. */
  password: () => Promise<string>;
  ssl: tls.ConnectionOptions;
}

const identity = (value: string) => value;
const toInt = (value: string) => parseInt(value, 10);
const toFloat = (value: string) => parseFloat(value);

/**
 * Keep values as Postgres prints them (no time zone conversion, no precision loss),
 * except small numbers and booleans.
 */
export const TEXT_TYPES: CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: string) => {
    if (format === 'binary') {
      return identity;
    }
    switch (oid) {
      case 16:
        return (value: string) => value === 't';
      case 21:
      case 23:
      case 26:
        return toInt;
      case 700:
      case 701:
        return toFloat;
      default:
        return identity;
    }
  }) as CustomTypesConfig['getTypeParser'],
};

export function clientConfig(target: PgTarget): ClientConfig {
  return {
    host: target.hostAddress || target.host,
    port: target.port,
    user: target.user,
    database: target.database,
    password: target.password,
    // SNI and the certificate check use the host name even when connecting to an IP address.
    // SNI must not be an IP address (RFC 6066), so a host given as one is left to node-postgres.
    ssl: isIP(target.host) ? { ...target.ssl } : { ...target.ssl, servername: target.host },
    application_name: APPLICATION_NAME,
    connectionTimeoutMillis: 30_000,
    keepAlive: true,
    types: TEXT_TYPES,
  };
}

export async function openClient(target: PgTarget): Promise<Client> {
  const client = new Client(clientConfig(target));
  // An unhandled 'error' event would crash the extension host.
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (err) {
    client.end().catch(() => undefined);
    throw err;
  }
  return client;
}

export function createPool(target: PgTarget, onError: (err: Error) => void): Pool {
  const pool = new Pool({ ...clientConfig(target), max: 3, idleTimeoutMillis: 60_000 });
  pool.on('error', onError);
  return pool;
}

function toFields(fields: Array<{ name: string; dataTypeID: number }> | undefined): ResultField[] {
  return (fields ?? []).map((f) => ({ name: f.name, dataTypeID: f.dataTypeID }));
}

/** Runs one statement through a cursor, so at most maxRows + 1 rows are ever read. */
export function executeOne(client: ClientBase, sql: string, maxRows: number): Promise<StatementResult> {
  const cursor = client.query(new Cursor(sql, undefined, { rowMode: 'array', types: TEXT_TYPES }));
  return new Promise((resolve, reject) => {
    cursor.read(maxRows + 1, (err, rows, result) => {
      if (err) {
        // pg-cursor already synced the connection after an error.
        reject(err);
        return;
      }
      const all = rows as unknown as unknown[][];
      const truncated = all.length > maxRows;
      const fields = toFields(result?.fields);
      const statement: StatementResult = {
        command: result?.command || (fields.length ? 'SELECT' : ''),
        rowCount: truncated ? null : (result?.rowCount ?? null),
        fields,
        rows: truncated ? all.slice(0, maxRows) : all,
        truncated,
      };
      cursor.close((closeErr) => (closeErr ? reject(closeErr) : resolve(statement)));
    });
  });
}

/**
 * Runs SQL text as typed. A single statement goes through a cursor (row limit without
 * loading everything); several statements are sent together as one simple query and
 * Postgres returns a result for each.
 */
export async function execute(client: ClientBase, sql: string, maxRows: number): Promise<StatementResult[]> {
  const count = countStatements(sql);
  if (count === 0) {
    return [];
  }
  if (count === 1) {
    return [await executeOne(client, sql, maxRows)];
  }
  const raw = (await client.query({ text: sql, rowMode: 'array', types: TEXT_TYPES })) as unknown as
    | QueryArrayResult
    | QueryArrayResult[];
  const results = Array.isArray(raw) ? raw : [raw];
  return results.map((r) => {
    const rows = (r.rows ?? []) as unknown[][];
    const truncated = rows.length > maxRows;
    return {
      command: r.command ?? '',
      rowCount: r.rowCount ?? null,
      fields: toFields(r.fields),
      rows: truncated ? rows.slice(0, maxRows) : rows,
      truncated,
    };
  });
}

/** The backend process ID of a connected client (pg sets it from BackendKeyData). */
export function backendPid(client: Client): number | undefined {
  const pid = (client as unknown as { processID?: number | null }).processID;
  return typeof pid === 'number' ? pid : undefined;
}
