// The "SFTP Guard" page in the Activity Bar: servers, open files, and the result
// of the last full check grouped like Source Control.
import * as vscode from 'vscode';
import * as path from 'path';
import { SyncState, STATE_LABEL } from './core/state';

export interface ViewRow { uri: vscode.Uri; rel: string; state: SyncState | 'offline' | 'checking'; /** server file size, when known */ size?: number; }

/** 1536 -> "1.5 KB", 314572800 -> "300 MB". */
export function formatSize(b: number): string {
  if (b < 1024) return `${b} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = b / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}
export interface ViewServer { key: string; label: string; remotePath: string; connected: boolean; error?: string; profile?: string; profiles: string[]; }
export interface ViewModel {
  readonly onDidChange: vscode.Event<void>;
  servers(): ViewServer[];
  openFiles(): ViewRow[];
  scanResult(): { rows: ViewRow[]; total: number; at: number } | undefined;
  isScanning(): boolean;
}

type GroupId = 'conflicts' | 'incoming' | 'unknown' | 'outgoing';
type Node =
  | { kind: 'summary' }
  | { kind: 'server'; s: ViewServer }
  | { kind: 'group'; id: GroupId; rows: ViewRow[] }
  | { kind: 'file'; row: ViewRow; group: GroupId }
  | { kind: 'note'; label: string; icon: string; color?: string; command?: vscode.Command };

// Order = priority. Each group says plainly what it means and what to do.
const GROUPS: { id: GroupId; label: string; hint: string; icon: string; color: string; states: SyncState[] }[] = [
  { id: 'conflicts', label: 'Both changed', hint: 'Changed by you and on the server. Compare before saving.', icon: 'error', color: 'errorForeground', states: ['conflict', 'deletedOnServer'] },
  { id: 'incoming', label: 'Teammate changed', hint: 'Newer on the server. Download before editing.', icon: 'cloud-download', color: 'editorWarning.foreground', states: ['serverNewer', 'onlyOnServer'] },
  { id: 'unknown', label: 'Different', hint: "Different from the server, and it's not known which is newer. Compare to decide.", icon: 'question', color: 'editorWarning.foreground', states: ['unknown'] },
  { id: 'outgoing', label: 'Your changes', hint: 'Edited by you, not uploaded yet.', icon: 'cloud-upload', color: 'testing.iconPassed', states: ['localAhead', 'newLocal'] },
];

const ROW_TEXT: Partial<Record<SyncState, string>> = {
  conflict: 'changed on both sides',
  deletedOnServer: 'deleted on server',
  serverNewer: 'newer on server',
  onlyOnServer: 'new on server',
  unknown: 'different',
  localAhead: 'edited by you',
  newLocal: 'new file',
};

const STATE_ICON: Record<string, [string, string | undefined]> = {
  synced: ['pass', 'testing.iconPassed'],
  localAhead: ['arrow-up', 'testing.iconPassed'],
  newLocal: ['add', 'testing.iconPassed'],
  serverNewer: ['arrow-down', 'editorWarning.foreground'],
  onlyOnServer: ['arrow-down', 'editorWarning.foreground'],
  conflict: ['error', 'errorForeground'],
  unknown: ['question', 'editorWarning.foreground'],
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

  /** Out-of-sync rows: last full check plus anything found since (open files). */
  private rows(): ViewRow[] {
    const map = new Map<string, ViewRow>();
    for (const r of this.model.scanResult()?.rows ?? []) map.set(r.uri.fsPath, r);
    for (const r of this.model.openFiles()) {
      if (GROUPS.some((g) => g.states.includes(r.state as SyncState))) map.set(r.uri.fsPath, r);
      else if (r.state === 'synced') map.delete(r.uri.fsPath);
    }
    return [...map.values()];
  }

  /** Files that need attention, for the Activity Bar badge (your own un-uploaded edits don't count). */
  attentionCount(): number {
    return this.rows().filter((r) => !['localAhead', 'newLocal'].includes(r.state)).length;
  }

  getChildren(n?: Node): Node[] {
    if (n?.kind === 'group') return n.rows.map((row) => ({ kind: 'file', row, group: n.id }));
    if (n) return [];

    const servers = this.model.servers();
    if (!servers.length) return []; // shows the welcome text
    const out: Node[] = [{ kind: 'summary' }];
    const rows = this.rows();
    for (const g of GROUPS) {
      const gr = rows.filter((r) => g.states.includes(r.state as SyncState)).sort((a, b) => a.rel.localeCompare(b.rel));
      if (gr.length) out.push({ kind: 'group', id: g.id, rows: gr });
    }
    for (const s of servers) out.push({ kind: 'server', s });
    return out;
  }

  getTreeItem(n: Node): vscode.TreeItem {
    switch (n.kind) {
      case 'summary': {
        const scan = this.model.scanResult();
        const offline = this.model.servers().some((s) => s.error);
        const rows = this.rows();
        const urgent = rows.filter((r) => !['localAhead', 'newLocal'].includes(r.state)).length;
        const mine = rows.length - urgent;
        let label: string, icon: string, color: string | undefined, desc = '';
        if (this.model.isScanning() && !scan) { label = 'Checking all files…'; icon = 'sync~spin'; }
        else if (offline) { label = "Can't reach the server"; icon = 'debug-disconnect'; color = 'errorForeground'; desc = ''; }
        else if (!scan) { label = 'Not checked yet'; icon = 'circle-large-outline'; desc = ''; }
        else if (urgent) { label = `${urgent} file${urgent > 1 ? 's' : ''} need${urgent > 1 ? '' : 's'} attention`; icon = 'warning'; color = 'editorWarning.foreground'; desc = ''; }
        else if (mine) { label = `${mine} change${mine > 1 ? 's' : ''} of yours to upload`; icon = 'cloud-upload'; color = 'testing.iconPassed'; desc = ''; }
        else { label = `All ${scan.total} files in sync`; icon = 'pass-filled'; color = 'testing.iconPassed'; }
        const it = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
        it.description = desc;
        it.iconPath = new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
        it.tooltip = scan ? `Last full check: ${new Date(scan.at).toLocaleTimeString()} (${scan.total} files)` : 'No full check yet';
        if (!scan || offline) it.command = { command: 'sftpGuard.checkAll', title: 'Check all' };
        return it;
      }
      case 'server': {
        const scan = this.model.scanResult();
        const it = new vscode.TreeItem(n.s.label, vscode.TreeItemCollapsibleState.None);
        const state = n.s.error ? 'offline' : n.s.connected ? 'connected' : 'not connected';
        it.description = scan ? `${state}, checked ${new Date(scan.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : state;
        it.tooltip = `${n.s.label}\nRemote folder: ${n.s.remotePath}${n.s.error ? `\nError: ${n.s.error}` : ''}`;
        it.iconPath = new vscode.ThemeIcon(n.s.error ? 'debug-disconnect' : 'server',
          new vscode.ThemeColor(n.s.error ? 'errorForeground' : 'disabledForeground'));
        it.contextValue = 'server';
        if (n.s.profiles.length) {
          it.label = `${n.s.label} · ${n.s.profile ?? 'no profile'}`;
          it.tooltip += `\n\nProfile: ${n.s.profile ?? 'none'} (click to switch: ${n.s.profiles.join(', ')})`;
          it.command = { command: 'sftpGuard.switchProfile', title: 'Switch profile' };
        }
        return it;
      }
      case 'group': {
        const g = GROUPS.find((x) => x.id === n.id)!;
        const it = new vscode.TreeItem(g.label, vscode.TreeItemCollapsibleState.Expanded);
        it.id = `group:${n.id}`;
        it.description = String(n.rows.length);
        // Groups that can be downloaded: show how much "Download all" would bring down.
        if (n.id === 'incoming' || n.id === 'unknown' || n.id === 'conflicts') {
          const sized = n.rows.filter((r) => r.size !== undefined);
          const bytes = sized.reduce((a, r) => a + (r.size ?? 0), 0);
          if (sized.length && bytes > 0) {
            it.description += ` · ${formatSize(bytes)}`;
            it.tooltip = `${g.hint}\n\nDownload all: ${formatSize(bytes)} from the server${sized.length < n.rows.length ? ' (size of some files unknown)' : ''}.`;
          }
        }
        it.tooltip = g.hint;
        it.iconPath = new vscode.ThemeIcon(g.icon, new vscode.ThemeColor(g.color));
        it.contextValue = `group-${n.id}`;
        return it;
      }
      case 'file': {
        const { row } = n;
        const it = new vscode.TreeItem(path.posix.basename(row.rel), vscode.TreeItemCollapsibleState.None);
        it.id = `${n.group}:${row.uri.fsPath}`;
        const dir = path.posix.dirname(row.rel);
        const what = ROW_TEXT[row.state as SyncState] ?? '';
        it.description = dir === '.' ? '' : dir;
        const stateText = row.state === 'offline' ? 'Offline' : row.state === 'checking' ? 'Checking…' : STATE_LABEL[row.state];
        it.tooltip = `${row.rel}\n${what ? what[0].toUpperCase() + what.slice(1) : stateText}`;
        const [icon, color] = STATE_ICON[row.state];
        it.iconPath = new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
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
        it.iconPath = new vscode.ThemeIcon(n.icon, n.color ? new vscode.ThemeColor(n.color) : undefined);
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
  if (a?.uri instanceof vscode.Uri) return a.uri;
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

  constructor(private stateOf: (fsPath: string) => SyncState | undefined, private isProtected: (fsPath: string) => boolean = () => false,
    private editorOf: (fsPath: string) => string | undefined = () => undefined) {}

  refresh() { this.emitter.fire(undefined); }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') return;
    if (!vscode.workspace.getConfiguration('sftpGuard').get<boolean>('explorerBadges', true)) return;
    if (this.isProtected(uri.fsPath)) {
      return new vscode.FileDecoration('⊘', 'SFTP Guard: ignored (not checked, not uploaded)', new vscode.ThemeColor('disabledForeground'));
    }
    const who = this.editorOf(uri.fsPath);
    if (who) return new vscode.FileDecoration('✎', `SFTP Guard: ${who} is editing this right now`, new vscode.ThemeColor('editorWarning.foreground'));
    const state = this.stateOf(uri.fsPath);
    const d = state && DECO[state];
    if (!d) return;
    const fd = new vscode.FileDecoration(d.badge, `SFTP Guard: ${STATE_LABEL[state!]}`, new vscode.ThemeColor(d.color));
    fd.propagate = d.propagate;
    return fd;
  }
}
