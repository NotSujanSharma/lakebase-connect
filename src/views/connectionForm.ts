import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { overridingEnvVars, profileAuthKind, readProfiles } from '../auth/databrickscfg';
import { AUTH_MODE_LABELS, AuthMode, ConnectionConfig, ConnectionStore } from '../connections';
import { openClient } from '../db';
import { explainError } from '../errors';
import { checkForm, emptyForm, FormCheck, FormContext, FormScope, formFromConnection, FormValues, ProfileChoice } from '../formModel';
import { browseEndpoint, browseInstance } from '../pickers';
import { LakebaseService } from '../service';
import { webviewHtml } from './webview';

export interface FormDeps {
  extensionUri: vscode.Uri;
  store: ConnectionStore;
  service: LakebaseService;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  mcpEnabled: () => boolean;
  isAiAllowed: (name: string) => boolean;
  setAiAllowed: (name: string, allowed: boolean, previousName?: string) => Promise<void>;
  /** After a save; `previous` is the connection as it was before an edit. */
  onSaved: (connection: ConnectionConfig, options: { connect: boolean; previous?: ConnectionConfig }) => Promise<void>;
}

const MODE_DETAILS: Record<AuthMode, string> = {
  'azure-spn': 'Tenant ID, client ID and client secret of a Microsoft Entra ID app. Azure Databricks only.',
  'databricks-m2m': 'Client ID and an OAuth secret generated in Databricks. Works on Azure, AWS and GCP.',
  'vscode-microsoft': 'The Microsoft account you sign in with in VS Code. Some organizations need admin approval for this.',
  'azure-cli': 'Your existing "az login". Usually works when the option above is blocked.',
  'databricks-cli': 'A profile from ~/.databrickscfg, for example from "databricks auth login".',
};

const KIND_LABELS: Record<string, string> = {
  'azure-client-secret': 'Azure service principal secret',
  'oauth-m2m': 'Databricks OAuth secret',
  pat: 'personal access token',
  'azure-cli': 'Azure CLI',
  cli: 'databricks auth login',
};

const openForms = new Map<string, vscode.WebviewPanel>();

/** Opens the Add (no connection) or Edit form, or brings an already open one to the front. */
export function openConnectionForm(deps: FormDeps, editing?: ConnectionConfig): void {
  const key = editing?.id ?? 'new';
  const existing = openForms.get(key);
  if (existing) {
    existing.reveal();
    return;
  }
  const title = editing ? `Edit: ${editing.name}` : 'Add Lakebase Connection';
  const panel = vscode.window.createWebviewPanel('lakebaseConnect.connectionForm', title, vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(deps.extensionUri, 'media')],
  });
  panel.iconPath = vscode.Uri.joinPath(deps.extensionUri, 'media', 'icon.png');
  panel.webview.html = webviewHtml(panel.webview, deps.extensionUri, 'form', title);
  openForms.set(key, panel);
  const form = new ConnectionForm(panel, deps, editing);
  panel.onDidDispose(() => {
    openForms.delete(key);
    void form.dispose();
  });
}

type Incoming =
  | { type: 'ready' }
  | { type: 'refreshProfiles' }
  | { type: 'test'; values: FormValues }
  | { type: 'browse'; values: FormValues }
  | { type: 'save'; values: FormValues; connect?: boolean }
  | { type: 'cancel' }
  | { type: 'setUpCertificate' };

class ConnectionForm {
  private readonly draftId = `draft-${randomUUID()}`;
  private readonly subscription: vscode.Disposable;
  private busy = false;

  constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly deps: FormDeps,
    private readonly editing?: ConnectionConfig,
  ) {
    this.subscription = panel.webview.onDidReceiveMessage((message: Incoming) => {
      void this.handle(message).catch((err) => this.post({ type: 'result', ok: false, message: explainError(err).message, detail: explainError(err).detail }));
    });
  }

  async dispose(): Promise<void> {
    this.subscription.dispose();
    await this.deps.service.discardDraft(this.draftId);
  }

  private post(message: unknown): void {
    void this.panel.webview.postMessage(message);
  }

  private async profiles(): Promise<ProfileChoice[]> {
    return (await readProfiles(this.deps.env, os.homedir())).map((p) => ({
      name: p.name,
      host: p.values.host ?? '',
      kind: KIND_LABELS[profileAuthKind(p.values)],
      file: p.file,
    }));
  }

  private async context(): Promise<FormContext> {
    return {
      validateName: (name) => this.deps.store.validateName(name, this.editing?.id),
      editing: this.editing,
      hasSavedSecret: this.editing ? !!(await this.deps.store.getSecret(this.editing.id)) : false,
      profiles: await this.profiles(),
    };
  }

  private async handle(message: Incoming): Promise<void> {
    switch (message.type) {
      case 'ready': {
        const ctx = await this.context();
        this.post({
          type: 'init',
          editing: !!this.editing,
          values: this.editing ? formFromConnection(this.editing, this.deps.isAiAllowed(this.editing.name)) : emptyForm(),
          savedSecretMode: ctx.hasSavedSecret ? this.editing?.authMode : undefined,
          profiles: ctx.profiles,
          modes: (Object.keys(AUTH_MODE_LABELS) as AuthMode[]).map((id) => ({ id, label: AUTH_MODE_LABELS[id], detail: MODE_DETAILS[id] })),
          mcpEnabled: this.deps.mcpEnabled(),
          overrideVars: overridingEnvVars(this.deps.env),
        });
        return;
      }
      case 'refreshProfiles':
        this.post({ type: 'profiles', profiles: await this.profiles() });
        return;
      case 'cancel':
        this.panel.dispose();
        return;
      case 'setUpCertificate':
        await vscode.commands.executeCommand('lakebaseConnect.setUpCertificate');
        return;
      case 'test':
        return this.exclusive('test', () => this.test(message.values));
      case 'browse':
        return this.exclusive('browse', () => this.browse(message.values));
      case 'save':
        return this.exclusive('save', () => this.save(message.values, !!message.connect));
    }
  }

  private async exclusive(what: string, task: () => Promise<void>): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    this.post({ type: 'busy', what });
    try {
      await task();
    } finally {
      this.busy = false;
      this.post({ type: 'busy', what: null });
    }
  }

  /** Validates for a button; sends field errors back and returns undefined if there are any. */
  private async check(values: FormValues, scope: FormScope): Promise<FormCheck | undefined> {
    const check = checkForm(values, await this.context(), scope);
    this.post({ type: 'fieldErrors', errors: check.errors, warnings: check.warnings });
    return Object.keys(check.errors).length ? undefined : check;
  }

  /** A not-yet-saved connection with the form's values, for signing in. */
  private async draft(values: FormValues, check: FormCheck): Promise<ConnectionConfig> {
    const keepSaved = !check.secret && this.editing && this.editing.authMode === values.authMode;
    const secret = check.secret ?? (keepSaved ? await this.deps.store.getSecret(this.editing!.id) : undefined);
    this.deps.service.setDraftSecret(this.draftId, secret);
    return { ...check.connection!, id: this.draftId, name: check.connection!.name || 'new connection' };
  }

  private reportError(err: unknown, mode: AuthMode, done: string[]): void {
    const friendly = explainError(err, mode);
    if (friendly.kind === 'cancelled') {
      this.post({ type: 'result', ok: false, lines: done, message: 'Sign-in was cancelled.' });
      return;
    }
    this.deps.log(`Connection form: ${friendly.message} ${friendly.detail}`);
    this.post({ type: 'result', ok: false, lines: done, message: friendly.message, hint: friendly.hint, detail: friendly.detail, tls: friendly.kind === 'tls' });
  }

  private async test(values: FormValues): Promise<void> {
    const check = await this.check(values, 'test');
    if (!check) {
      return;
    }
    const draft = await this.draft(values, check);
    const done: string[] = [];
    try {
      const signIn = await this.deps.service.signIn(draft, true, true);
      const who = signIn.identity
        ? `${signIn.identity.userName} (${signIn.identity.isServicePrincipal ? 'service principal' : 'user'})`
        : signIn.username;
      done.push(`Signed in to Databricks as ${who}`);
      const host = await this.deps.service.resolvePgHost(draft);
      done.push(`Postgres host: ${host}${draft.hostAddress ? ` (connecting to ${draft.hostAddress})` : ''}`);
      const client = await openClient(await this.deps.service.pgTarget(draft, draft.database));
      try {
        const res = await client.query<{ current_user: string; version: string }>('SELECT current_user, version()');
        done.push(`Connected to ${draft.database} as Postgres user ${res.rows[0].current_user}`);
        done.push(res.rows[0].version.split(',')[0]);
      } finally {
        await client.end().catch(() => undefined);
      }
      this.post({ type: 'result', ok: true, lines: done, warning: signIn.warning });
    } catch (err) {
      this.reportError(err, values.authMode, done);
    }
  }

  private async browse(values: FormValues): Promise<void> {
    const check = await this.check(values, 'signin');
    if (!check) {
      return;
    }
    const draft = await this.draft(values, check);
    try {
      await this.deps.service.signIn(draft, true, true);
    } catch (err) {
      this.reportError(err, values.authMode, []);
      return;
    }
    const title = this.editing ? `Edit: ${this.editing.name}` : 'Add Lakebase Connection';
    if (values.lakebaseType === 'provisioned') {
      const picked = await browseInstance(title, this.deps.service, draft);
      if (picked) {
        this.post({ type: 'setValues', values: { instanceName: picked.instance, pgHost: '' } });
      }
    } else {
      const picked = await browseEndpoint(title, this.deps.service, draft);
      if (picked) {
        this.post({ type: 'setValues', values: { endpoint: picked.endpoint, pgHost: '' } });
      }
    }
    this.panel.reveal();
  }

  private async save(values: FormValues, connect: boolean): Promise<void> {
    const check = await this.check(values, 'save');
    if (!check) {
      return;
    }
    let saved: ConnectionConfig;
    if (this.editing) {
      await this.deps.store.update({ ...check.connection!, id: this.editing.id }, check.secret);
      await this.deps.service.forget(this.editing.id);
      saved = this.deps.store.get(this.editing.id)!;
    } else {
      saved = await this.deps.store.add(check.connection!, check.secret);
    }
    if (this.deps.mcpEnabled()) {
      const wasAllowed = this.editing ? this.deps.isAiAllowed(this.editing.name) : false;
      if (values.allowAi !== wasAllowed || (values.allowAi && this.editing && this.editing.name !== saved.name)) {
        await this.deps.setAiAllowed(saved.name, values.allowAi, this.editing?.name);
      }
    }
    this.deps.log(`${this.editing ? 'Updated' : 'Saved'} connection "${saved.name}" (${AUTH_MODE_LABELS[saved.authMode]}).`);
    this.panel.dispose();
    await this.deps.onSaved(saved, { connect, previous: this.editing });
  }
}
