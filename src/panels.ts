// Extra sections of the SFTP Guard page: "Team Changes" (shared changelog on the
// server) and "Backups" (local version history).
import * as vscode from 'vscode';
import * as path from 'path';
import { ChangeEntry, timeAgo } from './core/changelog';

export interface TeamRow extends ChangeEntry { uri?: vscode.Uri; mine: boolean; }
export interface HistoryRow { id: string; rel: string; action: string; time: number; who: string; size: number; note?: string; }

const BACKUP_LABEL: Record<string, [string, string]> = {
  'uploaded': ['Uploaded', 'cloud-upload'],
  'downloaded': ['Downloaded', 'cloud-download'],
  'server-replaced': ['Server copy before overwrite', 'server'],
  'local-replaced': ['Your copy before download', 'file'],
  'restored-over': ['Your copy before restore', 'history'],
};

abstract class ListProvider<T> implements vscode.TreeDataProvider<T> {
  protected emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh() { this.emitter.fire(); }
  abstract getChildren(): T[];
  abstract getTreeItem(t: T): vscode.TreeItem;
}

export class TeamChangesProvider extends ListProvider<TeamRow> {
  constructor(private rows: () => TeamRow[]) { super(); }

  getChildren(): TeamRow[] { return this.rows(); }

  getTreeItem(r: TeamRow): vscode.TreeItem {
    const it = new vscode.TreeItem(path.posix.basename(r.rel), vscode.TreeItemCollapsibleState.None);
    const stats = r.added !== undefined ? ` · +${r.added} −${r.removed}` : '';
    it.description = `${r.mine ? 'You' : r.who}${stats} · ${timeAgo(r.time)}`;
    const verb = r.prevHash === null ? 'added' : r.action === 'overwrote' ? 'overwrote (uploaded over a newer server version)' : 'changed';
    it.tooltip = new vscode.MarkdownString(
      `**${r.who}** ${verb} \`${r.rel}\`\n\n${new Date(r.time).toLocaleString()} · ${r.machine}${r.added !== undefined ? `\n\n+${r.added} / −${r.removed} lines` : ''}`);
    it.iconPath = new vscode.ThemeIcon(
      r.action === 'overwrote' ? 'warning' : r.prevHash === null ? 'new-file' : 'edit',
      new vscode.ThemeColor(r.action === 'overwrote' ? 'editorWarning.foreground' : r.mine ? 'disabledForeground' : 'charts.blue'));
    it.contextValue = 'teamChange';
    if (r.uri) {

      it.command = { command: 'sftpGuard.compare', title: 'Compare with server', arguments: [r.uri] };
    }
    return it;
  }
}

export class BackupsProvider extends ListProvider<HistoryRow> {
  constructor(private rows: () => HistoryRow[]) { super(); }

  getChildren(): HistoryRow[] { return this.rows(); }

  getTreeItem(r: HistoryRow): vscode.TreeItem {
    const it = new vscode.TreeItem(path.posix.basename(r.rel), vscode.TreeItemCollapsibleState.None);
    const [label, icon] = BACKUP_LABEL[r.action] ?? [r.action, 'history'];
    it.description = `${label} · ${timeAgo(r.time)}`;
    it.tooltip = `${r.rel}\n${label}${r.note ? ` (${r.note})` : ''}\n${new Date(r.time).toLocaleString()} · ${r.who}\n${r.size} bytes\n\nClick to compare with the current file.`;
    it.iconPath = new vscode.ThemeIcon(icon);
    it.contextValue = 'backup';
    it.command = { command: 'sftpGuard.backup.compare', title: 'Compare', arguments: [r.id] };
    return it;
  }
}
