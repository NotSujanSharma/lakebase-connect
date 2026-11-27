import * as vscode from 'vscode';
import { AUTH_MODE_LABELS } from './connections';
import { LakebaseService } from './service';
import { ActiveSession } from './session';

export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('lakebaseConnect.status', vscode.StatusBarAlignment.Left, 50);

  constructor(private readonly service: LakebaseService) {
    this.item.name = 'Lakebase';
    this.item.command = 'lakebaseConnect.statusMenu';
    this.update(undefined);
    this.item.show();
  }

  update(session: ActiveSession | undefined, running = false): void {
    if (!session) {
      this.item.text = '$(plug) Lakebase: not connected';
      this.item.tooltip = 'Click to connect to Lakebase';
      return;
    }
    this.item.text = `${running ? '$(sync~spin)' : '$(database)'} Lakebase: ${session.connection.name} / ${session.database}`;
    const info = this.service.info(session.connection.id);
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.appendMarkdown(`**${session.connection.name}** / ${session.database}\n\n`);
    tooltip.appendMarkdown(`Signed in as: \`${session.identity?.userName ?? 'unknown'}\`\n\n`);
    tooltip.appendMarkdown(`Postgres user: \`${session.username}\`\n\n`);
    tooltip.appendMarkdown(`Sign-in mode: ${AUTH_MODE_LABELS[session.connection.authMode]}\n\n`);
    if (info?.pgHost) {
      tooltip.appendMarkdown(`Host: \`${info.pgHost}\`\n\n`);
    }
    if (info?.credential) {
      tooltip.appendMarkdown(`Token refreshes automatically (next at ${new Date(info.credential.refreshAt).toLocaleTimeString()})\n\n`);
    }
    tooltip.appendMarkdown(running ? '$(sync~spin) Query running…' : 'Click for Lakebase actions');
    this.item.tooltip = tooltip;
  }

  dispose(): void {
    this.item.dispose();
  }
}
