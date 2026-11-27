import type { StateStore } from './connections';

/** The connection and database a SQL file runs against. */
export interface Binding {
  connectionId: string;
  database: string;
}

const KEY = 'lakebaseConnect.fileConnections';

/** Remembers each SQL file's connection and database, per workspace. Keys are document URIs. */
export class FileBindings {
  private readonly listeners = new Set<() => void>();

  constructor(private readonly state: StateStore) {}

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private all(): Record<string, Binding> {
    return { ...this.state.get<Record<string, Binding>>(KEY, {}) };
  }

  get(uri: string): Binding | undefined {
    return this.all()[uri];
  }

  async set(uri: string, binding: Binding | undefined): Promise<void> {
    const all = this.all();
    if (binding) {
      all[uri] = { connectionId: binding.connectionId, database: binding.database };
    } else {
      delete all[uri];
    }
    await this.write(all);
  }

  /** A file was renamed or moved: keep its connection. */
  async move(from: string, to: string): Promise<void> {
    const all = this.all();
    if (!all[from]) return;
    all[to] = all[from];
    delete all[from];
    await this.write(all);
  }

  /** Forget files that used a deleted connection. */
  async removeConnection(connectionId: string): Promise<void> {
    const all = this.all();
    for (const [uri, b] of Object.entries(all)) {
      if (b.connectionId === connectionId) delete all[uri];
    }
    await this.write(all);
  }

  /** Untitled documents reuse names (Untitled-1, …), so their entries are dropped once the document is gone. */
  async pruneUntitled(isOpen: (uri: string) => boolean): Promise<void> {
    const all = this.all();
    let changed = false;
    for (const uri of Object.keys(all)) {
      if (uri.startsWith('untitled:') && !isOpen(uri)) {
        delete all[uri];
        changed = true;
      }
    }
    if (changed) await this.write(all);
  }

  private async write(all: Record<string, Binding>): Promise<void> {
    await this.state.update(KEY, all);
    for (const listener of this.listeners) listener();
  }
}
