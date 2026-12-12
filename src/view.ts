// The "SFTP Guard" page in the Activity Bar: servers, open files, and the result
// of the last full check grouped like Source Control.
import * as vscode from 'vscode';
import * as path from 'path';
import { SyncState, STATE_LABEL } from './core/state';

export interface ViewRow { uri: vscode.Uri; rel: string; state: SyncState | 'offline' | 'checking'; }
export interface ViewServer { key: string; label: string; remotePath: string; connected: boolean; error?: string; }
export interface ViewModel {
  readonly onDidChange: vscode.Event<void>;
  servers(): ViewServer[];
  openFiles(): ViewRow[];
  scanResult(): { rows: ViewRow[]; total: number; at: number } | undefined;
  isScanning(): boolean;
}

type GroupId = 'open' | 'conflicts' | 'incoming' | 'outgoing';
type Node =
  | { kind: 'server'; s: ViewServer }
  | { kind: 'group'; id: GroupId; rows: ViewRow[] }
  | { kind: 'file'; row: ViewRow; group: GroupId }
  | { kind: 'note'; label: string; icon: string; command?: vscode.Command };

const GROUPS: { id: Exclude<GroupId, 'open'>; label: string; states: SyncState[] }[] = [
  { id: 'conflicts', label: 'Conflicts', states: ['conflict', 'unknown', 'deletedOnServer'] },
  { id: 'incoming', label: 'Changed on Server', states: ['serverNewer', 'onlyOnServer'] },
  { id: 'outgoing', label: 'Not Uploaded', states: ['localAhead', 'newLocal'] },
];

const STATE_ICON: Record<string, [string, string | undefined]> = {
  synced: ['pass', 'testing.iconPassed'],
  localAhead: ['cloud-upload', 'charts.yellow'],
  newLocal: ['new-file', 'charts.yellow'],
  serverNewer: ['cloud-download', 'charts.orange'],
  onlyOnServer: ['cloud', 'charts.orange'],
  conflict: ['error', 'errorForeground'],
  unknown: ['question', 'errorForeground'],
  deletedOnServer: ['trash', 'errorForeground'],
  offline: ['debug-disconnect', 'disabledForeground'],
  checking: ['sync~spin', undefined],
};

export class GuardTreeProvider implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private model: ViewModel) {
    model.onDidChange(() => this.emitter.fire(undefined));
  }

  /** Files that need attention, for the Activity Bar badge. */
  attentionCount(): number {
    const set = new Set<string>();
    for (const r of this.model.scanResult()?.rows ?? []) set.add(r.uri.fsPath);
    for (const r of this.model.openFiles()) if (GROUPS.some((g) => g.states.includes(r.state as SyncState))) set.add(r.uri.fsPath);
    return set.size;
  }

  getChildren(n?: Node): Node[] {
    if (n?.kind === 'group') return n.rows.map((row) => ({ kind: 'file', row, group: n.id }));
    if (n) return [];

    const servers = this.model.servers();
    if (!servers.length) return []; // shows the welcome text
    const out: Node[] = servers.map((s) => ({ kind: 'server', s }));

    const open = this.model.openFiles();
    if (open.length) out.push({ kind: 'group', id: 'open', rows: open });

    const scan = this.model.scanResult();
    if (scan) {
      for (const g of GROUPS) {
        const rows = scan.rows.filter((r) => g.states.includes(r.state as SyncState)).sort((a, b) => a.rel.localeCompare(b.rel));
        if (rows.length) out.push({ kind: 'group', id: g.id, rows });
      }
    }
    if (this.model.isScanning()) {
      out.push({ kind: 'note', label: 'Checking all files…', icon: 'sync~spin' });
    } else if (!scan) {
      out.push({ kind: 'note', label: 'Check all files against the server', icon: 'checklist', command: { command: 'sftpGuard.checkAll', title: 'Check All' } });
    } else {
      const t = new Date(scan.at).toLocaleTimeString();
      out.push(scan.rows.length
        ? { kind: 'note', label: `${scan.rows.length} of ${scan.total} files differ · checked ${t}`, icon: 'info' }
        : { kind: 'note', label: `All ${scan.total} files match the server · checked ${t}`, icon: 'pass-filled' });
    }
    return out;
  }

  getTreeItem(n: Node): vscode.TreeItem {
    switch (n.kind) {
      case 'server': {
        const it = new vscode.TreeItem(n.s.label, vscode.TreeItemCollapsibleState.None);
        it.description = n.s.error ? 'offline' : n.s.connected ? 'connected' : 'not connected';
        it.tooltip = `${n.s.label}\nRemote folder: ${n.s.remotePath}${n.s.error ? `\nError: ${n.s.error}` : ''}`;
        it.iconPath = new vscode.ThemeIcon(n.s.error ? 'debug-disconnect' : 'server',
          new vscode.ThemeColor(n.s.error ? 'errorForeground' : n.s.connected ? 'testing.iconPassed' : 'disabledForeground'));
        it.contextValue = 'server';
        return it;
      }
      case 'group': {
        const label = n.id === 'open' ? 'Open Files' : GROUPS.find((g) => g.id === n.id)!.label;
        const it = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
        it.id = `group:${n.id}`;
        it.description = String(n.rows.length);
        it.contextValue = `group-${n.id}`;
        return it;
      }
      case 'file': {
        const { row } = n;
        const it = new vscode.TreeItem(path.posix.basename(row.rel), vscode.TreeItemCollapsibleState.None);
        it.id = `${n.group}:${row.uri.fsPath}`;
        const dir = path.posix.dirname(row.rel);
        const stateText = row.state === 'offline' ? 'Offline' : row.state === 'checking' ? 'Checking…' : STATE_LABEL[row.state];
        it.description = n.group === 'open' ? `${dir === '.' ? '' : dir + ' · '}${stateText}` : dir === '.' ? '' : dir;
        it.tooltip = `${row.rel}\n${stateText}`;
        const [icon, color] = STATE_ICON[row.state];
        it.iconPath = new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
        it.resourceUri = row.uri;
        const onServer = !['newLocal', 'deletedOnServer', 'offline', 'checking'].includes(row.state);
        const onLocal = row.state !== 'onlyOnServer';
        const differs = row.state !== 'synced' && onServer && onLocal && row.state !== 'offline' && row.state !== 'checking';
        it.contextValue = ['file', onServer && 'onServer', onLocal && 'onLocal', differs && 'differs'].filter(Boolean).join(' ');
        if (differs) it.command = { command: 'sftpGuard.compare', title: 'Compare', arguments: [row.uri] };
        else if (onLocal) it.command = { command: 'vscode.open', title: 'Open', arguments: [row.uri] };
        return it;
      }
      case 'note': {
        const it = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.None);
        it.iconPath = new vscode.ThemeIcon(n.icon);
        it.command = n.command;
        return it;
      }
    }
  }
}

/** Rows of a group node, for the group's "download all" / "upload all" buttons. */
export function groupRows(n: any): ViewRow[] {
  return n && n.kind === 'group' ? n.rows : [];
}

/** Uri from whatever a command got: a Uri, a tree node, or nothing. */
export function uriFromArg(a: any): vscode.Uri | undefined {
  if (a instanceof vscode.Uri) return a;
  if (a?.kind === 'file') return a.row.uri;
  return undefined;
}

/** Git-style marks on files in the Explorer (and editor tabs). */
const DECO: Partial<Record<SyncState, { badge: string; color: string; propagate: boolean }>> = {
  serverNewer: { badge: '↓', color: 'editorWarning.foreground', propagate: true },
  conflict: { badge: '!', color: 'gitDecoration.conflictingResourceForeground', propagate: true },
  unknown: { badge: '?', color: 'gitDecoration.conflictingResourceForeground', propagate: true },
  deletedOnServer: { badge: '✕', color: 'gitDecoration.conflictingResourceForeground', propagate: true },
  localAhead: { badge: '↑', color: 'gitDecoration.addedResourceForeground', propagate: false },
  newLocal: { badge: '+', color: 'gitDecoration.addedResourceForeground', propagate: false },
};

export class GuardDecorations implements vscode.FileDecorationProvider {
  private emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;

  constructor(private stateOf: (fsPath: string) => SyncState | undefined) {}

  refresh() { this.emitter.fire(undefined); }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') return;
    if (!vscode.workspace.getConfiguration('sftpGuard').get<boolean>('explorerBadges', true)) return;
    const state = this.stateOf(uri.fsPath);
    const d = state && DECO[state];
    if (!d) return;
    const fd = new vscode.FileDecoration(d.badge, `SFTP Guard: ${STATE_LABEL[state!]}`, new vscode.ThemeColor(d.color));
    fd.propagate = d.propagate;
    return fd;
  }
}
