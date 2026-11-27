import * as vscode from 'vscode';
import { AUTH_MODE_LABELS, ConnectionConfig, ConnectionStore } from './connections';
import { isEndpointName } from './databricksApi';
import { explainError, formatFriendly } from './errors';
import { LakebaseService } from './service';

// Quick-pick helpers: Browse for a Lakebase endpoint or instance, and pick a saved connection.

class Cancelled extends Error {}

function given<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Cancelled();
  }
  return value;
}

function input(title: string, options: vscode.InputBoxOptions): Thenable<string | undefined> {
  return vscode.window.showInputBox({ title, ignoreFocusOut: true, ...options });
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

/** Browse for an autoscaling endpoint with a signed-in draft. Undefined when the user cancels. */
export async function browseEndpoint(title: string, service: LakebaseService, draft: ConnectionConfig): Promise<{ endpoint: string; host?: string } | undefined> {
  try {
    return await chooseEndpoint(title, service, draft, true);
  } catch (err) {
    if (err instanceof Cancelled) {
      return undefined;
    }
    throw err;
  }
}

/** Browse for a provisioned database instance with a signed-in draft. Undefined when the user cancels. */
export async function browseInstance(title: string, service: LakebaseService, draft: ConnectionConfig): Promise<{ instance: string; host?: string } | undefined> {
  try {
    return await chooseInstance(title, service, draft, true);
  } catch (err) {
    if (err instanceof Cancelled) {
      return undefined;
    }
    throw err;
  }
}

export async function pickConnection(
  store: ConnectionStore,
  placeHolder: string,
  preferredId?: string,
  note?: (connection: ConnectionConfig) => string | undefined,
): Promise<ConnectionConfig | undefined> {
  const connections = store.list();
  if (connections.length === 0) {
    // Not awaited: the command should finish now, not when the notification is dismissed.
    void vscode.window.showInformationMessage('No Lakebase connections yet.', 'Add Connection').then((choice) => {
      if (choice) {
        void vscode.commands.executeCommand('lakebaseConnect.addConnection');
      }
    });
    return undefined;
  }
  connections.sort((a, b) => Number(b.id === preferredId) - Number(a.id === preferredId) || a.name.localeCompare(b.name));
  const picked = await vscode.window.showQuickPick(
    connections.map((c) => ({
      label: c.name,
      description: [AUTH_MODE_LABELS[c.authMode], note?.(c), c.id === preferredId ? '(current)' : ''].filter(Boolean).join(' · '),
      detail: c.lakebaseType === 'provisioned' ? `instance ${c.instanceName ?? '?'}` : (c.endpoint ?? '(no endpoint)'),
      connection: c,
    })),
    { placeHolder },
  );
  return picked?.connection;
}
