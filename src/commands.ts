import * as os from 'node:os';
import * as vscode from 'vscode';
import { isConnectionAllowed } from './ai/guard';
import { AiRegistration } from './ai/register';
import { AiContext } from './ai/tools';
import { Binding, FileBindings } from './bindings';
import { qualifiedName, quoteIdent } from './catalog';
import { setUpCorporateCertificate } from './certificateSetup';
import { AUTH_MODE_LABELS, ConnectionConfig, ConnectionStore } from './connections';
import { executeOne } from './db';
import { runCertificateChecks, runDiagnostics } from './diagnostics';
import { explainError, formatFriendly } from './errors';
import { HistoryEntry, HistoryStatus, QueryHistory } from './history';
import { Log } from './log';
import { pgpassPath, writePgpassEntry } from './pgpass';
import { pickConnection } from './pickers';
import { formatPgError, formatStatementResult, isPgError, StatementResult, toCsv, toStatementView } from './results';
import { SchemaCache } from './schemaCache';
import { LakebaseService } from './service';
import { ActiveSession } from './session';
import { Sessions } from './sessions';
import { readSettings, setAllowedConnections } from './settings';
import { CatalogView } from './sqlAssist';
import { statementAt } from './sqlText';
import { StatusBar } from './statusBar';
import { buildSsl } from './tls';
import { FormDeps, openConnectionForm } from './views/connectionForm';
import { ConnectionsTree, TreeNode } from './views/connectionsTree';
import { ResultsState, ResultsView } from './views/resultsView';
import { SqlCodeLens, TargetLabel } from './views/sqlEditor';

const RULE = '─'.repeat(72);
const NEW_FILE_TEXT =
  '-- Ctrl+Enter (Cmd+Enter on macOS) runs the statement under the cursor; Ctrl+Shift+Enter runs the whole file.\n\nSELECT current_user, current_database(), version();\n';

function progress<T>(title: string, task: (p: vscode.Progress<{ message?: string }>) => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
}

function isSql(document: vscode.TextDocument | undefined): document is vscode.TextDocument {
  return document?.languageId === 'sql';
}

function firstLine(sql: string): string {
  return sql.replace(/^\s*(--[^\n]*\n\s*)+/, '').replace(/\s+/g, ' ').trim();
}

export interface ControllerDeps {
  context: vscode.ExtensionContext;
  store: ConnectionStore;
  service: LakebaseService;
  log: Log;
  statusBar: StatusBar;
  sessions: Sessions;
  bindings: FileBindings;
  history: QueryHistory;
  schemaCache: SchemaCache;
}

export interface ControllerViews {
  tree: ConnectionsTree;
  results: ResultsView;
  codeLens: SqlCodeLens;
  diagnostics: vscode.DiagnosticCollection;
}

/** Implements every Lakebase command, and keeps the status bar, sidebar and CodeLens in step. */
export class Controller implements vscode.Disposable {
  /** Every statement result of the last run, in order (also what the grid shows). */
  private lastResults: StatementResult[] = [];
  /** The session whose query the results grid shows, for its Cancel button. */
  private gridSession?: ActiveSession;
  private readonly pgpassConnections = new Set<string>();
  private readonly notAllowedNotified = new Set<string>();
  private ai?: AiRegistration;
  private views?: ControllerViews;
  private readonly flashDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
  });

  private readonly context: vscode.ExtensionContext;
  private readonly store: ConnectionStore;
  private readonly service: LakebaseService;
  private readonly log: Log;
  private readonly sessions: Sessions;
  private readonly bindings: FileBindings;
  private readonly history: QueryHistory;

  constructor(private readonly deps: ControllerDeps) {
    this.context = deps.context;
    this.store = deps.store;
    this.service = deps.service;
    this.log = deps.log;
    this.sessions = deps.sessions;
    this.bindings = deps.bindings;
    this.history = deps.history;
  }

  setAiRegistration(ai: AiRegistration): void {
    this.ai = ai;
  }

  attachViews(views: ControllerViews): void {
    this.views = views;
  }

  register(): void {
    const commands: Record<string, (...args: unknown[]) => unknown> = {
      'lakebaseConnect.addConnection': () => this.addConnection(),
      'lakebaseConnect.editConnection': (target) => this.editConnection(target),
      'lakebaseConnect.deleteConnection': (target) => this.deleteConnection(target),
      'lakebaseConnect.connect': (target) => this.connect(this.resolveConnection(target)),
      'lakebaseConnect.disconnect': (target) => this.disconnect(target),
      'lakebaseConnect.chooseConnection': () => this.chooseConnection(),
      'lakebaseConnect.selectDatabase': () => this.selectDatabase(),
      'lakebaseConnect.newSqlFile': (target) => this.newSqlFile(target),
      'lakebaseConnect.runQuery': () => this.runFromEditor(false),
      'lakebaseConnect.runAll': () => this.runFromEditor(true),
      'lakebaseConnect.runStatement': (uri, start, end) => this.runStatement(uri, start, end),
      'lakebaseConnect.cancelQuery': () => this.cancelQuery(),
      'lakebaseConnect.showDiagnostics': (target) => this.showDiagnostics(target),
      'lakebaseConnect.setUpCertificate': () => this.setUpCertificate(),
      'lakebaseConnect.copyFreshToken': (target) => this.copyFreshToken(target),
      'lakebaseConnect.writePgpass': (target) => this.writePgpass(target),
      'lakebaseConnect.copyResultCsv': () => this.copyResultCsv(),
      'lakebaseConnect.manageAiAccess': () => this.manageAiAccess(),
      'lakebaseConnect.showMcpStatus': () => this.showMcpStatus(),
      'lakebaseConnect.statusMenu': () => this.statusMenu(),
      'lakebaseConnect.refreshConnections': () => this.refresh(),
      'lakebaseConnect.useDatabase': (node) => this.useDatabase(node as TreeNode),
      'lakebaseConnect.previewTable': (node) => this.previewTable(node as TreeNode),
      'lakebaseConnect.newQueryForTable': (node) => this.newQueryForTable(node as TreeNode),
      'lakebaseConnect.copyName': (node) => this.copyName(node as TreeNode),
      'lakebaseConnect.openHistoryEntry': (entry) => this.openHistoryEntry(entry),
      'lakebaseConnect.rerunHistoryEntry': (entry) => this.rerunHistoryEntry(entry),
      'lakebaseConnect.copyHistoryEntry': (entry) => this.copyHistoryEntry(entry),
      'lakebaseConnect.deleteHistoryEntry': (entry) => this.deleteHistoryEntry(entry),
      'lakebaseConnect.clearHistory': () => this.clearHistory(),
      'lakebaseConnect.searchHistory': () => this.searchHistory(),
    };
    for (const [id, handler] of Object.entries(commands)) {
      this.context.subscriptions.push(
        vscode.commands.registerCommand(id, async (...args: unknown[]) => {
          try {
            await handler(...args);
          } catch (err) {
            this.showError('Lakebase', err);
          }
        }),
      );
    }
    const lenses = () => this.views?.codeLens.refresh();
    this.context.subscriptions.push(
      this.flashDecoration,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('lakebaseConnect.tls')) {
          // Pooled connections were opened with the old certificates.
          void this.service.closePools();
          this.log.info('Certificate settings changed; new connections will use them.');
        }
        if (e.affectsConfiguration('lakebaseConnect.mcp.allowedConnections')) {
          this.views?.tree.refresh();
        }
        if (e.affectsConfiguration('lakebaseConnect.codeLens')) {
          lenses();
        }
      }),
      this.store.onDidChange(() => {
        this.views?.tree.refresh();
        lenses();
        this.updateStatus();
      }),
      this.bindings.onDidChange(() => {
        lenses();
        this.updateStatus();
      }),
      this.sessions.onDidChange(() => {
        lenses();
        this.updateStatus();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateStatus()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (this.views?.diagnostics.has(e.document.uri)) {
          this.views.diagnostics.delete(e.document.uri);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (document.uri.scheme === 'untitled' && this.bindings.get(document.uri.toString())) {
          void this.bindings.set(document.uri.toString(), undefined);
        }
      }),
      vscode.workspace.onDidRenameFiles(async (e) => {
        for (const file of e.files) {
          await this.bindings.move(file.oldUri.toString(), file.newUri.toString());
        }
      }),
    );
    void this.bindings.pruneUntitled((uri) => vscode.workspace.textDocuments.some((d) => d.uri.toString() === uri));
    this.updateStatus();
  }

  // ---- shared helpers -------------------------------------------------------------

  private formDeps(): FormDeps {
    return {
      extensionUri: this.context.extensionUri,
      store: this.store,
      service: this.service,
      env: process.env,
      log: (line) => this.log.info(line),
      mcpEnabled: () => readSettings().mcpEnabled,
      isAiAllowed: (name) => isConnectionAllowed(name, readSettings().ai.allowedConnections),
      setAiAllowed: (name, allowed, previousName) => this.setAiAllowed(name, allowed, previousName),
      onSaved: (connection, options) => this.afterSave(connection, options),
    };
  }

  /** A command's target: a connection id, a sidebar item, or a connection object. */
  private resolveConnection(target: unknown): ConnectionConfig | undefined {
    if (typeof target === 'string') {
      return this.store.get(target);
    }
    if (target && typeof target === 'object') {
      if ('connectionId' in target) {
        return this.store.get(String((target as { connectionId: unknown }).connectionId));
      }
      if ('id' in target && 'authMode' in target) {
        return this.store.get((target as ConnectionConfig).id) ?? (target as ConnectionConfig);
      }
    }
    return undefined;
  }

  async setAiAllowed(name: string, allowed: boolean, previousName?: string): Promise<void> {
    const drop = new Set([name.toLowerCase(), (previousName ?? name).toLowerCase()]);
    const list = readSettings().ai.allowedConnections.filter((n) => !drop.has(n.trim().toLowerCase()));
    if (allowed) {
      list.push(name);
    }
    await setAllowedConnections(list);
  }

  private showError(prefix: string, err: unknown, connection?: ConnectionConfig): void {
    const friendly = explainError(err, connection?.authMode);
    if (friendly.kind === 'cancelled') {
      this.log.info(`${prefix}: sign-in was cancelled.`);
      return;
    }
    this.log.info(`${prefix}: ${friendly.message}`);
    if (friendly.hint) {
      this.log.line(`    What to try: ${friendly.hint}`);
    }
    this.log.line(`    Details: ${friendly.detail}`);
    const actions = connection ? ['Show Diagnostics', 'Edit Connection', 'Show Log'] : ['Show Log'];
    if (friendly.kind === 'tls') {
      actions.unshift('Set Up Corporate Certificate');
    }
    void vscode.window.showErrorMessage(`${prefix}: ${formatFriendly(friendly)}`, ...actions).then(async (choice) => {
      if (choice === 'Set Up Corporate Certificate') {
        await vscode.commands.executeCommand('lakebaseConnect.setUpCertificate');
      } else if (choice === 'Show Diagnostics' && connection) {
        await vscode.commands.executeCommand('lakebaseConnect.showDiagnostics', connection.id);
      } else if (choice === 'Edit Connection') {
        await vscode.commands.executeCommand('lakebaseConnect.editConnection', connection?.id);
      } else if (choice === 'Show Log') {
        this.log.show(false);
      }
    });
  }

  /**
   * Where a document runs: its own connection and database if it has one, otherwise the
   * session used last. Non-SQL documents always use the last session.
   */
  private targetFor(document?: vscode.TextDocument): { binding: Binding; bound: boolean } | undefined {
    if (isSql(document)) {
      const binding = this.bindings.get(document.uri.toString());
      if (binding && this.store.get(binding.connectionId)) {
        return { binding, bound: true };
      }
    }
    const last = this.sessions.lastTarget();
    return last ? { binding: last, bound: false } : undefined;
  }

  /** The session the UI is on: the active file's, if it is connected, else the last one used. */
  currentSession(): ActiveSession | undefined {
    const target = this.targetFor(vscode.window.activeTextEditor?.document);
    return (target && this.sessions.get(target.binding.connectionId, target.binding.database)) ?? this.sessions.last;
  }

  /** The first-line CodeLens of a SQL file. */
  targetLabel(document: vscode.TextDocument): TargetLabel {
    const target = this.targetFor(document);
    const connection = target && this.store.get(target.binding.connectionId);
    if (!target || !connection) {
      return { title: '$(plug) Choose a Lakebase connection', tooltip: 'Pick the connection and database this file runs against' };
    }
    const connected = !!this.sessions.get(connection.id, target.binding.database);
    return {
      title: `$(database) ${connection.name} / ${target.binding.database}${target.bound ? '' : ' (last used)'}`,
      tooltip: `${target.bound ? 'This file runs on' : 'This file has no connection of its own, so it uses'} ${connection.name} / ${target.binding.database}${connected ? '' : ' (it connects when you run a query)'}. Click to change.`,
    };
  }

  /** Schema for autocomplete and hover, only for connections that are already open (typing never signs in). */
  catalogFor(document: vscode.TextDocument): CatalogView | undefined {
    if (!readSettings().autocomplete) {
      return undefined;
    }
    const target = this.targetFor(document);
    if (!target || !this.sessions.isConnected(target.binding.connectionId)) {
      return undefined;
    }
    return this.deps.schemaCache.view(target.binding.connectionId, target.binding.database);
  }

  private updateStatus(): void {
    const editor = vscode.window.activeTextEditor;
    const sqlEditor = isSql(editor?.document);
    const target = this.targetFor(sqlEditor ? editor!.document : undefined);
    const connection = target ? this.store.get(target.binding.connectionId) : undefined;
    const session = target ? this.sessions.get(target.binding.connectionId, target.binding.database) : undefined;
    const running = !!session?.isRunning;
    this.deps.statusBar.update({ connection, database: target?.binding.database, session, bound: !!target?.bound, sqlEditor, running });
    void vscode.commands.executeCommand('setContext', 'lakebaseConnect.connected', this.sessions.all().length > 0);
    void vscode.commands.executeCommand('setContext', 'lakebaseConnect.queryRunning', running);
  }

  /** After connecting or disconnecting: status bar, sidebar and CodeLens. */
  private sessionChanged(): void {
    this.updateStatus();
    this.views?.tree.refresh();
    this.views?.codeLens.refresh();
  }

  private refresh(): void {
    this.deps.schemaCache.invalidate();
    this.views?.tree.refresh();
  }

  /** Called by the service whenever a kept-fresh credential is replaced. */
  async onCredentialRefreshed(connectionId: string): Promise<void> {
    this.updateStatus();
    if (this.pgpassConnections.has(connectionId)) {
      const connection = this.store.get(connectionId);
      if (connection) {
        await this.writePgpassFor(connection).catch((err) => this.log.info(`Could not refresh the pgpass entry: ${formatFriendly(explainError(err))}`));
      }
    }
  }

  // ---- sessions ------------------------------------------------------------------

  /** Opens (or reuses) the session for a connection and database, signing in when needed. */
  private async openSession(connection: ConnectionConfig, database: string): Promise<ActiveSession | undefined> {
    const existing = this.sessions.get(connection.id, database);
    if (existing) {
      this.sessions.touch(existing);
      return existing;
    }
    try {
      const { session, warning } = await progress(`Connecting to "${connection.name}" / ${database}`, async (p) => {
        p.report({ message: 'Signing in to Databricks…' });
        const signIn = await this.service.signIn(connection, true);
        p.report({ message: 'Getting a Lakebase credential…' });
        await this.service.getCredential(connection);
        p.report({ message: 'Opening the Postgres connection…' });
        const s = new ActiveSession(connection, database, signIn.username, signIn.identity, this.service, (line) => this.log.info(line));
        await s.ensureClient();
        await this.service.keepFresh(connection);
        return { session: s, warning: signIn.warning };
      });
      this.sessions.add(session);
      this.sessionChanged();
      const who = session.identity?.userName ?? session.username;
      this.log.info(`Connected to "${connection.name}" / ${database} as ${who} (Postgres user ${session.username}).`);
      if (warning) {
        this.log.info(`!!! ${warning}`);
        void vscode.window.showWarningMessage(warning, 'Show Diagnostics').then((c) => {
          if (c) {
            void vscode.commands.executeCommand('lakebaseConnect.showDiagnostics', connection.id);
          }
        });
      } else {
        vscode.window.setStatusBarMessage(`$(check) Connected to ${connection.name} / ${database} as ${who}`, 5000);
      }
      return session;
    } catch (err) {
      this.showError(`Could not connect to "${connection.name}"`, err, connection);
      return undefined;
    }
  }

  /** The database a connection opens on by default: one already open, else its saved default. */
  private defaultDatabase(connection: ConnectionConfig): string {
    return this.sessions.databases(connection.id)[0] ?? connection.database;
  }

  async connect(given?: ConnectionConfig): Promise<ActiveSession | undefined> {
    const connection =
      given ??
      (await pickConnection(this.store, 'Connect to which Lakebase connection?', this.currentSession()?.connection.id, (c) =>
        this.sessions.isConnected(c.id) ? 'connected' : undefined,
      ));
    if (!connection) {
      return undefined;
    }
    const session = await this.openSession(connection, this.defaultDatabase(connection));
    if (!session) {
      return undefined;
    }
    // Connecting with a SQL file open, which has no connection yet, gives it this one.
    const document = vscode.window.activeTextEditor?.document;
    if (isSql(document) && !this.bindings.get(document.uri.toString())) {
      await this.bindings.set(document.uri.toString(), { connectionId: connection.id, database: session.database });
    }
    return session;
  }

  private async disconnect(target?: unknown): Promise<void> {
    let connection = this.resolveConnection(target);
    if (!connection) {
      const connected = this.store.list().filter((c) => this.sessions.isConnected(c.id));
      if (connected.length === 0) {
        void vscode.window.showInformationMessage('Not connected to Lakebase.');
        return;
      }
      connection =
        connected.length === 1
          ? connected[0]
          : (
              await vscode.window.showQuickPick(
                connected.map((c) => ({ label: c.name, description: this.sessions.databases(c.id).join(', '), connection: c })),
                { placeHolder: 'Disconnect which connection?' },
              )
            )?.connection;
      if (!connection) {
        return;
      }
    }
    await this.disconnectConnection(connection);
  }

  private async disconnectConnection(connection: ConnectionConfig): Promise<void> {
    const closed = await this.sessions.closeConnection(connection.id);
    if (this.pgpassConnections.delete(connection.id)) {
      this.log.info('The pgpass entry will no longer be refreshed.');
    }
    await this.service.forget(connection.id);
    this.deps.schemaCache.invalidate(connection.id);
    this.sessionChanged();
    if (closed.length) {
      this.log.info(`Disconnected from "${connection.name}".`);
    }
  }

  // ---- connections ---------------------------------------------------------------

  private addConnection(): void {
    openConnectionForm(this.formDeps());
  }

  private async editConnection(target?: unknown): Promise<void> {
    const connection = this.resolveConnection(target) ?? (await pickConnection(this.store, 'Edit which connection?', this.currentSession()?.connection.id));
    if (connection) {
      openConnectionForm(this.formDeps(), connection);
    }
  }

  private async afterSave(connection: ConnectionConfig, options: { connect: boolean; previous?: ConnectionConfig }): Promise<void> {
    if (options.previous && this.sessions.isConnected(options.previous.id)) {
      // The settings of an open connection changed: reconnect with the new ones.
      const database = this.sessions.databases(options.previous.id)[0];
      await this.disconnectConnection(options.previous);
      await this.openSession(connection, database);
      return;
    }
    if (options.connect) {
      await this.connect(connection);
      return;
    }
    const choice = await vscode.window.showInformationMessage(`Saved "${connection.name}".`, 'Connect');
    if (choice) {
      await this.connect(connection);
    }
  }

  private async deleteConnection(target?: unknown): Promise<void> {
    const connection = this.resolveConnection(target) ?? (await pickConnection(this.store, 'Delete which connection?'));
    if (!connection) {
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `Delete the Lakebase connection "${connection.name}"?`,
      { modal: true, detail: 'Its saved secret is deleted from your credential store too. This cannot be undone.' },
      'Delete',
    );
    if (choice !== 'Delete') {
      return;
    }
    if (this.sessions.isConnected(connection.id)) {
      await this.disconnectConnection(connection);
    }
    this.pgpassConnections.delete(connection.id);
    await this.store.delete(connection.id);
    await this.bindings.removeConnection(connection.id);
    await this.service.forget(connection.id);
    if (readSettings().ai.allowedConnections.some((n) => n.toLowerCase() === connection.name.toLowerCase())) {
      await this.setAiAllowed(connection.name, false);
    }
    this.log.info(`Deleted connection "${connection.name}".`);
    void vscode.window.showInformationMessage(`Deleted "${connection.name}".`);
  }

  // ---- which connection a file uses ------------------------------------------------

  /** Asks for a connection (and, if wanted, a database) and gives it to the document. */
  private async chooseTarget(document: vscode.TextDocument | undefined, askDatabase: boolean): Promise<Binding | undefined> {
    const current = document ? this.bindings.get(document.uri.toString()) : undefined;
    const connection = await pickConnection(
      this.store,
      document ? 'Which Lakebase connection should this file use?' : 'Which Lakebase connection?',
      current?.connectionId ?? this.sessions.last?.connection.id,
      (c) => (this.sessions.isConnected(c.id) ? 'connected' : undefined),
    );
    if (!connection) {
      return undefined;
    }
    let database = current?.connectionId === connection.id ? current.database : this.defaultDatabase(connection);
    if (askDatabase) {
      const session = await this.openSession(connection, database);
      if (!session) {
        return undefined;
      }
      let databases: string[];
      try {
        databases = await progress('Listing databases…', () => session.listDatabases());
      } catch (err) {
        this.showError('Could not list databases', err, connection);
        return undefined;
      }
      const picked = await vscode.window.showQuickPick(
        databases.map((d) => ({ label: d, description: d === database ? '(current)' : undefined })),
        { placeHolder: `Database on ${connection.name}` },
      );
      if (!picked) {
        return undefined;
      }
      database = picked.label;
    }
    const binding = { connectionId: connection.id, database };
    if (isSql(document)) {
      await this.bindings.set(document.uri.toString(), binding);
    }
    return binding;
  }

  private async chooseConnection(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    if (!isSql(document)) {
      void vscode.window.showInformationMessage('Open a SQL file first, then choose its connection.');
      return;
    }
    const binding = await this.chooseTarget(document, true);
    const connection = binding && this.store.get(binding.connectionId);
    if (binding && connection && (await this.openSession(connection, binding.database))) {
      vscode.window.setStatusBarMessage(`$(check) This file now runs on ${connection.name} / ${binding.database}`, 4000);
    }
  }

  private async selectDatabase(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    const sqlFile = isSql(document) ? document : undefined;
    const target = this.targetFor(sqlFile);
    const connection = target && this.store.get(target.binding.connectionId);
    if (!target || !connection) {
      if (sqlFile) {
        await this.chooseConnection();
      } else {
        await this.connect();
      }
      return;
    }
    const session = await this.openSession(connection, target.binding.database);
    if (!session) {
      return;
    }
    let databases: string[];
    try {
      databases = await progress('Listing databases…', () => session.listDatabases());
    } catch (err) {
      this.showError('Could not list databases', err, connection);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      databases.map((d) => ({ label: d, description: d === target.binding.database ? '(current)' : undefined })),
      { placeHolder: sqlFile ? `Database for this file on ${connection.name}` : `Database on ${connection.name}` },
    );
    if (!picked || picked.label === target.binding.database) {
      return;
    }
    const next = await this.openSession(connection, picked.label);
    if (!next) {
      return;
    }
    if (sqlFile) {
      await this.bindings.set(sqlFile.uri.toString(), { connectionId: connection.id, database: picked.label });
    }
    this.log.info(`${sqlFile ? 'This file now uses' : 'Now using'} database ${picked.label} on "${connection.name}".`);
  }

  // ---- running SQL -----------------------------------------------------------------

  /** True when results go to the Lakebase Results grid (otherwise only the text output). */
  private useGrid(): boolean {
    return !!this.views && readSettings().resultsView === 'grid';
  }

  private showInGrid(state: ResultsState): void {
    if (this.useGrid()) {
      this.views!.results.setState(state);
    }
  }

  /** Ctrl+Enter runs the selection or the statement under the cursor; Ctrl+Shift+Enter (all) runs the file. */
  private async runFromEditor(all: boolean): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage('Open a SQL file first ("Lakebase: New SQL File").');
      return;
    }
    const document = editor.document;
    const whole = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
    let range: vscode.Range;
    if (all) {
      range = whole;
    } else if (!editor.selection.isEmpty) {
      range = editor.selection;
    } else if (readSettings().runWithoutSelection === 'file') {
      range = whole;
    } else {
      const statement = statementAt(document.getText(), document.offsetAt(editor.selection.active));
      if (!statement) {
        void vscode.window.showInformationMessage('There is no SQL to run.');
        return;
      }
      range = new vscode.Range(document.positionAt(statement.start), document.positionAt(statement.end));
    }
    await this.runRange(document, range, editor);
  }

  /** From the "▶ Run" CodeLens. */
  private async runStatement(uri: unknown, start: unknown, end: unknown): Promise<void> {
    if (typeof uri !== 'string' || typeof start !== 'number' || typeof end !== 'number') {
      return;
    }
    const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri);
    if (!document) {
      return;
    }
    const editor = vscode.window.visibleTextEditors.find((e) => e.document === document);
    // The lens may be a moment older than the last edit: find the statement at its start again.
    const statement = statementAt(document.getText(), Math.min(start, document.getText().length));
    const [from, to] = statement ? [statement.start, statement.end] : [start, end];
    await this.runRange(document, new vscode.Range(document.positionAt(from), document.positionAt(to)), editor);
  }

  private flash(editor: vscode.TextEditor, range: vscode.Range): void {
    editor.setDecorations(this.flashDecoration, [range]);
    setTimeout(() => editor.setDecorations(this.flashDecoration, []), 700);
  }

  private markError(document: vscode.TextDocument, range: vscode.Range, err: { message: string; code?: string; position?: string }): void {
    const position = Number(err.position);
    if (!this.views || !Number.isFinite(position) || position < 1) {
      return;
    }
    const at = document.positionAt(document.offsetAt(range.start) + position - 1);
    const word = document.getWordRangeAtPosition(at) ?? document.validateRange(new vscode.Range(at, at.translate(0, 1)));
    const diagnostic = new vscode.Diagnostic(word, err.message, vscode.DiagnosticSeverity.Error);
    diagnostic.source = 'Lakebase';
    diagnostic.code = err.code;
    this.views.diagnostics.set(document.uri, [diagnostic]);
  }

  private async runRange(document: vscode.TextDocument, range: vscode.Range, editor?: vscode.TextEditor): Promise<void> {
    const sql = document.getText(range);
    if (!sql.trim()) {
      void vscode.window.showInformationMessage('There is no SQL to run.');
      return;
    }
    const target = this.targetFor(document)?.binding ?? (await this.chooseTarget(document, false));
    const connection = target && this.store.get(target.connectionId);
    if (!target || !connection) {
      return;
    }
    const session = await this.openSession(connection, target.database);
    if (!session) {
      return;
    }
    // The file remembers where it ran.
    if (isSql(document) && !this.bindings.get(document.uri.toString())) {
      await this.bindings.set(document.uri.toString(), target);
    }
    if (session.isRunning) {
      void vscode.window.showWarningMessage(`A query is already running on ${connection.name} / ${session.database}. Use "Lakebase: Cancel Query" to stop it.`);
      return;
    }
    const settings = readSettings();
    const title = `${connection.name} / ${session.database}`;
    const subtitle = `as ${session.username} · ${new Date().toLocaleTimeString()}`;
    this.log.line('');
    this.log.line(RULE);
    this.log.line(`▶ [${new Date().toLocaleTimeString()}] ${connection.name} / ${session.database} (as ${session.username})`);
    this.log.line(sql.length > 4000 ? `${sql.slice(0, 4000)}\n…` : sql.trimEnd());
    this.log.line(RULE);
    this.views?.diagnostics.delete(document.uri);
    if (editor) {
      this.flash(editor, range);
    }
    const started = Date.now();
    this.gridSession = session;
    if (this.useGrid()) {
      this.showInGrid({ status: 'running', title, subtitle, startedAt: started, cancellable: true });
      void this.views!.results.reveal();
    } else {
      this.log.show(true);
    }
    let status: HistoryStatus = 'ok';
    let summary = '';
    try {
      const running = session.run(sql, settings.maxRows, settings.queryTimeoutSeconds);
      this.updateStatus();
      const results = await running;
      const elapsed = Date.now() - started;
      results.forEach((result, i) => {
        if (results.length > 1) {
          this.log.line(`-- Result ${i + 1} of ${results.length}`);
        }
        this.log.line(formatStatementResult(result));
        this.log.line('');
      });
      if (results.length === 0) {
        this.log.line('(nothing to run: only comments)');
      }
      this.log.line(`✓ Done in ${elapsed} ms`);
      this.lastResults = results;
      summary = results.length === 0 ? 'nothing to run' : results.length === 1 ? toStatementView(results[0]).summary : `${results.length} statements`;
      this.showInGrid({ status: 'done', title, subtitle, elapsedMs: elapsed, statements: results.map(toStatementView) });
      if (results.some((r) => ['CREATE', 'DROP', 'ALTER', 'COMMENT'].includes(r.command))) {
        // The schema changed: forget cached names and reload what the sidebar shows.
        this.deps.schemaCache.invalidate(connection.id, session.database);
        this.views?.tree.refresh();
      }
    } catch (err) {
      const elapsed = Date.now() - started;
      let text: string;
      let hint: string | undefined;
      status = 'error';
      if (isPgError(err)) {
        text = formatPgError(err, sql);
        summary = err.message;
        if (err.code === '57014') {
          const timeout = /statement timeout/i.test(err.message);
          status = timeout ? 'error' : 'cancelled';
          hint = timeout ? `Stopped by the query timeout (lakebaseConnect.queryTimeoutSeconds is ${settings.queryTimeoutSeconds} s).` : 'The query was cancelled.';
        } else if (err.code === '25P02') {
          hint = 'An earlier statement failed inside an open transaction. Run ROLLBACK to continue.';
        }
        this.markError(document, range, err);
      } else {
        const friendly = explainError(err, connection.authMode);
        text = friendly.message;
        summary = friendly.message;
        hint = [friendly.hint, `Details: ${friendly.detail}`].filter(Boolean).join('\n');
      }
      this.log.line(text);
      if (hint) {
        this.log.line(hint);
      }
      this.log.line(`✗ Failed after ${elapsed} ms`);
      this.showInGrid({ status: 'error', title, subtitle, elapsedMs: elapsed, error: text, hint });
    } finally {
      this.updateStatus();
      this.history
        .add({
          connectionId: connection.id,
          connectionName: connection.name,
          database: session.database,
          sql,
          startedAt: started,
          durationMs: Date.now() - started,
          status,
          summary,
        })
        .catch((err) => this.log.info(`Could not save query history: ${(err as Error).message}`));
    }
  }

  private async cancelQuery(): Promise<void> {
    const target = this.targetFor(vscode.window.activeTextEditor?.document);
    const own = target && this.sessions.get(target.binding.connectionId, target.binding.database);
    const running = this.sessions.all().filter((s) => s.isRunning);
    let session = own?.isRunning ? own : running.length === 1 ? running[0] : undefined;
    if (!session && running.length > 1) {
      session = (
        await vscode.window.showQuickPick(
          running.map((s) => ({ label: `${s.connection.name} / ${s.database}`, session: s })),
          { placeHolder: 'Cancel which query?' },
        )
      )?.session;
    }
    if (!session) {
      if (running.length === 0) {
        void vscode.window.showInformationMessage('No query is running.');
      }
      return;
    }
    await this.cancelSession(session);
  }

  /** The results grid's Cancel button: the query it shows. */
  async cancelGridQuery(): Promise<void> {
    if (this.gridSession?.isRunning) {
      await this.cancelSession(this.gridSession);
    } else {
      await this.cancelQuery();
    }
  }

  private async cancelSession(session: ActiveSession): Promise<void> {
    const outcome = await session.cancel();
    if (outcome === 'cancelled') {
      this.log.info(`Cancel requested on ${session.connection.name} / ${session.database} (pg_cancel_backend).`);
    } else if (outcome === 'closed') {
      this.log.info('Closed the connection to stop the query. It reconnects on the next run; any open transaction was rolled back.');
    }
  }

  // ---- files and sidebar actions ------------------------------------------------------

  /** A new SQL file, for the connection or database it was started from (or the last one used). */
  private async newSqlFile(target?: unknown): Promise<void> {
    let binding: Binding | undefined;
    const node = target as TreeNode | undefined;
    if (node && typeof node === 'object' && 'kind' in node && node.kind === 'database') {
      binding = { connectionId: node.connectionId, database: node.database };
    } else {
      const connection = this.resolveConnection(target);
      binding = connection ? { connectionId: connection.id, database: this.defaultDatabase(connection) } : this.sessions.lastTarget();
    }
    await this.openSqlDocument(NEW_FILE_TEXT, binding);
  }

  private async openSqlDocument(content: string, binding: Binding | undefined): Promise<vscode.TextEditor> {
    const document = await vscode.workspace.openTextDocument({ language: 'sql', content });
    if (binding && this.store.get(binding.connectionId)) {
      await this.bindings.set(document.uri.toString(), binding);
    }
    return vscode.window.showTextDocument(document);
  }

  private async useDatabase(node: TreeNode): Promise<void> {
    if (node?.kind !== 'database') {
      return;
    }
    const connection = this.store.get(node.connectionId);
    if (!connection) {
      return;
    }
    const session = await this.openSession(connection, node.database);
    if (!session) {
      return;
    }
    const document = vscode.window.activeTextEditor?.document;
    if (isSql(document)) {
      await this.bindings.set(document.uri.toString(), { connectionId: connection.id, database: node.database });
      vscode.window.setStatusBarMessage(`$(check) This file now runs on ${connection.name} / ${node.database}`, 4000);
    } else {
      this.sessions.touch(session);
      vscode.window.setStatusBarMessage(`$(check) New SQL files now use ${connection.name} / ${node.database}`, 4000);
    }
  }

  /** SELECT * … LIMIT 100 in a read-only transaction on the table's own database, shown in the grid. */
  private async previewTable(node: TreeNode): Promise<void> {
    if (node?.kind !== 'table') {
      return;
    }
    const connection = this.store.get(node.connectionId);
    if (!connection) {
      return;
    }
    const settings = readSettings();
    const limit = Math.min(100, settings.maxRows);
    const sql = `SELECT * FROM ${qualifiedName(node.schema, node.table)} LIMIT ${limit}`;
    const title = `${connection.name} / ${node.database}`;
    const subtitle = `${node.schema}.${node.table} · first ${limit} rows`;
    const started = Date.now();
    this.log.info(`Preview: ${sql} on ${title}`);
    if (this.useGrid()) {
      this.showInGrid({ status: 'running', title, subtitle, startedAt: started, cancellable: false });
      void this.views!.results.reveal();
    } else {
      this.log.show(true);
    }
    try {
      const pool = await this.service.pool(connection, node.database);
      const client = await pool.connect();
      let result: StatementResult;
      try {
        await client.query('BEGIN READ ONLY');
        await client.query(`SET LOCAL statement_timeout = ${Math.max(0, Math.round(settings.queryTimeoutSeconds * 1000))}`);
        result = await executeOne(client, sql, limit);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
      this.lastResults = [result];
      this.log.line(formatStatementResult(result));
      this.showInGrid({ status: 'done', title, subtitle, elapsedMs: Date.now() - started, statements: [toStatementView(result)] });
    } catch (err) {
      const friendly = explainError(err, connection.authMode);
      const text = isPgError(err) ? formatPgError(err, sql) : friendly.message;
      this.log.line(text);
      this.showInGrid({ status: 'error', title, subtitle, elapsedMs: Date.now() - started, error: text, hint: isPgError(err) ? undefined : friendly.hint });
    }
  }

  private async newQueryForTable(node: TreeNode): Promise<void> {
    if (node?.kind !== 'table') {
      return;
    }
    await this.openSqlDocument(`SELECT *\nFROM ${qualifiedName(node.schema, node.table)}\nLIMIT 100;\n`, {
      connectionId: node.connectionId,
      database: node.database,
    });
  }

  private async copyName(node: TreeNode): Promise<void> {
    let name: string | undefined;
    switch (node?.kind) {
      case 'database':
        name = node.database;
        break;
      case 'schema':
        name = quoteIdent(node.schema);
        break;
      case 'table':
        name = qualifiedName(node.schema, node.table);
        break;
      case 'column':
        name = quoteIdent(node.column.name);
        break;
    }
    if (name) {
      await vscode.env.clipboard.writeText(name);
      vscode.window.setStatusBarMessage(`$(check) Copied ${name}`, 3000);
    }
  }

  // ---- query history ----------------------------------------------------------------

  private historyEntry(arg: unknown): HistoryEntry | undefined {
    const id = arg && typeof arg === 'object' && 'id' in arg ? String((arg as { id: unknown }).id) : undefined;
    return id ? this.history.get(id) : undefined;
  }

  private bindingOf(entry: HistoryEntry): Binding | undefined {
    return this.store.get(entry.connectionId) ? { connectionId: entry.connectionId, database: entry.database } : undefined;
  }

  private async openHistoryEntry(arg: unknown): Promise<void> {
    const entry = this.historyEntry(arg);
    if (entry) {
      await this.openSqlDocument(`${entry.sql}\n`, this.bindingOf(entry));
    }
  }

  private async rerunHistoryEntry(arg: unknown): Promise<void> {
    const entry = this.historyEntry(arg);
    if (!entry) {
      return;
    }
    if (!this.store.get(entry.connectionId)) {
      void vscode.window.showWarningMessage(`The connection "${entry.connectionName}" no longer exists. Choose another one to run this query.`);
    }
    const editor = await this.openSqlDocument(`${entry.sql}\n`, this.bindingOf(entry));
    const document = editor.document;
    await this.runRange(document, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), editor);
  }

  private async copyHistoryEntry(arg: unknown): Promise<void> {
    const entry = this.historyEntry(arg);
    if (entry) {
      await vscode.env.clipboard.writeText(entry.sql);
      vscode.window.setStatusBarMessage('$(check) Copied the SQL', 3000);
    }
  }

  private async deleteHistoryEntry(arg: unknown): Promise<void> {
    const entry = this.historyEntry(arg);
    if (entry) {
      await this.history.remove(entry.id);
    }
  }

  private async clearHistory(): Promise<void> {
    await this.history.load();
    const count = this.history.list().length;
    if (count === 0) {
      void vscode.window.showInformationMessage('Query history is already empty.');
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `Clear all ${count} queries from the Lakebase query history?`,
      { modal: true, detail: 'This cannot be undone. Your SQL files are not affected.' },
      'Clear History',
    );
    if (choice === 'Clear History') {
      await this.history.clear();
    }
  }

  private async searchHistory(): Promise<void> {
    await this.history.load();
    const entries = this.history.list();
    if (entries.length === 0) {
      void vscode.window.showInformationMessage('No queries in the history yet. Run SQL with Ctrl+Enter (Cmd+Enter on macOS).');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      entries.map((entry) => {
        const oneLine = firstLine(entry.sql);
        return {
          label: `${entry.status === 'ok' ? '$(pass)' : entry.status === 'error' ? '$(error)' : '$(circle-slash)'} ${oneLine.slice(0, 100)}`,
          description: `${entry.connectionName}/${entry.database} · ${entry.summary}`,
          detail: `${new Date(entry.startedAt).toLocaleString()} · ${entry.durationMs} ms${oneLine.length > 100 ? ` · ${oneLine.slice(100, 300)}` : ''}`,
          entry,
        };
      }),
      { placeHolder: 'Search query history (SQL, connection or result)', matchOnDescription: true, matchOnDetail: true },
    );
    if (picked) {
      await this.openSqlDocument(`${picked.entry.sql}\n`, this.bindingOf(picked.entry));
    }
  }

  // ---- diagnostics and helpers -------------------------------------------------------

  private async showDiagnostics(target?: unknown): Promise<void> {
    const current = this.currentSession();
    const connection =
      this.resolveConnection(target) ?? (await pickConnection(this.store, 'Run diagnostics for which connection?', current?.connection.id));
    if (!connection) {
      return;
    }
    this.log.show(false);
    const database = current?.connection.id === connection.id ? current.database : undefined;
    await progress(`Diagnosing "${connection.name}"…`, () =>
      runDiagnostics(connection, { service: this.service, out: (line) => this.log.line(line), env: process.env, tls: readSettings().tls, database }),
    );
  }

  private async setUpCertificate(): Promise<void> {
    await setUpCorporateCertificate({ log: (line) => this.log.info(line), checkConnection: () => this.checkCertificates() });
  }

  /** Certificate checks only (no sign-in needed), printed to the output channel. */
  private async checkCertificates(): Promise<void> {
    const connection = await pickConnection(this.store, 'Check the certificates for which connection?', this.currentSession()?.connection.id);
    if (!connection) {
      return;
    }
    this.log.show(false);
    this.log.line('');
    this.log.line(`=== Certificate check for "${connection.name}" (${new Date().toLocaleString()}) ===`);
    let ca: string[] | undefined;
    try {
      const setup = buildSsl(readSettings().tls, process.env, os.homedir());
      ca = setup.ssl.ca as string[] | undefined;
      for (const note of setup.notes) {
        this.log.line(`  · ${note}`);
      }
    } catch (err) {
      this.showError('Certificate setup', err);
      return;
    }
    const pgHost = connection.pgHost ?? this.service.info(connection.id)?.pgHost;
    const ok = await progress(`Checking certificates for "${connection.name}"…`, () =>
      runCertificateChecks(connection, { out: (line) => this.log.line(line), ca, https: true, pgHost }),
    );
    if (!pgHost) {
      this.log.line('  · Postgres host not known yet; connect once (or run Show Diagnostics) to check it too.');
    }
    this.log.line(ok ? '=== Certificates OK ===' : '=== Some certificates are not trusted; see above ===');
    if (!ok) {
      void vscode.window.showWarningMessage('Some certificates are not trusted. See the Lakebase output for the chain each server presented.', 'Set Up Corporate Certificate').then((c) => {
        if (c) {
          void vscode.commands.executeCommand('lakebaseConnect.setUpCertificate');
        }
      });
    } else {
      void vscode.window.showInformationMessage(`Certificates for "${connection.name}" are trusted.`);
    }
  }

  private async pickForHelper(placeHolder: string): Promise<ConnectionConfig | undefined> {
    const current = this.currentSession();
    if (current && this.store.list().length === 1) {
      return current.connection;
    }
    return pickConnection(this.store, placeHolder, current?.connection.id);
  }

  private async copyFreshToken(target?: unknown): Promise<void> {
    const connection = this.resolveConnection(target) ?? (await this.pickForHelper('Copy a Lakebase token for which connection?'));
    if (!connection) {
      return;
    }
    try {
      const current = this.currentSession();
      const { credential, pg } = await progress('Getting a Lakebase token…', async () => {
        await this.service.signIn(connection, true);
        const credential = await this.service.getCredential(connection);
        const pg = await this.service.pgTarget(connection, current?.connection.id === connection.id ? current.database : connection.database);
        return { credential, pg };
      });
      await vscode.env.clipboard.writeText(credential.token);
      this.log.info(`Copied a Lakebase token for "${connection.name}" to the clipboard (valid until ${new Date(credential.expiresAt).toLocaleTimeString()}).`);
      const choice = await vscode.window.showInformationMessage(
        `Token copied. It is valid until ${new Date(credential.expiresAt).toLocaleTimeString()}. User: ${pg.user} · Host: ${pg.host}${pg.hostAddress ? ` · Host address (hostaddr): ${pg.hostAddress}` : ''} · Port: ${pg.port} · Database: ${pg.database} · SSL: require.`,
        'Copy User',
        'Copy Host',
      );
      if (choice === 'Copy User') {
        await vscode.env.clipboard.writeText(pg.user);
      } else if (choice === 'Copy Host') {
        await vscode.env.clipboard.writeText(pg.host);
      }
    } catch (err) {
      this.showError('Could not get a token', err, connection);
    }
  }

  private async writePgpassFor(connection: ConnectionConfig): Promise<string> {
    const credential = await this.service.getCredential(connection);
    const target = await this.service.pgTarget(connection, connection.database);
    const file = pgpassPath(process.platform, process.env, os.homedir());
    await writePgpassEntry(file, { host: target.host, port: target.port, database: '*', user: target.user, password: credential.token }, process.platform);
    this.log.info(`Wrote the pgpass entry for ${target.user}@${target.host} to ${file} (valid until ${new Date(credential.expiresAt).toLocaleTimeString()}).`);
    return file;
  }

  private async writePgpass(target?: unknown): Promise<void> {
    const connection = this.resolveConnection(target) ?? (await this.pickForHelper('Write a pgpass entry for which connection?'));
    if (!connection) {
      return;
    }
    const file = pgpassPath(process.platform, process.env, os.homedir());
    const choice = await vscode.window.showWarningMessage(
      `Write a Lakebase token to ${file}?`,
      {
        modal: true,
        detail:
          'This stores a short-lived database token in plain text on disk, so tools like psql or DBeaver can use it. ' +
          'The token is valid for about an hour. While VS Code stays open (and until you disconnect), the entry is rewritten whenever the token is refreshed.',
      },
      'Write pgpass Entry',
    );
    if (choice !== 'Write pgpass Entry') {
      return;
    }
    try {
      await progress('Writing pgpass entry…', async () => {
        await this.service.signIn(connection, true);
        await this.writePgpassFor(connection);
      });
      this.pgpassConnections.add(connection.id);
      await this.service.keepFresh(connection);
      void vscode.window.showInformationMessage(`pgpass entry written to ${file}. It is kept fresh while VS Code is open.`);
    } catch (err) {
      this.showError('Could not write the pgpass entry', err, connection);
    }
  }

  /** Copy one statement's rows from the grid. */
  async copyResultCsvAt(index: number): Promise<void> {
    const result = this.lastResults[index];
    if (!result || result.fields.length === 0) {
      return;
    }
    await vscode.env.clipboard.writeText(toCsv(result.fields, result.rows));
    vscode.window.setStatusBarMessage(`$(check) Copied ${result.rows.length} rows as CSV${result.truncated ? ' (only the rows fetched)' : ''}`, 4000);
  }

  private async copyResultCsv(): Promise<void> {
    const withRows = this.lastResults.filter((r) => r.fields.length > 0);
    if (withRows.length === 0) {
      void vscode.window.showInformationMessage('Run a query that returns rows first.');
      return;
    }
    let result = withRows[withRows.length - 1];
    if (withRows.length > 1) {
      const picked = await vscode.window.showQuickPick(
        withRows.map((r, i) => ({ label: `Result ${i + 1}`, description: `${r.rows.length} rows · ${r.fields.map((f) => f.name).join(', ').slice(0, 80)}`, r })),
        { placeHolder: 'Copy which result?' },
      );
      if (!picked) {
        return;
      }
      result = picked.r;
    }
    await vscode.env.clipboard.writeText(toCsv(result.fields, result.rows));
    void vscode.window.showInformationMessage(
      `Copied ${result.rows.length} rows as CSV.${result.truncated ? ' Only the rows shown were copied (see lakebaseConnect.maxRows).' : ''}`,
    );
  }

  private async manageAiAccess(): Promise<void> {
    const connections = this.store.list();
    if (connections.length === 0) {
      void vscode.window.showInformationMessage('No Lakebase connections yet.');
      return;
    }
    const allowed = readSettings().ai.allowedConnections;
    const wildcard = allowed.some((n) => n.trim() === '*');
    const picked = await vscode.window.showQuickPick(
      connections.map((c) => ({
        label: c.name,
        description: AUTH_MODE_LABELS[c.authMode],
        picked: isConnectionAllowed(c.name, allowed),
        name: c.name,
      })),
      {
        canPickMany: true,
        placeHolder: wildcard
          ? 'Currently "*" allows every connection. Pick the ones AI agents may use (this replaces "*").'
          : 'Pick the connections AI agents (Copilot, MCP clients) may query. Leave production out unless you need it.',
      },
    );
    if (!picked) {
      return;
    }
    await setAllowedConnections(picked.map((p) => p.name));
    this.notAllowedNotified.clear();
    void vscode.window.showInformationMessage(
      picked.length ? `AI agents may now use: ${picked.map((p) => p.name).join(', ')}.` : 'AI agents may not use any Lakebase connection.',
    );
  }

  private showMcpStatus(): void {
    const settings = readSettings();
    const current = this.currentSession();
    const lines = [
      '',
      '=== Lakebase MCP status ===',
      `Enabled (lakebaseConnect.mcp.enabled): ${settings.mcpEnabled ? 'yes' : 'no'}`,
      `How Copilot sees the tools: ${
        this.ai?.mode === 'mcp'
          ? 'MCP server registered with VS Code (no mcp.json needed)'
          : this.ai?.mode === 'language-model-tools'
            ? 'Language Model Tools (this VS Code has no MCP provider API)'
            : 'not available in this VS Code version'
      }`,
    ];
    if (this.ai?.server) {
      lines.push(`Server: ${this.ai.server.url ?? 'not started yet (VS Code starts it when a chat needs it)'} (loopback only, bearer token protected)`);
      lines.push(`Requests served this session: ${this.ai.server.requestCount}`);
    }
    lines.push(`Writes allowed (lakebaseConnect.mcp.allowWrites): ${settings.ai.allowWrites ? 'yes, each write needs your confirmation' : 'no (read-only)'}`);
    lines.push(`Connections AI may use (lakebaseConnect.mcp.allowedConnections): ${settings.ai.allowedConnections.length ? settings.ai.allowedConnections.join(', ') : 'none'}`);
    lines.push(`Row limit / timeout / max result size: ${settings.ai.maxRows} rows / ${settings.ai.queryTimeoutSeconds} s / ${settings.ai.maxResultChars} chars`);
    lines.push(`Default connection for AI tools: ${current ? `${current.connection.name} / ${current.database}` : 'none'}`);
    for (const line of lines) {
      this.log.line(line);
    }
    this.log.show(false);
  }

  private async statusMenu(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    const sqlFile = isSql(document);
    const target = this.targetFor(sqlFile ? document : undefined);
    const connection = target && this.store.get(target.binding.connectionId);
    const items: Array<vscode.QuickPickItem & { command: string }> = [];
    if (sqlFile) {
      items.push({
        label: '$(database) Choose Connection for This File',
        description: connection ? `${connection.name} / ${target!.binding.database}${target!.bound ? '' : ' (last used)'}` : undefined,
        command: 'lakebaseConnect.chooseConnection',
      });
    }
    if (connection) {
      items.push({ label: '$(list-tree) Select Database', description: target!.binding.database, command: 'lakebaseConnect.selectDatabase' });
    }
    items.push(
      { label: '$(new-file) New SQL File', command: 'lakebaseConnect.newSqlFile' },
      { label: '$(plug) Connect…', command: 'lakebaseConnect.connect' },
    );
    if (this.sessions.all().length) {
      items.push({ label: '$(debug-disconnect) Disconnect…', command: 'lakebaseConnect.disconnect' });
    }
    items.push(
      { label: '$(history) Search Query History', command: 'lakebaseConnect.searchHistory' },
      { label: '$(add) Add Connection…', command: 'lakebaseConnect.addConnection' },
      { label: '$(pulse) Show Diagnostics', command: 'lakebaseConnect.showDiagnostics' },
      { label: '$(key) Copy Fresh Token', command: 'lakebaseConnect.copyFreshToken' },
      { label: '$(shield) Set Up Corporate Certificate', command: 'lakebaseConnect.setUpCertificate' },
      { label: '$(copilot) Show MCP Status', command: 'lakebaseConnect.showMcpStatus' },
    );
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: connection ? `Lakebase: ${connection.name} / ${target!.binding.database}` : 'Lakebase: not connected',
    });
    if (picked) {
      await vscode.commands.executeCommand(picked.command);
    }
  }

  // ---- AI ----------------------------------------------------------------------------

  aiContext(): AiContext {
    return {
      store: this.store,
      service: this.service,
      active: () => this.currentSession(),
      settings: () => readSettings().ai,
      log: (line) => this.log.info(line),
      confirmWrite: async ({ source, connection, database, sql }) => {
        const who = source === 'MCP' ? 'An AI agent (via MCP)' : 'Copilot';
        const choice = await vscode.window.showWarningMessage(
          `${who} wants to run a statement that can change data on "${connection}" / ${database}. Run it?`,
          { modal: true, detail: sql },
          'Run Statement',
        );
        return choice === 'Run Statement';
      },
      onNotAllowed: (name) => {
        if (this.notAllowedNotified.has(name)) {
          return;
        }
        this.notAllowedNotified.add(name);
        void vscode.window
          .showInformationMessage(`An AI agent asked to query the Lakebase connection "${name}", which is not on the AI allow list.`, 'Allow Read-Only AI Access')
          .then(async (choice) => {
            if (choice) {
              await this.setAiAllowed(name, true);
              this.log.info(`AI access allowed for "${name}".`);
            }
          });
      },
    };
  }

  async dispose(): Promise<void> {
    await this.sessions.closeAll();
  }
}
