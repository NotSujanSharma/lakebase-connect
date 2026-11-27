import { registerSecret } from './redact';
import { ExpiringToken, refreshTime } from './tokenCache';

export const REFRESH_MARGIN_MS = 10 * 60_000;
const RETRY_DELAY_MS = 60_000;
const MIN_TIMER_MS = 5_000;

export interface LakebaseCredential {
  token: string;
  expiresAt: number;
  issuedAt: number;
  refreshAt: number;
}

export interface CredentialSource {
  connectionId: string;
  /** Signs in (if needed) and asks Databricks for a new database credential. */
  generate: () => Promise<ExpiringToken>;
}

export interface Disposable {
  dispose(): void;
}

export interface CredentialManagerOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Disposable;
  marginMs?: number;
  onRefreshed?: (connectionId: string, credential: LakebaseCredential) => void;
  onRefreshFailed?: (connectionId: string, err: unknown) => void;
}

const defaultTimer = (fn: () => void, ms: number): Disposable => {
  const handle = setTimeout(fn, ms);
  return { dispose: () => clearTimeout(handle) };
};

/**
 * Lakebase database credentials, cached in memory only. A credential is replaced about
 * ten minutes before it expires: lazily on the next use, and proactively by a timer
 * for connections that are kept open.
 */
export class LakebaseCredentials {
  private readonly entries = new Map<string, LakebaseCredential>();
  private readonly pending = new Map<string, Promise<LakebaseCredential>>();
  private readonly timers = new Map<string, Disposable>();
  private readonly kept = new Map<string, CredentialSource>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => Disposable;
  private readonly marginMs: number;

  constructor(private readonly options: CredentialManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? defaultTimer;
    this.marginMs = options.marginMs ?? REFRESH_MARGIN_MS;
  }

  peek(connectionId: string): LakebaseCredential | undefined {
    return this.entries.get(connectionId);
  }

  async get(source: CredentialSource, force = false): Promise<LakebaseCredential> {
    const current = this.entries.get(source.connectionId);
    if (!force && current && this.now() < current.refreshAt) {
      return current;
    }
    return this.fetch(source);
  }

  /** Forget the cached credential, for example after Postgres rejected it. */
  invalidate(connectionId: string): void {
    this.entries.delete(connectionId);
  }

  /** Keep this connection's credential refreshed in the background until stopKeepingFresh. */
  keepFresh(source: CredentialSource): void {
    this.kept.set(source.connectionId, source);
    const current = this.entries.get(source.connectionId);
    if (current) {
      this.schedule(source.connectionId, current.refreshAt - this.now());
    }
  }

  stopKeepingFresh(connectionId: string): void {
    this.kept.delete(connectionId);
    this.timers.get(connectionId)?.dispose();
    this.timers.delete(connectionId);
  }

  /** Drop everything for a connection (on disconnect, edit or delete). */
  forget(connectionId: string): void {
    this.stopKeepingFresh(connectionId);
    this.entries.delete(connectionId);
  }

  dispose(): void {
    for (const timer of this.timers.values()) {
      timer.dispose();
    }
    this.timers.clear();
    this.kept.clear();
    this.entries.clear();
  }

  private fetch(source: CredentialSource): Promise<LakebaseCredential> {
    const id = source.connectionId;
    let promise = this.pending.get(id);
    if (!promise) {
      const issuedAt = this.now();
      promise = source
        .generate()
        .then((token) => {
          registerSecret(token.token);
          const credential: LakebaseCredential = {
            token: token.token,
            expiresAt: token.expiresAt,
            issuedAt,
            refreshAt: refreshTime(issuedAt, token.expiresAt, this.marginMs),
          };
          this.entries.set(id, credential);
          if (this.kept.has(id)) {
            this.schedule(id, credential.refreshAt - this.now());
          }
          return credential;
        })
        .finally(() => this.pending.delete(id));
      this.pending.set(id, promise);
    }
    return promise;
  }

  private schedule(connectionId: string, delayMs: number): void {
    this.timers.get(connectionId)?.dispose();
    const timer = this.setTimer(() => {
      this.timers.delete(connectionId);
      const source = this.kept.get(connectionId);
      if (!source) {
        return;
      }
      this.fetch(source).then(
        (credential) => this.options.onRefreshed?.(connectionId, credential),
        (err) => {
          this.options.onRefreshFailed?.(connectionId, err);
          const current = this.entries.get(connectionId);
          // Keep retrying while the old credential is still valid.
          if (this.kept.has(connectionId) && current && current.expiresAt > this.now()) {
            this.schedule(connectionId, RETRY_DELAY_MS);
          }
        },
      );
    }, Math.max(MIN_TIMER_MS, delayMs));
    this.timers.set(connectionId, timer);
  }
}
