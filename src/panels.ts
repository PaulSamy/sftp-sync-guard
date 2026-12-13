// Extra sections of the SFTP Guard page: "Team Changes" (shared changelog on the
// server) and "Backups" (local version history).
import * as vscode from 'vscode';
import * as path from 'path';
import { ChangeEntry, timeAgo, groupByDay } from './core/changelog';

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

/** A day in the Backups view; its children are that day's backed-up versions. */
export interface BackupDay { kind: 'day'; key: string; label: string; rows: HistoryRow[] }
type BackupNode = BackupDay | HistoryRow;

export class BackupsProvider implements vscode.TreeDataProvider<BackupNode> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh() { this.emitter.fire(); }

  constructor(private rows: () => HistoryRow[]) {}

  getChildren(n?: BackupNode): BackupNode[] {
    if (n && 'kind' in n) return n.rows;
    if (n) return [];
    return groupByDay(this.rows()).map((g) => ({ kind: 'day' as const, key: g.key, label: g.label, rows: g.items }));
  }

  getTreeItem(n: BackupNode): vscode.TreeItem {
    if ('kind' in n) {
      const it = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.Collapsed);
      it.id = 'day-' + n.key; // keeps a day open or closed across refreshes
      const files = new Set(n.rows.map((r) => r.rel)).size;
      it.description = `${files} file${files === 1 ? '' : 's'}${n.rows.length > files ? ` · ${n.rows.length} versions` : ''}`;
      it.tooltip = new Date(n.rows[0].time).toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      it.iconPath = new vscode.ThemeIcon('calendar');
      it.contextValue = 'backupDay';
      return it;
    }
    const r = n;
    const it = new vscode.TreeItem(path.posix.basename(r.rel), vscode.TreeItemCollapsibleState.None);
    const [label, icon] = BACKUP_LABEL[r.action] ?? [r.action, 'history'];
    const dir = path.posix.dirname(r.rel);
    it.description = `${new Date(r.time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} · ${label}${dir !== '.' ? ` · ${dir}` : ''}`;
    it.tooltip = `${r.rel}\n${label}${r.note ? ` (${r.note})` : ''}\n${new Date(r.time).toLocaleString()} · ${r.who}\n${r.size} bytes\n\nClick to compare with the current file.`;
    it.iconPath = new vscode.ThemeIcon(icon);
    it.contextValue = 'backup';
    it.command = { command: 'sftpGuard.backup.compare', title: 'Compare', arguments: [r.id] };
    return it;
  }
}
