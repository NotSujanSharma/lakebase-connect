import { execFile } from 'node:child_process';
import * as vscode from 'vscode';
import { registerAi } from './ai/register';
import { CliResult, MicrosoftSession } from './auth/types';
import { Controller } from './commands';
import { ConnectionStore } from './connections';
import { Log } from './log';
import { LakebaseService } from './service';
import { readSettings } from './settings';
import { StatusBar } from './statusBar';
import { ConnectionsTree } from './views/connectionsTree';
import { ResultsView } from './views/resultsView';

let controller: Controller | undefined;
let service: LakebaseService | undefined;

async function getMicrosoftSession(scopes: string[], interactive: boolean): Promise<MicrosoftSession> {
  const session = interactive
    ? await vscode.authentication.getSession('microsoft', scopes, { createIfNone: true })
    : await vscode.authentication.getSession('microsoft', scopes, { silent: true });
  if (!session) {
    throw new Error('Not signed in to Microsoft in VS Code. Run "Lakebase: Connect" to sign in.');
  }
  return { accessToken: session.accessToken, accountLabel: session.account.label };
}

function runCli(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout: 60_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(err, { stdout, stderr }));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

/** Only under extension tests (--extensionTestsPath): lets UI tests add sample connections. */
export interface TestApi {
  store: ConnectionStore;
}

export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const log = new Log();
  const store = new ConnectionStore(context.globalState, context.secrets);
  service = new LakebaseService({
    store,
    settings: () => {
      const s = readSettings();
      return { tls: s.tls, databricksCliPath: s.databricksCliPath };
    },
    getMicrosoftSession,
    runCli,
    log: (line) => log.info(line),
    onCredentialRefreshed: (id) => void controller?.onCredentialRefreshed(id),
  });
  const statusBar = new StatusBar(service);
  controller = new Controller(context, store, service, log, statusBar);
  const tree = new ConnectionsTree({
    store,
    service,
    active: () => controller?.activeSession,
    allowedConnections: () => readSettings().ai.allowedConnections,
  });
  const results = new ResultsView(context.extensionUri, {
    copyCsv: (index) => void controller?.copyResultCsvAt(index),
    cancel: () => void vscode.commands.executeCommand('lakebaseConnect.cancelQuery'),
  });
  context.subscriptions.push(
    tree,
    results,
    vscode.window.createTreeView('lakebaseConnect.connections', { treeDataProvider: tree, showCollapseAll: true }),
    vscode.window.registerWebviewViewProvider(ResultsView.viewId, results, { webviewOptions: { retainContextWhenHidden: true } }),
  );
  controller.attachViews(tree, results);
  controller.register();
  controller.setAiRegistration(registerAi(context, controller.aiContext(), () => readSettings().mcpEnabled));
  context.subscriptions.push(log, statusBar);
  return context.extensionMode === vscode.ExtensionMode.Test ? { store } : undefined;
}

export async function deactivate(): Promise<void> {
  await controller?.dispose();
  await service?.dispose();
}
