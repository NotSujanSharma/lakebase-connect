import * as vscode from 'vscode';
import { isConnectionAllowed } from '../ai/guard';
import { ColumnInfo, listColumns, listDatabases, listSchemas, listTables, MAX_TABLES } from '../catalog';
import { AUTH_MODE_LABELS, AUTH_MODE_SHORT, ConnectionConfig, ConnectionStore } from '../connections';
import { explainError } from '../errors';
import { LakebaseService } from '../service';
import { ActiveSession } from '../session';
import { Sessions } from '../sessions';

export type TreeNode =
  | { kind: 'connection'; connectionId: string }
  | { kind: 'connect'; connectionId: string }
  | { kind: 'database'; connectionId: string; database: string }
  | { kind: 'schema'; connectionId: string; database: string; schema: string }
  | { kind: 'table'; connectionId: string; database: string; schema: string; table: string; tableType: string; estimatedRows: string }
  | { kind: 'column'; connectionId: string; database: string; schema: string; table: string; column: ColumnInfo }
  | { kind: 'message'; parentId: string; text: string; detail?: string; error?: boolean };

export interface TreeDeps {
  store: ConnectionStore;
  service: LakebaseService;
  sessions: Sessions;
  allowedConnections: () => string[];
}

function nodeId(node: TreeNode): string {
  switch (node.kind) {
    case 'connection':
    case 'connect':
      return JSON.stringify([node.kind, node.connectionId]);
    case 'database':
      return JSON.stringify([node.kind, node.connectionId, node.database]);
    case 'schema':
      return JSON.stringify([node.kind, node.connectionId, node.database, node.schema]);
    case 'table':
      return JSON.stringify([node.kind, node.connectionId, node.database, node.schema, node.table]);
    case 'column':
      return JSON.stringify([node.kind, node.connectionId, node.database, node.schema, node.table, node.column.name]);
    case 'message':
      return JSON.stringify([node.kind, node.parentId, node.text]);
  }
}

function opensOnConnect(node: TreeNode): boolean {
  return node.kind === 'connection' || node.kind === 'database';
}

/** The node a nodeId() was made from, as far as the id tells (enough to find it again). */
function nodeFromId(id: string): TreeNode | undefined {
  const [kind, connectionId, database, schema, table] = JSON.parse(id) as string[];
  switch (kind) {
    case 'connection':
      return { kind, connectionId };
    case 'database':
      return { kind, connectionId, database };
    case 'schema':
      return { kind, connectionId, database, schema };
    case 'table':
      return { kind, connectionId, database, schema, table, tableType: '', estimatedRows: '' };
    default:
      return undefined;
  }
}

const TABLE_ICONS: Record<string, string> = {
  table: 'table',
  'partitioned table': 'table',
  view: 'eye',
  'materialized view': 'eye',
  'foreign table': 'link-external',
};

/** The Connections view: saved connections, and for the connected one, its databases, schemas, tables and columns. */
export class ConnectionsTree implements vscode.TreeDataProvider<TreeNode> {
  private readonly changed = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private view?: vscode.TreeView<TreeNode>;
  /** Connection and database ids the view has shown, and those of them that are expanded. */
  private readonly known = new Set<string>();
  private readonly expanded = new Set<string>();
  /** Connections and databases with a session that have already been opened in the view. */
  private readonly opened = new Set<string>();

  constructor(private readonly deps: TreeDeps) {}

  /** Lets the tree open connections and databases in the view when they connect. */
  attach(view: vscode.TreeView<TreeNode>): vscode.Disposable {
    this.view = view;
    return vscode.Disposable.from(
      view.onDidExpandElement((e) => opensOnConnect(e.element) && this.expanded.add(nodeId(e.element))),
      view.onDidCollapseElement((e) => this.expanded.delete(nodeId(e.element))),
      view.onDidChangeVisibility((e) => {
        if (e.visible) {
          void this.openConnected();
        }
      }),
    );
  }

  refresh(): void {
    this.changed.fire(undefined);
    void this.openConnected();
  }

  /**
   * Expands each connection and database that got a session since the last call. Item ids never
   * change (VS Code forgets what was expanded under an item whose id changes), so this uses reveal.
   */
  private async openConnected(): Promise<void> {
    const nodes = new Map<string, TreeNode>();
    for (const session of this.deps.sessions.all()) {
      const connectionId = session.connection.id;
      for (const node of [{ kind: 'connection', connectionId }, { kind: 'database', connectionId, database: session.database }] as TreeNode[]) {
        nodes.set(nodeId(node), node);
      }
    }
    for (const id of this.opened) {
      if (!nodes.has(id)) {
        // Disconnected: open it again the next time it connects.
        this.opened.delete(id);
      }
    }
    const view = this.view;
    if (!view?.visible) {
      // reveal would show the view; this runs again when the user opens it.
      return;
    }
    for (const [id, node] of nodes) {
      if (this.opened.has(id)) {
        continue;
      }
      this.opened.add(id);
      if (!this.expanded.has(id)) {
        await view.reveal(node, { expand: true, select: false, focus: false }).then(undefined, () => undefined);
      }
    }
  }

  dispose(): void {
    this.changed.dispose();
  }

  private isActive(connectionId: string): boolean {
    return this.deps.sessions.isConnected(connectionId);
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    const item = this.buildItem(node);
    // A stable id, so VS Code keeps what is expanded under this item when the tree refreshes.
    item.id = nodeId(node);
    if (opensOnConnect(node) && !this.known.has(item.id)) {
      // The first time VS Code sees an id it uses the item's own state; after that, its own.
      this.known.add(item.id);
      if (item.collapsibleState === vscode.TreeItemCollapsibleState.Expanded) {
        this.expanded.add(item.id);
      }
    }
    return item;
  }

  private buildItem(node: TreeNode): vscode.TreeItem {
    const C = vscode.TreeItemCollapsibleState;
    switch (node.kind) {
      case 'connection': {
        const connection = this.deps.store.get(node.connectionId);
        const open = this.deps.sessions.forConnection(node.connectionId);
        const isActive = open.length > 0;
        const item = new vscode.TreeItem(connection?.name ?? '(deleted)', isActive ? C.Expanded : C.Collapsed);
        item.contextValue = isActive ? 'connection.active' : 'connection';
        item.iconPath = new vscode.ThemeIcon('database', isActive ? new vscode.ThemeColor('charts.green') : undefined);
        item.description = isActive
          ? `connected · ${open.length === 1 ? open[0].database : `${open.length} databases`}`
          : connection
            ? AUTH_MODE_SHORT[connection.authMode]
            : undefined;
        if (connection) {
          item.tooltip = this.connectionTooltip(connection, open[0]);
        }
        return item;
      }
      case 'connect': {
        const item = new vscode.TreeItem('Connect to browse databases', C.None);
        item.iconPath = new vscode.ThemeIcon('plug');
        item.contextValue = 'connectHint';
        item.command = { command: 'lakebaseConnect.connect', title: 'Connect', arguments: [{ kind: 'connection', connectionId: node.connectionId }] };
        return item;
      }
      case 'database': {
        const open = !!this.deps.sessions.get(node.connectionId, node.database);
        const item = new vscode.TreeItem(node.database, open ? C.Expanded : C.Collapsed);
        item.contextValue = open ? 'database.open' : 'database';
        item.iconPath = new vscode.ThemeIcon('database');
        item.description = open ? 'open' : undefined;
        item.tooltip = `${node.database}${open ? ' (connected)' : ''}. "Use This Database" makes the active SQL file run here.`;
        return item;
      }
      case 'schema': {
        const item = new vscode.TreeItem(node.schema, C.Collapsed);
        item.contextValue = 'schema';
        item.iconPath = new vscode.ThemeIcon('symbol-namespace');
        return item;
      }
      case 'table': {
        const item = new vscode.TreeItem(node.table, C.Collapsed);
        item.contextValue = node.tableType.includes('view') ? 'view' : 'table';
        item.iconPath = new vscode.ThemeIcon(TABLE_ICONS[node.tableType] ?? 'table');
        const rows = Number(node.estimatedRows);
        item.description = node.tableType === 'table' ? undefined : node.tableType;
        item.tooltip = `${node.schema}.${node.table} (${node.tableType})${rows >= 0 ? `\nAbout ${rows.toLocaleString()} rows (Postgres estimate)` : ''}`;
        return item;
      }
      case 'column': {
        const c = node.column;
        const item = new vscode.TreeItem(c.name, C.None);
        item.contextValue = 'column';
        item.iconPath = new vscode.ThemeIcon(c.primary_key ? 'key' : 'symbol-field');
        item.description = [c.type, c.primary_key ? 'primary key' : '', !c.nullable && !c.primary_key ? 'not null' : ''].filter(Boolean).join(' · ');
        item.tooltip = [
          `${c.name} ${c.type}`,
          c.primary_key ? 'Primary key' : c.nullable ? 'Nullable' : 'Not null',
          c.default ? `Default: ${c.default}` : '',
          c.comment ? `Comment: ${c.comment}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        return item;
      }
      case 'message': {
        const item = new vscode.TreeItem(node.text, C.None);
        item.contextValue = 'message';
        item.iconPath = new vscode.ThemeIcon(node.error ? 'error' : 'info', node.error ? new vscode.ThemeColor('errorForeground') : undefined);
        item.tooltip = node.detail;
        return item;
      }
    }
  }

  private connectionTooltip(connection: ConnectionConfig, active: ActiveSession | undefined): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    const target = connection.lakebaseType === 'provisioned' ? `Instance: \`${connection.instanceName ?? '?'}\`` : `Endpoint: \`${connection.endpoint ?? '?'}\``;
    md.appendMarkdown(`**${connection.name}**\n\n`);
    md.appendMarkdown(`Sign-in: ${AUTH_MODE_LABELS[connection.authMode]}\n\n`);
    if (connection.host) {
      md.appendMarkdown(`Workspace: \`${connection.host}\`\n\n`);
    }
    md.appendMarkdown(`${target}\n\n`);
    if (active) {
      md.appendMarkdown(`Signed in as: \`${active.identity?.userName ?? active.username}\`\n\nPostgres user: \`${active.username}\`\n\n`);
    }
    md.appendMarkdown(`AI access: ${isConnectionAllowed(connection.name, this.deps.allowedConnections()) ? 'allowed' : 'not allowed'}`);
    return md;
  }

  /** Needed by TreeView.reveal. */
  getParent(node: TreeNode): TreeNode | undefined {
    switch (node.kind) {
      case 'connection':
        return undefined;
      case 'connect':
      case 'database':
        return { kind: 'connection', connectionId: node.connectionId };
      case 'schema':
        return { kind: 'database', connectionId: node.connectionId, database: node.database };
      case 'table':
        return { kind: 'schema', connectionId: node.connectionId, database: node.database, schema: node.schema };
      case 'column':
        return { kind: 'table', connectionId: node.connectionId, database: node.database, schema: node.schema, table: node.table, tableType: '', estimatedRows: '' };
      case 'message':
        return nodeFromId(node.parentId);
    }
  }

  async getChildren(node?: TreeNode): Promise<TreeNode[]> {
    if (!node) {
      return this.deps.store
        .list()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((c) => ({ kind: 'connection', connectionId: c.id }));
    }
    if (node.kind === 'column' || node.kind === 'message' || node.kind === 'connect') {
      return [];
    }
    if (!this.isActive(node.connectionId)) {
      return node.kind === 'connection' ? [{ kind: 'connect', connectionId: node.connectionId }] : [];
    }
    const connection = this.deps.store.get(node.connectionId);
    if (!connection) {
      return [];
    }
    try {
      switch (node.kind) {
        case 'connection': {
          const pool = await this.deps.service.pool(connection, this.deps.sessions.databases(connection.id)[0] ?? connection.database);
          return (await listDatabases(pool)).map((database) => ({ kind: 'database', connectionId: node.connectionId, database }));
        }
        case 'database': {
          const pool = await this.deps.service.pool(connection, node.database);
          const schemas = await listSchemas(pool);
          return schemas.length
            ? schemas.map((schema) => ({ kind: 'schema', connectionId: node.connectionId, database: node.database, schema }))
            : [{ kind: 'message', parentId: nodeId(node), text: 'No schemas you can see' }];
        }
        case 'schema': {
          const pool = await this.deps.service.pool(connection, node.database);
          const tables = await listTables(pool, node.schema);
          const children: TreeNode[] = tables.map((t) => ({
            kind: 'table',
            connectionId: node.connectionId,
            database: node.database,
            schema: node.schema,
            table: t.name,
            tableType: t.type,
            estimatedRows: t.estimated_rows,
          }));
          if (tables.length === 0) {
            children.push({ kind: 'message', parentId: nodeId(node), text: 'No tables or views' });
          } else if (tables.length >= MAX_TABLES) {
            children.push({ kind: 'message', parentId: nodeId(node), text: `Showing the first ${MAX_TABLES}` });
          }
          return children;
        }
        case 'table': {
          const pool = await this.deps.service.pool(connection, node.database);
          return (await listColumns(pool, node.schema, node.table)).map((column) => ({ ...node, kind: 'column', column }));
        }
      }
    } catch (err) {
      const friendly = explainError(err, connection.authMode);
      return [{ kind: 'message', parentId: nodeId(node), text: friendly.message, detail: [friendly.hint, friendly.detail].filter(Boolean).join('\n\n'), error: true }];
    }
  }
}
