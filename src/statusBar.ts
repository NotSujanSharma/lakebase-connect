import * as vscode from 'vscode';
import { AUTH_MODE_LABELS, ConnectionConfig } from './connections';
import { LakebaseService } from './service';
import { ActiveSession } from './session';

export interface StatusInfo {
  /** The connection the active SQL file (or, without one, the last used session) runs against. */
  connection?: ConnectionConfig;
  database?: string;
  /** Its open session, if connected. */
  session?: ActiveSession;
  /** True when the file has its own connection; false when it uses the last one used. */
  bound: boolean;
  /** True when a SQL file is the active editor. */
  sqlEditor: boolean;
  running: boolean;
}

export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('lakebaseConnect.status', vscode.StatusBarAlignment.Left, 50);

  constructor(private readonly service: LakebaseService) {
    this.item.name = 'Lakebase';
    this.update({ bound: false, sqlEditor: false, running: false });
    this.item.show();
  }

  update(info: StatusInfo): void {
    const { connection, database, session } = info;
    if (!connection || !database) {
      this.item.text = info.sqlEditor ? '$(plug) Lakebase: choose connection' : '$(plug) Lakebase: not connected';
      this.item.tooltip = info.sqlEditor ? 'Choose the Lakebase connection for this file' : 'Click for Lakebase actions';
      this.item.command = info.sqlEditor ? 'lakebaseConnect.chooseConnection' : 'lakebaseConnect.statusMenu';
      return;
    }
    const icon = info.running ? '$(sync~spin)' : session ? '$(database)' : '$(debug-disconnect)';
    this.item.text = `${icon} Lakebase: ${connection.name} / ${database}`;
    this.item.command = 'lakebaseConnect.statusMenu';
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.appendMarkdown(`**${connection.name}** / ${database}\n\n`);
    if (info.sqlEditor) {
      tooltip.appendMarkdown(info.bound ? 'This file runs here.\n\n' : 'This file has no connection of its own, so it uses the last one you used.\n\n');
    }
    tooltip.appendMarkdown(`Sign-in mode: ${AUTH_MODE_LABELS[connection.authMode]}\n\n`);
    if (session) {
      const info2 = this.service.info(connection.id);
      tooltip.appendMarkdown(`Signed in as: \`${session.identity?.userName ?? 'unknown'}\`\n\n`);
      tooltip.appendMarkdown(`Postgres user: \`${session.username}\`\n\n`);
      if (info2?.pgHost) {
        tooltip.appendMarkdown(`Host: \`${info2.pgHost}\`${connection.hostAddress ? ` at \`${connection.hostAddress}\`` : ''}\n\n`);
      }
      if (info2?.credential) {
        tooltip.appendMarkdown(`Token refreshes automatically (next at ${new Date(info2.credential.refreshAt).toLocaleTimeString()})\n\n`);
      }
    } else {
      tooltip.appendMarkdown('Not connected yet: it connects when you run a query.\n\n');
    }
    tooltip.appendMarkdown(info.running ? '$(sync~spin) Query running…' : 'Click for Lakebase actions');
    this.item.tooltip = tooltip;
  }

  dispose(): void {
    this.item.dispose();
  }
}
