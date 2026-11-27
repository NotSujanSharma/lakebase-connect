import * as os from 'node:os';
import type { Pool } from 'pg';
import { createAuthProvider } from './auth';
import { AuthDeps, AuthProvider } from './auth/types';
import { ConnectionConfig, ConnectionStore, modeNeedsSecret } from './connections';
import { DatabricksApi, FetchFn, Identity } from './databricksApi';
import { createPool, PgTarget } from './db';
import { errorText } from './errors';
import { CredentialSource, LakebaseCredential, LakebaseCredentials } from './lakebase';
import { createHttpsFetch } from './net';
import { buildSsl, sharedTrust, TlsSettings } from './tls';

export interface ServiceSettings {
  tls: TlsSettings;
  databricksCliPath: string;
}

export interface ServiceDeps {
  store: ConnectionStore;
  settings: () => ServiceSettings;
  getMicrosoftSession: AuthDeps['getMicrosoftSession'];
  runCli: AuthDeps['runCli'];
  log: (line: string) => void;
  fetchFn?: FetchFn;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
  onCredentialRefreshed?: (connectionId: string, credential: LakebaseCredential) => void;
}

interface Runtime {
  key: string;
  connection: ConnectionConfig;
  auth: AuthProvider;
  api: DatabricksApi;
  identity?: Identity;
  username?: string;
  pgHost?: string;
}

export interface SignInResult {
  auth: AuthProvider;
  identity?: Identity;
  username: string;
  /** Set when the identity does not look like what the connection is meant to sign in as. */
  warning?: string;
}

export interface RuntimeInfo {
  authSummary: string;
  expectedPrincipal: string;
  host: string;
  identity?: Identity;
  username?: string;
  pgHost?: string;
  databricksTokenExpiresAt?: number;
  credential?: LakebaseCredential;
}

/** Compares who we actually signed in as with what the connection expects. */
export function identityWarning(auth: AuthProvider, connection: ConnectionConfig, identity: Identity): string | undefined {
  if (auth.expectedPrincipal === 'service-principal') {
    if (!identity.isServicePrincipal) {
      return (
        `Signed in as "${identity.userName}", which looks like a person, but this connection is set up for a service principal. ` +
        'Something fell back to a personal login (for example azure-cli auth or an environment variable).'
      );
    }
    const clientId = connection.authMode === 'databricks-cli' ? undefined : connection.clientId;
    if (clientId && identity.userName.toLowerCase() !== clientId.toLowerCase()) {
      return `Signed in as service principal "${identity.userName}", but this connection's client ID is "${clientId}".`;
    }
  }
  if (auth.expectedPrincipal === 'user' && identity.isServicePrincipal) {
    return `Signed in as service principal "${identity.userName}", but this connection is meant to sign in as you.`;
  }
  return undefined;
}

/** Holds sign-in state, credentials and connection pools for saved connections. */
export class LakebaseService {
  readonly credentials: LakebaseCredentials;
  private readonly runtimes = new Map<string, Runtime>();
  private readonly pools = new Map<string, Pool>();
  /** Secrets typed into the connection form before the connection is saved. */
  private readonly draftSecrets = new Map<string, string>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly now: () => number;
  private readonly fetchFn: FetchFn;

  constructor(private readonly deps: ServiceDeps) {
    this.env = deps.env ?? process.env;
    this.homeDir = deps.homeDir ?? os.homedir();
    this.now = deps.now ?? Date.now;
    this.fetchFn = deps.fetchFn ?? createHttpsFetch(() => this.httpCa());
    this.credentials = new LakebaseCredentials({
      now: this.now,
      onRefreshed: (id, credential) => {
        deps.log(`Lakebase credential for "${this.runtimes.get(id)?.connection.name ?? id}" refreshed; valid until ${new Date(credential.expiresAt).toLocaleTimeString()}.`);
        deps.onCredentialRefreshed?.(id, credential);
      },
      onRefreshFailed: (id, err) =>
        deps.log(`Could not refresh the Lakebase credential for "${this.runtimes.get(id)?.connection.name ?? id}": ${errorText(err)}`),
    });
  }

  /** CA certificates for HTTPS: built-in roots plus the corporate certificate and the OS store, when configured. */
  httpCa(): string[] | undefined {
    return sharedTrust.get(this.deps.settings().tls, this.env, this.homeDir).ca;
  }

  private async runtime(connection: ConnectionConfig): Promise<Runtime> {
    const key = JSON.stringify(connection);
    const existing = this.runtimes.get(connection.id);
    if (existing && existing.key === key) {
      return existing;
    }
    if (existing) {
      await this.forget(connection.id);
    }
    const secret = modeNeedsSecret(connection.authMode)
      ? (this.draftSecrets.get(connection.id) ?? (await this.deps.store.getSecret(connection.id)))
      : undefined;
    const auth = await createAuthProvider(connection, secret, {
      fetchFn: this.fetchFn,
      now: this.now,
      getMicrosoftSession: this.deps.getMicrosoftSession,
      runCli: this.deps.runCli,
      databricksCliPath: this.deps.settings().databricksCliPath,
      env: this.env,
      homeDir: this.homeDir,
      httpCa: () => this.httpCa(),
    });
    // Background API calls never open a sign-in prompt; signIn() does that up front.
    const api = new DatabricksApi(auth.host, () => auth.getDatabricksToken({ interactive: false }), this.fetchFn, this.now);
    const runtime: Runtime = { key, connection, auth, api };
    this.runtimes.set(connection.id, runtime);
    return runtime;
  }

  /** The Databricks REST client for a connection (signs in on first use). */
  async api(connection: ConnectionConfig): Promise<DatabricksApi> {
    return (await this.runtime(connection)).api;
  }

  /** Gets a Databricks token, then asks Databricks who it belongs to. */
  async signIn(connection: ConnectionConfig, interactive = true, force = false): Promise<SignInResult> {
    const rt = await this.runtime(connection);
    await rt.auth.getDatabricksToken({ interactive, force });
    let identityError: unknown;
    if (!rt.identity || force) {
      try {
        rt.identity = await rt.api.me();
      } catch (err) {
        identityError = err;
        this.deps.log(`Could not look up the signed-in identity (SCIM Me): ${errorText(err)}`);
      }
    }
    try {
      rt.username ??= await rt.auth.getPostgresUsername();
    } catch (err) {
      // For personal logins the user name comes from SCIM, so its error is the useful one.
      throw identityError ?? err;
    }
    const warning = rt.identity ? identityWarning(rt.auth, connection, rt.identity) : undefined;
    return { auth: rt.auth, identity: rt.identity, username: rt.username, warning };
  }

  async resolvePgHost(connection: ConnectionConfig): Promise<string> {
    if (connection.pgHost) {
      return connection.pgHost;
    }
    const rt = await this.runtime(connection);
    if (!rt.pgHost) {
      if (connection.lakebaseType === 'provisioned') {
        rt.pgHost = (await rt.api.getInstance(connection.instanceName ?? '')).host;
      } else {
        rt.pgHost = (await rt.api.getEndpoint(connection.endpoint ?? '')).host;
      }
      if (!rt.pgHost) {
        throw new Error('Databricks did not return a Postgres host for this endpoint. It may still be starting; or set the Postgres host in "Lakebase: Edit Connection".');
      }
    }
    return rt.pgHost;
  }

  private source(rt: Runtime): CredentialSource {
    const connection = rt.connection;
    return {
      connectionId: connection.id,
      generate: () =>
        connection.lakebaseType === 'provisioned'
          ? rt.api.generateProvisionedCredential(connection.instanceName ?? '')
          : rt.api.generateAutoscalingCredential(connection.endpoint ?? ''),
    };
  }

  async getCredential(connection: ConnectionConfig, force = false): Promise<LakebaseCredential> {
    return this.credentials.get(this.source(await this.runtime(connection)), force);
  }

  async keepFresh(connection: ConnectionConfig): Promise<void> {
    this.credentials.keepFresh(this.source(await this.runtime(connection)));
  }

  async pgTarget(connection: ConnectionConfig, database: string): Promise<PgTarget> {
    const rt = await this.runtime(connection);
    rt.username ??= await rt.auth.getPostgresUsername();
    const host = await this.resolvePgHost(connection);
    const { ssl } = buildSsl(this.deps.settings().tls, this.env, this.homeDir);
    return {
      host,
      hostAddress: connection.hostAddress,
      port: connection.port,
      user: rt.username,
      database,
      ssl,
      password: async () => (await this.getCredential(connection)).token,
    };
  }

  /** A small pool for metadata and AI queries, separate from the editor's own session. */
  async pool(connection: ConnectionConfig, database: string): Promise<Pool> {
    await this.runtime(connection);
    const key = `${connection.id}/${database}`;
    let pool = this.pools.get(key);
    if (!pool) {
      pool = createPool(await this.pgTarget(connection, database), (err) =>
        this.deps.log(`Idle Postgres connection for "${connection.name}" closed: ${errorText(err)}`),
      );
      this.pools.set(key, pool);
    }
    return pool;
  }

  info(connectionId: string): RuntimeInfo | undefined {
    const rt = this.runtimes.get(connectionId);
    if (!rt) {
      return undefined;
    }
    return {
      authSummary: rt.auth.summary,
      expectedPrincipal: rt.auth.expectedPrincipal,
      host: rt.auth.host,
      identity: rt.identity,
      username: rt.username,
      pgHost: rt.connection.pgHost ?? rt.pgHost,
      databricksTokenExpiresAt: rt.auth.tokenExpiresAt,
      credential: this.credentials.peek(connectionId),
    };
  }

  /** Close all pools, so new connections pick up changed TLS settings. */
  async closePools(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
  }

  /** Lets the connection form sign in with a connection that is not saved yet. */
  setDraftSecret(draftId: string, secret: string | undefined): void {
    this.runtimes.delete(draftId);
    this.credentials.forget(draftId);
    if (secret === undefined) {
      this.draftSecrets.delete(draftId);
    } else {
      this.draftSecrets.set(draftId, secret);
    }
  }

  async discardDraft(draftId: string): Promise<void> {
    this.draftSecrets.delete(draftId);
    await this.forget(draftId);
  }

  /** Drop sign-in state, credentials and pools for a connection. */
  async forget(connectionId: string): Promise<void> {
    this.runtimes.delete(connectionId);
    this.credentials.forget(connectionId);
    const closing: Promise<void>[] = [];
    for (const [key, pool] of this.pools) {
      if (key.startsWith(`${connectionId}/`)) {
        this.pools.delete(key);
        closing.push(pool.end().catch(() => undefined));
      }
    }
    await Promise.all(closing);
  }

  async dispose(): Promise<void> {
    this.credentials.dispose();
    await Promise.all([...this.pools.values()].map((p) => p.end().catch(() => undefined)));
    this.pools.clear();
    this.runtimes.clear();
  }
}
