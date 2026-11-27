import type { Binding } from './bindings';
import type { ActiveSession } from './session';

/**
 * Open Postgres sessions, one per connection and database, so different SQL files can run
 * against different connections at the same time. Remembers which one was used last: files
 * without their own connection use it.
 */
export class Sessions {
  private readonly map = new Map<string, ActiveSession>();
  private lastKey?: string;
  private readonly listeners = new Set<() => void>();

  static key(connectionId: string, database: string): string {
    return `${connectionId}\u0000${database}`;
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  get(connectionId: string, database: string): ActiveSession | undefined {
    return this.map.get(Sessions.key(connectionId, database));
  }

  all(): ActiveSession[] {
    return [...this.map.values()];
  }

  forConnection(connectionId: string): ActiveSession[] {
    return this.all().filter((s) => s.connection.id === connectionId);
  }

  isConnected(connectionId: string): boolean {
    return this.forConnection(connectionId).length > 0;
  }

  /** Databases with an open session for a connection, most recently opened last. */
  databases(connectionId: string): string[] {
    return this.forConnection(connectionId).map((s) => s.database);
  }

  /** The session used most recently, if it is still open. */
  get last(): ActiveSession | undefined {
    return (this.lastKey && this.map.get(this.lastKey)) || this.all().pop();
  }

  lastTarget(): Binding | undefined {
    const last = this.last;
    return last ? { connectionId: last.connection.id, database: last.database } : undefined;
  }

  add(session: ActiveSession): void {
    const key = Sessions.key(session.connection.id, session.database);
    this.map.set(key, session);
    this.lastKey = key;
    this.changed();
  }

  touch(session: ActiveSession): void {
    const key = Sessions.key(session.connection.id, session.database);
    if (this.map.get(key) === session && this.lastKey !== key) {
      this.lastKey = key;
      this.changed();
    }
  }

  /** Closes every session of a connection and returns them. */
  async closeConnection(connectionId: string): Promise<ActiveSession[]> {
    const closing = this.forConnection(connectionId);
    for (const s of closing) {
      this.map.delete(Sessions.key(s.connection.id, s.database));
    }
    await Promise.all(closing.map((s) => s.close()));
    if (closing.length) this.changed();
    return closing;
  }

  async closeAll(): Promise<void> {
    const all = this.all();
    this.map.clear();
    await Promise.all(all.map((s) => s.close()));
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
