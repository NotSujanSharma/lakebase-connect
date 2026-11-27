import * as vscode from 'vscode';
import { redact } from './redact';

/** The "Lakebase" output channel. Everything written here goes through redact(). */
export class Log implements vscode.Disposable {
  private readonly channel = vscode.window.createOutputChannel('Lakebase');

  line(text = ''): void {
    this.channel.appendLine(redact(text));
  }

  info(text: string): void {
    this.line(`[${new Date().toLocaleTimeString()}] ${text}`);
  }

  show(preserveFocus = true): void {
    this.channel.show(preserveFocus);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
