import { ColumnInfo, listColumns, listTables, Queryable, searchPath, TableInfo } from './catalog';
import { CatalogView } from './sqlAssist';

/** More than the sidebar shows: autocomplete should know about every table it can. */
export const COMPLETION_TABLE_LIMIT = 5000;

interface Entry {
  loadedAt: number;
  tables?: Promise<TableInfo[]>;
  searchPath?: Promise<string[]>;
  columns: Map<string, Promise<ColumnInfo[]>>;
}

/**
 * Schema details for autocomplete and hover, per connection and database. Loaded on first use,
 * kept for a few minutes, and dropped when the schema may have changed (refresh, DDL, disconnect).
 */
export class SchemaCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly db: (connectionId: string, database: string) => Promise<Queryable>,
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  private entry(connectionId: string, database: string): Entry {
    const key = `${connectionId}\u0000${database}`;
    let entry = this.entries.get(key);
    if (!entry || this.now() - entry.loadedAt > this.ttlMs) {
      entry = { loadedAt: this.now(), columns: new Map() };
      this.entries.set(key, entry);
    }
    return entry;
  }

  /** A failed load is forgotten, so the next request tries again. */
  private remember<T>(load: () => Promise<T>, store: (p: Promise<T> | undefined) => void): Promise<T> {
    const promise = load();
    store(promise);
    promise.catch(() => store(undefined));
    return promise;
  }

  view(connectionId: string, database: string): CatalogView {
    return {
      tables: () => {
        const e = this.entry(connectionId, database);
        return e.tables ?? this.remember(async () => listTables(await this.db(connectionId, database), undefined, COMPLETION_TABLE_LIMIT), (p) => (e.tables = p));
      },
      searchPath: () => {
        const e = this.entry(connectionId, database);
        return e.searchPath ?? this.remember(async () => searchPath(await this.db(connectionId, database)), (p) => (e.searchPath = p));
      },
      columns: (schema, table) => {
        const e = this.entry(connectionId, database);
        const key = `${schema}.${table}`;
        return (
          e.columns.get(key) ??
          this.remember(
            async () => listColumns(await this.db(connectionId, database), schema, table),
            (p) => (p ? e.columns.set(key, p) : e.columns.delete(key)),
          )
        );
      },
    };
  }

  invalidate(connectionId?: string, database?: string): void {
    for (const key of [...this.entries.keys()]) {
      const [c, d] = key.split('\u0000');
      if ((!connectionId || c === connectionId) && (!database || d === database)) {
        this.entries.delete(key);
      }
    }
  }
}
