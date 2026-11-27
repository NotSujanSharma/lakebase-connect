import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { overridingEnvVars, profileAuthKind, readProfiles } from './auth/databrickscfg';
import { isAzureHost } from './auth/types';
import {
  AUTH_MODE_LABELS,
  AuthMode,
  ConnectionConfig,
  ConnectionStore,
  DEFAULT_DATABASE,
  DEFAULT_PORT,
  LakebaseType,
  modeNeedsSecret,
  normalizeHost,
} from './connections';
import { isEndpointName } from './databricksApi';
import { explainError, formatFriendly } from './errors';
import { LakebaseService } from './service';

export interface WizardDeps {
  store: ConnectionStore;
  service: LakebaseService;
  log: (line: string) => void;
  env: NodeJS.ProcessEnv;
  mcpEnabled: () => boolean;
  isAiAllowed: (name: string) => boolean;
  setAiAllowed: (name: string, allowed: boolean, previousName?: string) => Promise<void>;
}

export interface WizardResult {
  connection: ConnectionConfig;
  /** New secret, when one was entered. */
  secret?: string;
}

class Cancelled extends Error {}

function given<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Cancelled();
  }
  return value;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const AZURE_MODES: AuthMode[] = ['azure-spn', 'vscode-microsoft', 'azure-cli'];

function input(title: string, options: vscode.InputBoxOptions): Thenable<string | undefined> {
  return vscode.window.showInputBox({ title, ignoreFocusOut: true, ...options });
}

async function askHost(title: string, mode: AuthMode, current?: string): Promise<string> {
  const value = await input(title, {
    prompt: 'Databricks workspace URL',
    placeHolder: 'https://adb-1234567890123456.7.azuredatabricks.net',
    value: current,
    validateInput: (v) => {
      if (!v.trim()) {
        return 'Enter the workspace URL.';
      }
      let host: string;
      try {
        host = normalizeHost(v);
      } catch {
        return 'That is not a valid URL.';
      }
      if (AZURE_MODES.includes(mode) && !isAzureHost(host)) {
        return {
          message: 'This sign-in mode uses Microsoft Entra ID, which only works with Azure Databricks (*.azuredatabricks.net).',
          severity: vscode.InputBoxValidationSeverity.Warning,
        };
      }
      return undefined;
    },
  });
  return normalizeHost(given(value));
}

async function askTenant(title: string, required: boolean, current?: string): Promise<string | undefined> {
  const value = given(
    await input(title, {
      prompt: required ? 'Azure tenant ID (Directory ID)' : 'Azure tenant ID (optional: leave empty to use your default tenant)',
      placeHolder: '00000000-0000-0000-0000-000000000000 or contoso.onmicrosoft.com',
      value: current,
      validateInput: (v) => {
        const t = v.trim();
        if (!t) {
          return required ? 'Enter the tenant ID.' : undefined;
        }
        return GUID.test(t) || DOMAIN.test(t) ? undefined : 'Use the tenant GUID or a domain such as contoso.onmicrosoft.com.';
      },
    }),
  ).trim();
  return value || undefined;
}

async function askClientId(title: string, mode: AuthMode, current?: string): Promise<string> {
  return given(
    await input(title, {
      prompt: mode === 'azure-spn' ? 'Client ID (Application ID) of the Azure app registration' : 'Client ID (Application ID) of the Databricks service principal',
      placeHolder: '00000000-0000-0000-0000-000000000000',
      value: current,
      validateInput: (v) => (GUID.test(v.trim()) ? undefined : 'The client ID is a GUID like 00000000-0000-0000-0000-000000000000.'),
    }),
  ).trim();
}

async function askSecret(title: string, mode: AuthMode): Promise<string> {
  return given(
    await input(title, {
      prompt:
        mode === 'azure-spn'
          ? 'Client secret VALUE from the Azure portal (Certificates & secrets). Stored in your OS credential store.'
          : 'OAuth secret generated in Databricks for this service principal. Stored in your OS credential store.',
      password: true,
      validateInput: (v) => (v.trim() ? undefined : 'Enter the secret.'),
    }),
  ).trim();
}

async function pickMode(title: string, current?: AuthMode): Promise<AuthMode> {
  const details: Record<AuthMode, string> = {
    'azure-spn': 'Tenant ID, client ID and client secret of a Microsoft Entra ID app. Azure Databricks only.',
    'databricks-m2m': 'Client ID and an OAuth secret generated in Databricks. Works on Azure, AWS and GCP.',
    'vscode-microsoft': 'Uses the Microsoft account you sign in with in VS Code. Some companies need admin approval for this.',
    'azure-cli': 'Uses your existing "az login". Usually works when the option above is blocked.',
    'databricks-cli': 'Uses a profile from ~/.databrickscfg (for example from "databricks auth login").',
  };
  const items = (Object.keys(AUTH_MODE_LABELS) as AuthMode[]).map((mode) => ({
    label: AUTH_MODE_LABELS[mode],
    description: mode === current ? '(current)' : undefined,
    detail: details[mode],
    mode,
  }));
  const picked = await vscode.window.showQuickPick(items, { title, placeHolder: 'How should this connection sign in to Databricks?', ignoreFocusOut: true });
  return given(picked).mode;
}

async function pickProfile(title: string, env: NodeJS.ProcessEnv, current?: string): Promise<{ name: string; host: string }> {
  const profiles = await readProfiles(env, os.homedir());
  if (profiles.length === 0) {
    void vscode.window.showErrorMessage(
      'No Databricks CLI profiles found in ~/.databrickscfg. Run "databricks auth login --host <workspace-url>" in a terminal first.',
    );
    throw new Cancelled();
  }
  const kindLabels = {
    'azure-client-secret': 'Azure service principal secret in profile',
    'oauth-m2m': 'Databricks OAuth secret in profile',
    pat: 'personal access token in profile',
    'azure-cli': 'Azure CLI',
    cli: 'databricks auth token',
  } as const;
  const picked = await vscode.window.showQuickPick(
    profiles.map((p) => ({
      label: p.name,
      description: [p.values.host ?? '(no host)', p.name === current ? '(current)' : ''].filter(Boolean).join(' '),
      detail: `${kindLabels[profileAuthKind(p.values)]} · ${p.file}`,
      profile: p,
    })),
    { title, placeHolder: 'Databricks CLI profile', ignoreFocusOut: true },
  );
  const profile = given(picked).profile;
  if (!profile.values.host) {
    void vscode.window.showErrorMessage(`Profile "${profile.name}" has no host.`);
    throw new Cancelled();
  }
  const overrides = overridingEnvVars(env);
  if (overrides.length) {
    void vscode.window.showWarningMessage(
      `These environment variables are set in VS Code and can override the profile: ${overrides.join(', ')}. Diagnostics will show who you are really signed in as.`,
    );
  }
  return { name: profile.name, host: normalizeHost(profile.values.host) };
}

async function pickLakebaseType(title: string, current?: LakebaseType): Promise<LakebaseType> {
  const picked = await vscode.window.showQuickPick(
    [
      { label: 'Autoscaling Lakebase', detail: 'Projects, branches and endpoints (the newer Lakebase).', type: 'autoscaling' as const },
      { label: 'Provisioned Lakebase', detail: 'Database instances (the older Lakebase).', type: 'provisioned' as const },
    ].map((i) => ({ ...i, description: i.type === current ? '(current)' : undefined })),
    { title, placeHolder: 'Which kind of Lakebase?', ignoreFocusOut: true },
  );
  return given(picked).type;
}

async function progress<T>(title: string, task: () => Promise<T>): Promise<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
}

/** Lets the user pick an endpoint by browsing projects and branches, or type its resource name. */
async function chooseEndpoint(
  title: string,
  service: LakebaseService,
  draft: ConnectionConfig,
  signedIn: boolean,
): Promise<{ endpoint: string; host?: string }> {
  const typeIt = async () => ({
    endpoint: given(
      await input(title, {
        prompt: 'Endpoint resource name (from the Lakebase project page, or "databricks postgres list-endpoints")',
        placeHolder: 'projects/<project-id>/branches/<branch-id>/endpoints/<endpoint-id>',
        value: draft.endpoint,
        validateInput: (v) => (isEndpointName(v) ? undefined : 'Use the form projects/<project-id>/branches/<branch-id>/endpoints/<endpoint-id>.'),
      }),
    ).trim(),
  });
  if (!signedIn) {
    return typeIt();
  }
  const how = given(
    await vscode.window.showQuickPick(
      [
        { label: '$(search) Browse projects in this workspace', browse: true },
        { label: '$(edit) Type the endpoint resource name', browse: false },
      ],
      { title, placeHolder: 'Which Lakebase endpoint?', ignoreFocusOut: true },
    ),
  );
  if (!how.browse) {
    return typeIt();
  }
  try {
    const api = await service.api(draft);
    const projects = await progress('Listing Lakebase projects…', () => api.listProjects());
    if (projects.length === 0) {
      void vscode.window.showWarningMessage('No Lakebase projects are visible to this identity. Type the endpoint name instead.');
      return typeIt();
    }
    const project = given(
      await vscode.window.showQuickPick(
        projects.map((p) => ({ label: p.displayName ?? p.name.replace(/^projects\//, ''), description: p.name, value: p.name })),
        { title, placeHolder: 'Lakebase project', ignoreFocusOut: true },
      ),
    ).value;
    const branches = await progress('Listing branches…', () => api.listBranches(project));
    branches.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    const branch = given(
      await vscode.window.showQuickPick(
        branches.map((b) => ({ label: b.name.split('/').pop() ?? b.name, description: [b.isDefault ? 'default' : '', b.state ?? ''].filter(Boolean).join(' · '), value: b.name })),
        { title, placeHolder: 'Branch', ignoreFocusOut: true },
      ),
    ).value;
    const endpoints = await progress('Listing endpoints…', () => api.listEndpoints(branch));
    if (endpoints.length === 0) {
      void vscode.window.showWarningMessage('This branch has no endpoints (computes). Add one in Databricks, or pick another branch.');
      throw new Cancelled();
    }
    endpoints.sort((a, b) => Number(b.type === 'ENDPOINT_TYPE_READ_WRITE') - Number(a.type === 'ENDPOINT_TYPE_READ_WRITE'));
    const endpoint = given(
      await vscode.window.showQuickPick(
        endpoints.map((e) => ({
          label: e.name.split('/').pop() ?? e.name,
          description: [e.type === 'ENDPOINT_TYPE_READ_ONLY' ? 'read-only' : 'read-write', e.state ?? ''].filter(Boolean).join(' · '),
          detail: e.host,
          value: e,
        })),
        { title, placeHolder: 'Endpoint', ignoreFocusOut: true },
      ),
    ).value;
    return { endpoint: endpoint.name, host: endpoint.host };
  } catch (err) {
    if (err instanceof Cancelled) {
      throw err;
    }
    void vscode.window.showWarningMessage(`Could not list Lakebase projects: ${formatFriendly(explainError(err, draft.authMode))}`);
    return typeIt();
  }
}

async function chooseInstance(title: string, service: LakebaseService, draft: ConnectionConfig, signedIn: boolean): Promise<{ instance: string; host?: string }> {
  const typeIt = async () => ({
    instance: given(
      await input(title, {
        prompt: 'Database instance name',
        value: draft.instanceName,
        validateInput: (v) => (v.trim() ? undefined : 'Enter the instance name.'),
      }),
    ).trim(),
  });
  if (!signedIn) {
    return typeIt();
  }
  try {
    const api = await service.api(draft);
    const instances = await progress('Listing database instances…', () => api.listInstances());
    if (instances.length === 0) {
      return typeIt();
    }
    const picked = given(
      await vscode.window.showQuickPick(
        [
          ...instances.map((i) => ({ label: i.name, description: i.state, detail: i.host, value: i as { name: string; host?: string } | undefined })),
          { label: '$(edit) Type an instance name', value: undefined },
        ],
        { title, placeHolder: 'Database instance', ignoreFocusOut: true },
      ),
    );
    return picked.value ? { instance: picked.value.name, host: picked.value.host } : typeIt();
  } catch (err) {
    if (err instanceof Cancelled) {
      throw err;
    }
    void vscode.window.showWarningMessage(`Could not list database instances: ${formatFriendly(explainError(err, draft.authMode))}`);
    return typeIt();
  }
}

/** Signs in with the draft and reports who that is. Returns false if the user chose to continue without signing in. */
async function signInStep(deps: WizardDeps, draft: ConnectionConfig): Promise<boolean> {
  try {
    const result = await progress('Signing in to Databricks…', () => deps.service.signIn(draft, true, true));
    const who = result.identity
      ? `${result.identity.userName} (${result.identity.isServicePrincipal ? 'service principal' : 'user'})`
      : result.username;
    deps.log(`Wizard: "${draft.name}" signed in as ${who}; Postgres user ${result.username}.`);
    if (result.warning) {
      const choice = await vscode.window.showWarningMessage(result.warning, { modal: true, detail: `Signed in as ${who}.` }, 'Continue Anyway');
      if (choice !== 'Continue Anyway') {
        throw new Cancelled();
      }
    } else {
      void vscode.window.showInformationMessage(`Signed in as ${who}.`);
    }
    return true;
  } catch (err) {
    if (err instanceof Cancelled) {
      throw err;
    }
    const friendly = explainError(err, draft.authMode);
    deps.log(`Wizard: sign-in for "${draft.name}" failed: ${friendly.detail}`);
    const choices = friendly.kind === 'tls' ? ['Set Up Corporate Certificate', 'Continue Without Signing In'] : ['Continue Without Signing In'];
    const choice = await vscode.window.showErrorMessage(
      `Sign-in failed: ${friendly.message}`,
      { modal: true, detail: [friendly.hint, `Details: ${friendly.detail}`].filter(Boolean).join('\n\n') },
      ...choices,
    );
    if (choice === 'Set Up Corporate Certificate') {
      await vscode.commands.executeCommand('lakebaseConnect.setUpCertificate');
      return signInStep(deps, draft);
    }
    if (choice !== 'Continue Without Signing In') {
      throw new Cancelled();
    }
    return false;
  }
}

/** Asks for the Lakebase target and, when it cannot be looked up, the Postgres host. */
async function targetStep(title: string, deps: WizardDeps, draft: ConnectionConfig, signedIn: boolean): Promise<void> {
  draft.lakebaseType = await pickLakebaseType(title, draft.lakebaseType);
  let host: string | undefined;
  if (draft.lakebaseType === 'autoscaling') {
    const chosen = await chooseEndpoint(title, deps.service, draft, signedIn);
    draft.endpoint = chosen.endpoint;
    draft.instanceName = undefined;
    host = chosen.host;
  } else {
    const chosen = await chooseInstance(title, deps.service, draft, signedIn);
    draft.instanceName = chosen.instance;
    draft.endpoint = undefined;
    host = chosen.host;
  }
  if (!host && signedIn) {
    try {
      host = await progress('Looking up the Postgres host…', () => deps.service.resolvePgHost({ ...draft, pgHost: undefined }));
    } catch (err) {
      deps.log(`Wizard: Postgres host lookup failed: ${explainError(err, draft.authMode).detail}`);
    }
  }
  if (host) {
    // Looked up automatically on every connect, so it is not stored.
    draft.pgHost = undefined;
  } else {
    const typed = given(
      await input(title, {
        prompt: 'Postgres host name (shown on the endpoint\'s Connect page). Leave empty to look it up when connecting.',
        placeHolder: 'ep-xxxx.database.<region>.azuredatabricks.net',
        value: draft.pgHost,
      }),
    ).trim();
    draft.pgHost = typed || undefined;
  }
}

async function askAiAccess(title: string, deps: WizardDeps, name: string): Promise<boolean | undefined> {
  if (!deps.mcpEnabled()) {
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    [
      { label: 'No', detail: 'Recommended for production. You can change this later with "Lakebase: Manage AI Access to Connections".', allow: false },
      { label: 'Yes, allow read-only AI queries', detail: 'Copilot and other MCP clients may query this connection. Writes stay off unless you turn them on.', allow: true },
    ],
    { title, placeHolder: `Let AI agents (GitHub Copilot) query "${name}"?`, ignoreFocusOut: true },
  );
  return given(picked).allow;
}

/** The Add Connection wizard. Returns the saved connection, or undefined if cancelled. */
export async function addConnectionWizard(deps: WizardDeps): Promise<ConnectionConfig | undefined> {
  const draftId = `draft-${randomUUID()}`;
  try {
    const name = given(
      await input('Add Lakebase Connection', {
        prompt: 'Connection name',
        placeHolder: 'for example dev-spn or prod-me',
        validateInput: (v) => deps.store.validateName(v),
      }),
    ).trim();
    const title = `Add Lakebase Connection: ${name}`;
    const mode = await pickMode(title);
    const draft: ConnectionConfig = {
      id: draftId,
      name,
      authMode: mode,
      host: '',
      lakebaseType: 'autoscaling',
      port: DEFAULT_PORT,
      database: DEFAULT_DATABASE,
      sslMode: 'require',
    };
    let secret: string | undefined;
    switch (mode) {
      case 'azure-spn':
        draft.host = await askHost(title, mode);
        draft.tenantId = await askTenant(title, true);
        draft.clientId = await askClientId(title, mode);
        secret = await askSecret(title, mode);
        break;
      case 'databricks-m2m':
        draft.host = await askHost(title, mode);
        draft.clientId = await askClientId(title, mode);
        secret = await askSecret(title, mode);
        break;
      case 'vscode-microsoft':
      case 'azure-cli':
        draft.host = await askHost(title, mode);
        draft.tenantId = await askTenant(title, false);
        break;
      case 'databricks-cli': {
        const profile = await pickProfile(title, deps.env);
        draft.profile = profile.name;
        draft.host = profile.host;
        break;
      }
    }
    deps.service.setDraftSecret(draftId, secret);

    const signedIn = await signInStep(deps, draft);
    await targetStep(title, deps, draft, signedIn);
    const allowAi = await askAiAccess(title, deps, name);

    const { id: _draft, ...fields } = draft;
    const saved = await deps.store.add(fields, secret);
    if (allowAi !== undefined) {
      await deps.setAiAllowed(saved.name, allowAi);
    }
    deps.log(`Saved connection "${saved.name}" (${AUTH_MODE_LABELS[saved.authMode]}).`);
    return saved;
  } catch (err) {
    if (err instanceof Cancelled) {
      return undefined;
    }
    throw err;
  } finally {
    await deps.service.discardDraft(draftId);
  }
}

type Field = 'name' | 'mode' | 'host' | 'tenant' | 'clientId' | 'secret' | 'profile' | 'target' | 'pgHost' | 'port' | 'database' | 'ai';

function fieldsFor(mode: AuthMode): Field[] {
  const auth: Record<AuthMode, Field[]> = {
    'azure-spn': ['host', 'tenant', 'clientId', 'secret'],
    'databricks-m2m': ['host', 'clientId', 'secret'],
    'vscode-microsoft': ['host', 'tenant'],
    'azure-cli': ['host', 'tenant'],
    'databricks-cli': ['profile'],
  };
  return ['name', 'mode', ...auth[mode], 'target', 'pgHost', 'port', 'database', 'ai'];
}

/** The Edit Connection screen: pick a field, change it, repeat, then save. */
export async function editConnectionWizard(deps: WizardDeps, original: ConnectionConfig): Promise<WizardResult | undefined> {
  const draftId = `draft-${randomUUID()}`;
  const draft: ConnectionConfig = { ...original };
  let secret: string | undefined;
  let hasSecret = !!(await deps.store.getSecret(original.id));
  let allowAi = deps.isAiAllowed(original.name);
  const title = `Edit Lakebase Connection: ${original.name}`;

  const asDraft = async (): Promise<ConnectionConfig> => {
    deps.service.setDraftSecret(draftId, secret ?? (await deps.store.getSecret(original.id)));
    return { ...draft, id: draftId };
  };

  try {
    for (;;) {
      const describe: Record<Field, [string, string]> = {
        name: ['Name', draft.name],
        mode: ['Sign-in mode', AUTH_MODE_LABELS[draft.authMode]],
        host: ['Workspace host', draft.host || '(not set)'],
        tenant: ['Tenant ID', draft.tenantId ?? (draft.authMode === 'azure-spn' ? '(not set)' : '(default tenant)')],
        clientId: ['Client ID', draft.clientId ?? '(not set)'],
        secret: ['Secret', secret ? 'changed (not saved yet)' : hasSecret ? '●●●●●●●● (saved)' : '(not set)'],
        profile: ['Databricks CLI profile', draft.profile ?? '(not set)'],
        target:
          draft.lakebaseType === 'provisioned'
            ? ['Lakebase instance (provisioned)', draft.instanceName ?? '(not set)']
            : ['Lakebase endpoint (autoscaling)', draft.endpoint ?? '(not set)'],
        pgHost: ['Postgres host', draft.pgHost ?? '(looked up automatically)'],
        port: ['Port', String(draft.port)],
        database: ['Default database', draft.database],
        ai: ['AI access', allowAi ? 'allowed (read-only unless writes are on)' : 'not allowed'],
      };
      const fields = fieldsFor(draft.authMode).filter((f) => f !== 'ai' || deps.mcpEnabled());
      const picked = await vscode.window.showQuickPick(
        [
          ...fields.map((f) => ({ label: describe[f][0], description: describe[f][1], field: f as Field | 'save' | 'cancel' })),
          { label: '', kind: vscode.QuickPickItemKind.Separator, field: 'cancel' as const },
          { label: '$(check) Save', field: 'save' as const },
          { label: '$(close) Discard changes', field: 'cancel' as const },
        ],
        { title, placeHolder: 'Pick a setting to change, then Save', ignoreFocusOut: true },
      );
      if (!picked || picked.field === 'cancel') {
        return undefined;
      }
      if (picked.field === 'save') {
        if (modeNeedsSecret(draft.authMode) && !secret && !hasSecret) {
          void vscode.window.showWarningMessage('This sign-in mode needs a secret. Set it before saving.');
          continue;
        }
        if (draft.lakebaseType === 'autoscaling' ? !draft.endpoint : !draft.instanceName) {
          void vscode.window.showWarningMessage('Set the Lakebase endpoint (or instance) before saving.');
          continue;
        }
        if (deps.mcpEnabled() && allowAi !== deps.isAiAllowed(original.name)) {
          await deps.setAiAllowed(draft.name, allowAi, original.name);
        } else if (allowAi && draft.name !== original.name) {
          await deps.setAiAllowed(draft.name, true, original.name);
        }
        return { connection: draft, secret };
      }
      try {
        switch (picked.field) {
          case 'name':
            draft.name = given(
              await input(title, { prompt: 'Connection name', value: draft.name, validateInput: (v) => deps.store.validateName(v, original.id) }),
            ).trim();
            break;
          case 'mode': {
            const mode = await pickMode(title, draft.authMode);
            if (mode !== draft.authMode) {
              draft.authMode = mode;
              // A saved Azure secret is no use as a Databricks OAuth secret, or the other way round.
              secret = undefined;
              hasSecret = false;
              void vscode.window.showInformationMessage(`Now set the fields that "${AUTH_MODE_LABELS[mode]}" needs.`);
            }
            break;
          }
          case 'host':
            draft.host = await askHost(title, draft.authMode, draft.host);
            break;
          case 'tenant':
            draft.tenantId = await askTenant(title, draft.authMode === 'azure-spn', draft.tenantId);
            break;
          case 'clientId':
            draft.clientId = await askClientId(title, draft.authMode, draft.clientId);
            break;
          case 'secret':
            secret = await askSecret(title, draft.authMode);
            break;
          case 'profile': {
            const profile = await pickProfile(title, deps.env, draft.profile);
            draft.profile = profile.name;
            draft.host = profile.host;
            break;
          }
          case 'target': {
            const current = await asDraft();
            let signedIn = false;
            try {
              await progress('Signing in to Databricks…', () => deps.service.signIn(current, true, true));
              signedIn = true;
            } catch (err) {
              void vscode.window.showWarningMessage(`Could not sign in to browse Lakebase: ${formatFriendly(explainError(err, draft.authMode))}`);
            }
            await targetStep(title, deps, current, signedIn);
            draft.lakebaseType = current.lakebaseType;
            draft.endpoint = current.endpoint;
            draft.instanceName = current.instanceName;
            draft.pgHost = current.pgHost;
            break;
          }
          case 'pgHost': {
            const value = given(
              await input(title, { prompt: 'Postgres host name. Leave empty to look it up from Databricks automatically.', value: draft.pgHost }),
            ).trim();
            draft.pgHost = value || undefined;
            break;
          }
          case 'port': {
            const value = given(
              await input(title, {
                prompt: 'Postgres port',
                value: String(draft.port),
                validateInput: (v) => (/^\d+$/.test(v.trim()) && +v > 0 && +v < 65536 ? undefined : 'Enter a port number.'),
              }),
            );
            draft.port = Number(value.trim());
            break;
          }
          case 'database':
            draft.database =
              given(await input(title, { prompt: 'Default database', value: draft.database, validateInput: (v) => (v.trim() ? undefined : 'Enter a database name.') })).trim() ||
              DEFAULT_DATABASE;
            break;
          case 'ai':
            allowAi = (await askAiAccess(title, deps, draft.name)) ?? allowAi;
            break;
        }
      } catch (err) {
        if (!(err instanceof Cancelled)) {
          throw err;
        }
        // Escape on a single field goes back to the list.
      }
    }
  } finally {
    await deps.service.discardDraft(draftId);
  }
}

export async function pickConnection(store: ConnectionStore, placeHolder: string, preferredId?: string): Promise<ConnectionConfig | undefined> {
  const connections = store.list();
  if (connections.length === 0) {
    const choice = await vscode.window.showInformationMessage('No Lakebase connections yet.', 'Add Connection');
    if (choice) {
      await vscode.commands.executeCommand('lakebaseConnect.addConnection');
    }
    return undefined;
  }
  connections.sort((a, b) => Number(b.id === preferredId) - Number(a.id === preferredId) || a.name.localeCompare(b.name));
  const picked = await vscode.window.showQuickPick(
    connections.map((c) => ({
      label: c.name,
      description: [AUTH_MODE_LABELS[c.authMode], c.id === preferredId ? '(current)' : ''].filter(Boolean).join(' '),
      detail: c.lakebaseType === 'provisioned' ? `instance ${c.instanceName ?? '?'}` : (c.endpoint ?? '(no endpoint)'),
      connection: c,
    })),
    { placeHolder },
  );
  return picked?.connection;
}
