import type { Client } from 'pg';
import { ConnectionConfig } from './connections';
import { Identity } from './databricksApi';
import { backendPid, execute, openClient } from './db';
import { StatementResult } from './results';
import { LakebaseService } from './service';

export function isPgAuthFailure(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return code === '28P01' || code === '28000';
}

export class QueryAlreadyRunningError extends Error {
  constructor() {
    super('A query is already running. Cancel it first ("Lakebase: Cancel Query").');
  }
}

/**
 * The editor's connection: one long-lived Postgres client, so session state such as
 * BEGIN, SET and temporary tables carries over between runs, like in psql.
 */
export class ActiveSession {
  private client?: Client;
  private alive = false;
  private appliedTimeoutMs?: number;
  private runningSince?: number;

  constructor(
    readonly connection: ConnectionConfig,
    public database: string,
    readonly username: string,
    readonly identity: Identity | undefined,
    private readonly service: LakebaseService,
    private readonly log: (line: string) => void,
  ) {}

  get isRunning(): boolean {
    return this.runningSince !== undefined;
  }

  get isOpen(): boolean {
    return this.alive;
  }

  /** Opens the client if needed. Retries once with a fresh credential if Postgres rejects the login. */
  async ensureClient(): Promise<Client> {
    if (this.client && this.alive) {
      return this.client;
    }
    let client: Client;
    try {
      client = await openClient(await this.service.pgTarget(this.connection, this.database));
    } catch (err) {
      if (!isPgAuthFailure(err)) {
        throw err;
      }
      this.log('Postgres rejected the login; fetching a fresh Lakebase credential and retrying once.');
      await this.service.getCredential(this.connection, true);
      client = await openClient(await this.service.pgTarget(this.connection, this.database));
    }
    client.on('end', () => {
      if (this.client === client) {
        this.alive = false;
      }
    });
    client.on('error', (err) => {
      if (this.client === client) {
        this.alive = false;
        this.log(`Postgres connection lost: ${err.message}. It will reconnect on the next query.`);
      }
    });
    client.on('notice', (notice) => this.log(`${notice.severity ?? 'NOTICE'}:  ${notice.message}`));
    this.client = client;
    this.alive = true;
    this.appliedTimeoutMs = undefined;
    return client;
  }

  async run(sql: string, maxRows: number, timeoutSeconds: number): Promise<StatementResult[]> {
    if (this.runningSince !== undefined) {
      throw new QueryAlreadyRunningError();
    }
    this.runningSince = Date.now();
    try {
      const client = await this.ensureClient();
      const timeoutMs = Math.max(0, Math.round(timeoutSeconds * 1000));
      if (this.appliedTimeoutMs !== timeoutMs) {
        await client.query(`SET statement_timeout = ${timeoutMs}`);
        this.appliedTimeoutMs = timeoutMs;
      }
      return await execute(client, sql, maxRows);
    } finally {
      this.runningSince = undefined;
    }
  }

  /** Cancels the running query with pg_cancel_backend, or closes the connection if that fails. */
  async cancel(): Promise<'cancelled' | 'closed' | 'idle'> {
    const client = this.client;
    if (!this.isRunning || !client) {
      return 'idle';
    }
    const pid = backendPid(client);
    if (pid !== undefined) {
      try {
        const pool = await this.service.pool(this.connection, this.database);
        const res = await pool.query<{ ok: boolean }>('SELECT pg_cancel_backend($1) AS ok', [pid]);
        if (res.rows[0]?.ok) {
          return 'cancelled';
        }
      } catch (err) {
        this.log(`pg_cancel_backend failed (${(err as Error).message}); closing the connection instead.`);
      }
    }
    await this.closeClient();
    return 'closed';
  }

  async useDatabase(database: string): Promise<void> {
    if (database === this.database && this.alive) {
      return;
    }
    const previous = this.database;
    await this.closeClient();
    this.database = database;
    try {
      await this.ensureClient();
    } catch (err) {
      this.database = previous;
      throw err;
    }
  }

  async listDatabases(): Promise<string[]> {
    const client = await this.ensureClient();
    if (this.isRunning) {
      const pool = await this.service.pool(this.connection, this.database);
      return (await pool.query<{ datname: string }>(LIST_DATABASES_SQL)).rows.map((r) => r.datname);
    }
    return (await client.query<{ datname: string }>(LIST_DATABASES_SQL)).rows.map((r) => r.datname);
  }

  private async closeClient(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.alive = false;
    if (client) {
      await client.end().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    await this.closeClient();
  }
}

export const LIST_DATABASES_SQL = 'SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname';
