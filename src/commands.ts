import * as os from 'node:os';
import * as vscode from 'vscode';
import { AiRegistration } from './ai/register';
import { AiContext } from './ai/tools';
import { isConnectionAllowed } from './ai/guard';
import { qualifiedName, quoteIdent } from './catalog';
import { setUpCorporateCertificate } from './certificateSetup';
import { AUTH_MODE_LABELS, ConnectionConfig, ConnectionStore } from './connections';
import { executeOne } from './db';
import { runCertificateChecks, runDiagnostics } from './diagnostics';
import { explainError, formatFriendly } from './errors';
import { Log } from './log';
import { pgpassPath, writePgpassEntry } from './pgpass';
import { pickConnection } from './pickers';
import { formatPgError, formatStatementResult, isPgError, StatementResult, toCsv, toStatementView } from './results';
import { LakebaseService } from './service';
import { ActiveSession } from './session';
import { readSettings, setAllowedConnections } from './settings';
import { StatusBar } from './statusBar';
import { buildSsl } from './tls';
import { FormDeps, openConnectionForm } from './views/connectionForm';
import { ConnectionsTree, TreeNode } from './views/connectionsTree';
import { ResultsState, ResultsView } from './views/resultsView';

const RULE = '─'.repeat(72);

function progress<T>(title: string, task: (p: vscode.Progress<{ message?: string }>) => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
}

/** Owns the editor session and implements every Lakebase command. */
export class Controller implements vscode.Disposable {
  private active?: ActiveSession;
  /** Every statement result of the last run, in order (also what the grid shows). */
  private lastResults: StatementResult[] = [];
  private tree?: ConnectionsTree;
  private results?: ResultsView;
  private readonly pgpassConnections = new Set<string>();
  private readonly notAllowedNotified = new Set<string>();
  private ai?: AiRegistration;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly store: ConnectionStore,
    private readonly service: LakebaseService,
    private readonly log: Log,
    private readonly statusBar: StatusBar,
  ) {}

  get activeSession(): ActiveSession | undefined {
    return this.active;
  }

  setAiRegistration(ai: AiRegistration): void {
    this.ai = ai;
  }

  attachViews(tree: ConnectionsTree, results: ResultsView): void {
    this.tree = tree;
    this.results = results;
  }

  register(): void {
    const commands: Record<string, (...args: unknown[]) => unknown> = {
      'lakebaseConnect.addConnection': () => this.addConnection(),
      'lakebaseConnect.editConnection': (target) => this.editConnection(target),
      'lakebaseConnect.deleteConnection': (target) => this.deleteConnection(target),
      'lakebaseConnect.connect': (target) => this.connect(this.resolveConnection(target)),
      'lakebaseConnect.selectDatabase': () => this.selectDatabase(),
      'lakebaseConnect.newSqlFile': () => this.newSqlFile(),
      'lakebaseConnect.runQuery': () => this.runQuery(),
      'lakebaseConnect.cancelQuery': () => this.cancelQuery(),
      'lakebaseConnect.disconnect': () => this.disconnect(),
      'lakebaseConnect.showDiagnostics': (target) => this.showDiagnostics(target),
      'lakebaseConnect.setUpCertificate': () => this.setUpCertificate(),
      'lakebaseConnect.copyFreshToken': (target) => this.copyFreshToken(target),
      'lakebaseConnect.writePgpass': (target) => this.writePgpass(target),
      'lakebaseConnect.refreshConnections': () => this.tree?.refresh(),
      'lakebaseConnect.useDatabase': (node) => this.useDatabase(node as TreeNode),
      'lakebaseConnect.previewTable': (node) => this.previewTable(node as TreeNode),
      'lakebaseConnect.newQueryForTable': (node) => this.newQueryForTable(node as TreeNode),
      'lakebaseConnect.copyName': (node) => this.copyName(node as TreeNode),
      'lakebaseConnect.copyResultCsv': () => this.copyResultCsv(),
      'lakebaseConnect.manageAiAccess': () => this.manageAiAccess(),
      'lakebaseConnect.showMcpStatus': () => this.showMcpStatus(),
      'lakebaseConnect.statusMenu': () => this.statusMenu(),
    };
    this.context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('lakebaseConnect.tls')) {
          // Pooled connections were opened with the old certificates.
          void this.service.closePools();
          this.log.info('Certificate settings changed; new connections will use them.');
        }
        if (e.affectsConfiguration('lakebaseConnect.mcp.allowedConnections')) {
          this.tree?.refresh();
        }
      }),
      this.store.onDidChange(() => this.tree?.refresh()),
    );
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

  /** Status bar, context keys and sidebar after connecting, disconnecting or switching database. */
  private sessionChanged(): void {
    this.updateStatus();
    this.tree?.refresh();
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

  private updateStatus(running = false): void {
    this.statusBar.update(this.active, running);
    void vscode.commands.executeCommand('setContext', 'lakebaseConnect.connected', !!this.active);
    void vscode.commands.executeCommand('setContext', 'lakebaseConnect.queryRunning', running);
  }

  /** Called by the service whenever a kept-fresh credential is replaced. */
  async onCredentialRefreshed(connectionId: string): Promise<void> {
    if (this.active?.connection.id === connectionId) {
      this.updateStatus(this.active.isRunning);
    }
    if (this.pgpassConnections.has(connectionId)) {
      const connection = this.store.get(connectionId);
      if (connection) {
        await this.writePgpassFor(connection).catch((err) => this.log.info(`Could not refresh the pgpass entry: ${formatFriendly(explainError(err))}`));
      }
    }
  }

  // ---- connections ---------------------------------------------------------------

  private addConnection(): void {
    openConnectionForm(this.formDeps());
  }

  private async editConnection(target?: unknown): Promise<void> {
    const connection = this.resolveConnection(target) ?? (await pickConnection(this.store, 'Edit which connection?', this.active?.connection.id));
    if (connection) {
      openConnectionForm(this.formDeps(), connection);
    }
  }

  private async afterSave(connection: ConnectionConfig, options: { connect: boolean; previous?: ConnectionConfig }): Promise<void> {
    if (options.previous && this.active?.connection.id === options.previous.id) {
      // The settings of the open connection changed: reconnect with the new ones.
      await this.disconnect(true);
      await this.connect(connection);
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
    if (this.active?.connection.id === connection.id) {
      await this.disconnect(true);
    }
    this.pgpassConnections.delete(connection.id);
    await this.store.delete(connection.id);
    await this.service.forget(connection.id);
    if (readSettings().ai.allowedConnections.some((n) => n.toLowerCase() === connection.name.toLowerCase())) {
      await this.setAiAllowed(connection.name, false);
    }
    this.log.info(`Deleted connection "${connection.name}".`);
    void vscode.window.showInformationMessage(`Deleted "${connection.name}".`);
  }

  // ---- session ---------------------------------------------------------------------

  async connect(given?: ConnectionConfig): Promise<ActiveSession | undefined> {
    const connection = given ?? (await pickConnection(this.store, 'Connect to which Lakebase connection?', this.active?.connection.id));
    if (!connection) {
      return undefined;
    }
    if (this.active) {
      await this.disconnect(true);
    }
    try {
      const { session, warning } = await progress(`Connecting to "${connection.name}"`, async (p) => {
        p.report({ message: 'Signing in to Databricks…' });
        const signIn = await this.service.signIn(connection, true);
        p.report({ message: 'Getting a Lakebase credential…' });
        await this.service.getCredential(connection);
        p.report({ message: 'Opening the Postgres connection…' });
        const s = new ActiveSession(connection, connection.database, signIn.username, signIn.identity, this.service, (line) => this.log.info(line));
        await s.ensureClient();
        await this.service.keepFresh(connection);
        return { session: s, warning: signIn.warning };
      });
      this.active = session;
      this.sessionChanged();
      const who = session.identity?.userName ?? session.username;
      this.log.info(`Connected to "${connection.name}" / ${session.database} as ${who} (Postgres user ${session.username}).`);
      if (warning) {
        this.log.info(`!!! ${warning}`);
        void vscode.window.showWarningMessage(warning, 'Show Diagnostics').then((c) => {
          if (c) {
            void vscode.commands.executeCommand('lakebaseConnect.showDiagnostics', connection.id);
          }
        });
      } else {
        vscode.window.setStatusBarMessage(`$(check) Connected to ${connection.name} as ${who}`, 5000);
      }
      return session;
    } catch (err) {
      this.showError(`Could not connect to "${connection.name}"`, err, connection);
      return undefined;
    }
  }

  private async requireSession(): Promise<ActiveSession | undefined> {
    return this.active ?? (await this.connect());
  }

  private async selectDatabase(): Promise<void> {
    const session = await this.requireSession();
    if (!session) {
      return;
    }
    let databases: string[];
    try {
      databases = await progress('Listing databases…', () => session.listDatabases());
    } catch (err) {
      this.showError('Could not list databases', err, session.connection);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      databases.map((d) => ({ label: d, description: d === session.database ? '(current)' : undefined })),
      { placeHolder: `Database on ${session.connection.name}` },
    );
    if (!picked || picked.label === session.database) {
      return;
    }
    try {
      await progress(`Switching to ${picked.label}…`, () => session.useDatabase(picked.label));
      this.sessionChanged();
      this.log.info(`Now using database ${picked.label} on "${session.connection.name}".`);
    } catch (err) {
      this.showError(`Could not switch to ${picked.label}`, err, session.connection);
    }
  }

  private async newSqlFile(): Promise<void> {
    const header = this.active ? `-- Lakebase: ${this.active.connection.name} / ${this.active.database}\n` : '-- Lakebase\n';
    const doc = await vscode.workspace.openTextDocument({
      language: 'sql',
      content: `${header}-- Run with Ctrl+Enter (Cmd+Enter on macOS). Select text to run only that part.\n\nSELECT current_user, current_database(), version();\n`,
    });
    await vscode.window.showTextDocument(doc);
  }

  /** True when results go to the Lakebase Results grid (otherwise only the text output). */
  private useGrid(): boolean {
    return !!this.results && readSettings().resultsView === 'grid';
  }

  private showInGrid(state: ResultsState): void {
    if (this.useGrid()) {
      this.results!.setState(state);
    }
  }

  private async runQuery(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage('Open a SQL file first ("Lakebase: New SQL File").');
      return;
    }
    const selection = editor.selection;
    const sql = selection.isEmpty ? editor.document.getText() : editor.document.getText(selection);
    if (!sql.trim()) {
      void vscode.window.showInformationMessage('There is no SQL to run.');
      return;
    }
    const session = await this.requireSession();
    if (!session) {
      return;
    }
    if (session.isRunning) {
      void vscode.window.showWarningMessage('A query is already running. Use "Lakebase: Cancel Query" to stop it.');
      return;
    }
    const settings = readSettings();
    const title = `${session.connection.name} / ${session.database}`;
    const subtitle = `as ${session.username} · ${new Date().toLocaleTimeString()}`;
    this.log.line('');
    this.log.line(RULE);
    this.log.line(`▶ [${new Date().toLocaleTimeString()}] ${session.connection.name} / ${session.database} (as ${session.username})`);
    this.log.line(sql.length > 4000 ? `${sql.slice(0, 4000)}\n…` : sql.trimEnd());
    this.log.line(RULE);
    const started = Date.now();
    if (this.useGrid()) {
      this.showInGrid({ status: 'running', title, subtitle, startedAt: started, cancellable: true });
      void this.results!.reveal();
    } else {
      this.log.show(true);
    }
    this.updateStatus(true);
    try {
      const results = await session.run(sql, settings.maxRows, settings.queryTimeoutSeconds);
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
      this.showInGrid({ status: 'done', title, subtitle, elapsedMs: elapsed, statements: results.map(toStatementView) });
      if (results.some((r) => ['CREATE', 'DROP', 'ALTER', 'COMMENT'].includes(r.command))) {
        // The schema changed; the sidebar reloads what is expanded.
        this.tree?.refresh();
      }
    } catch (err) {
      const elapsed = Date.now() - started;
      let text: string;
      let hint: string | undefined;
      if (isPgError(err)) {
        text = formatPgError(err, sql);
        if (err.code === '57014') {
          hint = /statement timeout/i.test(err.message) ? `Stopped by the query timeout (lakebaseConnect.queryTimeoutSeconds is ${settings.queryTimeoutSeconds} s).` : 'The query was cancelled.';
        } else if (err.code === '25P02') {
          hint = 'An earlier statement failed inside an open transaction. Run ROLLBACK to continue.';
        }
      } else {
        const friendly = explainError(err, session.connection.authMode);
        text = friendly.message;
        hint = [friendly.hint, `Details: ${friendly.detail}`].filter(Boolean).join('\n');
      }
      this.log.line(text);
      if (hint) {
        this.log.line(hint);
      }
      this.log.line(`✗ Failed after ${elapsed} ms`);
      this.showInGrid({ status: 'error', title, subtitle, elapsedMs: elapsed, error: text, hint });
    } finally {
      this.updateStatus(false);
    }
  }

  // ---- sidebar actions -------------------------------------------------------------

  private async useDatabase(node: TreeNode): Promise<void> {
    const session = this.active;
    if (node?.kind !== 'database' || !session || session.connection.id !== node.connectionId || session.database === node.database) {
      return;
    }
    try {
      await progress(`Switching to ${node.database}…`, () => session.useDatabase(node.database));
      this.sessionChanged();
      this.log.info(`Now using database ${node.database} on "${session.connection.name}".`);
    } catch (err) {
      this.showError(`Could not switch to ${node.database}`, err, session.connection);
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
      void this.results!.reveal();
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
    const connection = this.store.get(node.connectionId);
    const doc = await vscode.workspace.openTextDocument({
      language: 'sql',
      content: `-- Lakebase: ${connection?.name ?? ''} / ${node.database}\nSELECT *\nFROM ${qualifiedName(node.schema, node.table)}\nLIMIT 100;\n`,
    });
    await vscode.window.showTextDocument(doc);
    const session = this.active;
    if (session && session.connection.id === node.connectionId && session.database !== node.database) {
      const choice = await vscode.window.showInformationMessage(
        `This table is in the database "${node.database}", but the editor runs queries on "${session.database}".`,
        `Use ${node.database}`,
      );
      if (choice) {
        await this.useDatabase({ kind: 'database', connectionId: node.connectionId, database: node.database });
      }
    }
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

  private async cancelQuery(): Promise<void> {
    if (!this.active?.isRunning) {
      void vscode.window.showInformationMessage('No query is running.');
      return;
    }
    const outcome = await this.active.cancel();
    if (outcome === 'cancelled') {
      this.log.info('Cancel requested (pg_cancel_backend).');
    } else if (outcome === 'closed') {
      this.log.info('Closed the connection to stop the query. It reconnects on the next run; any open transaction was rolled back.');
    }
  }

  async disconnect(silent = false): Promise<void> {
    const session = this.active;
    if (!session) {
      if (!silent) {
        void vscode.window.showInformationMessage('Not connected to Lakebase.');
      }
      return;
    }
    this.active = undefined;
    await session.close();
    if (this.pgpassConnections.delete(session.connection.id)) {
      this.log.info('The pgpass entry will no longer be refreshed.');
    }
    await this.service.forget(session.connection.id);
    this.sessionChanged();
    this.log.info(`Disconnected from "${session.connection.name}".`);
  }

  // ---- diagnostics and helpers -------------------------------------------------------

  private async showDiagnostics(target?: unknown): Promise<void> {
    const connection =
      this.resolveConnection(target) ?? (await pickConnection(this.store, 'Run diagnostics for which connection?', this.active?.connection.id));
    if (!connection) {
      return;
    }
    this.log.show(false);
    const database = this.active?.connection.id === connection.id ? this.active.database : undefined;
    await progress(`Diagnosing "${connection.name}"…`, () =>
      runDiagnostics(connection, { service: this.service, out: (line) => this.log.line(line), env: process.env, tls: readSettings().tls, database }),
    );
  }

  private async setUpCertificate(): Promise<void> {
    await setUpCorporateCertificate({ log: (line) => this.log.info(line), checkConnection: () => this.checkCertificates() });
  }

  /** Certificate checks only (no sign-in needed), printed to the output channel. */
  private async checkCertificates(): Promise<void> {
    const connection = await pickConnection(this.store, 'Check the certificates for which connection?', this.active?.connection.id);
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
    if (this.active && this.store.list().length === 1) {
      return this.active.connection;
    }
    return pickConnection(this.store, placeHolder, this.active?.connection.id);
  }

  private async copyFreshToken(target?: unknown): Promise<void> {
    const connection = this.resolveConnection(target) ?? (await this.pickForHelper('Copy a Lakebase token for which connection?'));
    if (!connection) {
      return;
    }
    try {
      const { credential, target } = await progress('Getting a Lakebase token…', async () => {
        await this.service.signIn(connection, true);
        const credential = await this.service.getCredential(connection);
        const target = await this.service.pgTarget(connection, this.active?.connection.id === connection.id ? this.active.database : connection.database);
        return { credential, target };
      });
      await vscode.env.clipboard.writeText(credential.token);
      this.log.info(`Copied a Lakebase token for "${connection.name}" to the clipboard (valid until ${new Date(credential.expiresAt).toLocaleTimeString()}).`);
      const choice = await vscode.window.showInformationMessage(
        `Token copied. It is valid until ${new Date(credential.expiresAt).toLocaleTimeString()}. User: ${target.user} · Host: ${target.host} · Port: ${target.port} · Database: ${target.database} · SSL: require.`,
        'Copy User',
        'Copy Host',
      );
      if (choice === 'Copy User') {
        await vscode.env.clipboard.writeText(target.user);
      } else if (choice === 'Copy Host') {
        await vscode.env.clipboard.writeText(target.host);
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
    lines.push(`Active connection: ${this.active ? `${this.active.connection.name} / ${this.active.database}` : 'none'}`);
    for (const line of lines) {
      this.log.line(line);
    }
    this.log.show(false);
  }

  private async statusMenu(): Promise<void> {
    const items: Array<vscode.QuickPickItem & { command: string }> = this.active
      ? [
          { label: '$(database) Select Database', description: this.active.database, command: 'lakebaseConnect.selectDatabase' },
          { label: '$(new-file) New SQL File', command: 'lakebaseConnect.newSqlFile' },
          { label: '$(plug) Connect to Another Connection…', command: 'lakebaseConnect.connect' },
          { label: '$(debug-disconnect) Disconnect', command: 'lakebaseConnect.disconnect' },
          { label: '$(pulse) Show Diagnostics', command: 'lakebaseConnect.showDiagnostics' },
          { label: '$(key) Copy Fresh Token', command: 'lakebaseConnect.copyFreshToken' },
          { label: '$(shield) Set Up Corporate Certificate', command: 'lakebaseConnect.setUpCertificate' },
          { label: '$(copilot) Show MCP Status', command: 'lakebaseConnect.showMcpStatus' },
        ]
      : [
          { label: '$(plug) Connect…', command: 'lakebaseConnect.connect' },
          { label: '$(add) Add Connection…', command: 'lakebaseConnect.addConnection' },
          { label: '$(pulse) Show Diagnostics', command: 'lakebaseConnect.showDiagnostics' },
          { label: '$(shield) Set Up Corporate Certificate', command: 'lakebaseConnect.setUpCertificate' },
          { label: '$(copilot) Show MCP Status', command: 'lakebaseConnect.showMcpStatus' },
        ];
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: this.active ? `Lakebase: ${this.active.connection.name} / ${this.active.database}` : 'Lakebase: not connected',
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
      active: () => this.active,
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
    await this.active?.close();
    this.active = undefined;
  }
}
