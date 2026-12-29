import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as jsonc from 'jsonc-parser';
import ignore from 'ignore';
import { isProtected } from './core/config';
import { SftpConfig, parseSftpJson, configForFile, relPath, isIgnored, remotePathFor, windowsNameProblem, neverUpload } from './core/config';
import { RemoteClient, shQuote, Credentials, hashLocalTree } from './core/remote';
import { Updater } from './updater';
import { SyncProgress } from './progressPanel';
import { formatSize } from './view';
import { KeyedQueue } from './core/queue';
import { ChangeEntry, parseChangelog, lineStats, renderChangelog } from './core/changelog';
import { TeamChangesProvider, BackupsProvider, TeamRow, HistoryRow } from './panels';
import { execFileSync } from 'child_process';
import { fastScan, loadCache, saveCache, ScanCache, ScanProgress } from './core/fastscan';
import { BackupStore, BackupAction, BackupEntry, projectFolderName } from './core/backup';
import { GuardDecorations, GuardTreeProvider, ViewModel, ViewRow, ViewServer, groupRows, uriFromArg } from './view';
import { SyncState, classify, isBlocking, uploadIsSafe, sha256, STATE_LABEL } from './core/state';

const READONLY_ON = 'workbench.action.files.setActiveEditorReadonlyInSession';
const READONLY_RESET = 'workbench.action.files.resetActiveEditorReadonlyInSession';

interface FileInfo {
  state: SyncState | 'offline' | 'checking';
  local?: string | null;
  remote?: string | null;
  checkedAt: number;
  error?: string;
}

interface Target {
  cfg: SftpConfig; rel: string; remotePath: string;
  /** Connection to use (a pooled one during parallel transfers); default: the server's main connection. */
  via?: RemoteClient;
}
type Row = { t: Target; state: SyncState; uri: vscode.Uri; rel: string; size?: number };
/** A running check's progress page (may be attached later) and what it knows so far. */
type ScanPage = { p?: SyncProgress; last?: ScanProgress; stop?: AbortController };

let guard: Guard | undefined;

export function activate(context: vscode.ExtensionContext) {
  guard = new Guard(context);
  context.subscriptions.push(guard);
  const updater = new Updater(context, (m) => guard?.logLine(m));
  context.subscriptions.push(...updater.register());
  setTimeout(() => updater.autoCheck(true), 10000); // every start
  const updTimer = setInterval(() => updater.autoCheck(), 60 * 60 * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(updTimer) });
}

export function deactivate() {
  const flushed = guard?.flushBases();
  guard?.dispose();
  return flushed;
}

/**
 * Result of a full check: the out-of-sync rows, looked up by path in O(1). Rows removed after a
 * download are dropped from the list the next time it is read (one pass, not one per file).
 */
class ScanResult {
  private list: Row[];
  private byPath = new Map<string, Row>();
  private dirty = false;
  readonly at = Date.now();

  constructor(rows: Row[], readonly total: number, readonly badNames: string[]) {
    this.list = rows;
    for (const r of rows) this.byPath.set(r.uri.fsPath, r);
  }

  get rows(): Row[] {
    if (this.dirty) { this.list = this.list.filter((r) => this.byPath.get(r.uri.fsPath) === r); this.dirty = false; }
    return this.list;
  }

  get(fsPath: string): Row | undefined { return this.byPath.get(fsPath); }

  remove(fsPath: string) { if (this.byPath.delete(fsPath)) this.dirty = true; }

  add(r: Row) {
    if (this.byPath.has(r.uri.fsPath)) this.remove(r.uri.fsPath);
    this.byPath.set(r.uri.fsPath, r);
    this.list.push(r);
  }
}

/** An "editing" signal counts for this long (they're re-sent every 20 s while editing). */
const EDIT_FRESH = 60000;

class Guard implements vscode.Disposable, ViewModel {
  private out = vscode.window.createOutputChannel('SFTP Guard');
  private status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private configs = new Map<string, SftpConfig[]>(); // workspace folder fsPath -> configs
  private clients = new Map<string, RemoteClient>();
  private creds = new Map<string, Credentials>();
  private info = new Map<string, FileInfo>();
  private inflight = new Map<string, Promise<FileInfo | undefined>>();
  private bypass = new Set<string>();      // files the user chose to edit/overwrite anyway
  private readonlySet = new Set<string>(); // files we made read-only
  private prompted = new Map<string, string>();
  /** Per-file queue: uploads and downloads of the same file never overlap. */
  private fileQueue = new KeyedQueue();
  /** The one Download all / Upload all allowed to run at a time. */
  private bulk?: { label: string; done: Promise<void> };
  /** Stop handles for the running bulk transfer and full check ("SFTP Guard: Stop"). */
  private bulkStop?: AbortController;
  private scanStop?: AbortController;
  private suppressSave = new Set<string>();
  private disposables: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;
  private scanTimer?: NodeJS.Timeout;
  private backups = new Map<string, BackupStore>();
  private scanCaches = new Map<string, ScanCache>();
  private team = new Map<string, ChangeEntry[]>();   // cfg.key -> changelog entries
  private teamProvider = new TeamChangesProvider(() => this.teamRows());
  private backupProvider = new BackupsProvider(() => this.history());
  private teamView = vscode.window.createTreeView('sftpGuard.team', { treeDataProvider: this.teamProvider });
  private backupView = vscode.window.createTreeView('sftpGuard.backups', { treeDataProvider: this.backupProvider });
  private nameCache?: string;
  private unseen: ChangeEntry[] = [];   // teammate uploads not looked at yet
  private teamStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  private liveStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 48);
  private liveWatcher?: vscode.FileSystemWatcher;
  private liveTimers = new Map<string, NodeJS.Timeout>();
  private liveQueue = new Map<string, vscode.Uri>();
  private liveRunning = 0;
  private liveTails = new Map<string, AbortController>();
  private liveKickTimer?: NodeJS.Timeout;
  private liveWarned = new Set<string>();
  private teamAgain = false;
  /** Who is editing which file right now (from their "editing" signals), by cfg.key|rel. */
  private editing = new Map<string, { who: string; machine: string; time: number }>();
  private editSent = new Map<string, number>();
  private editWarned = new Map<string, number>();
  private editStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 47);
  private editSweep?: NodeJS.Timeout;
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private scan?: ScanResult;
  private fireTimer?: NodeJS.Timeout;
  private pendingBase = new Map<string, string | undefined>();
  private baseTimer?: NodeJS.Timeout;
  private baseSaving: Promise<unknown> = Promise.resolve();
  private scanning?: Promise<void>;
  /** The running check's progress page (filled in later if someone asks to see it). */
  private scanPage?: ScanPage;
  private serverErr = new Map<string, string>();
  private tree: GuardTreeProvider;
  private view: vscode.TreeView<any>;
  private deco = new GuardDecorations((p) => this.stateOf(p), (p) => {
    const cfg = configForFile(this.allConfigs(), p);
    if (!cfg) return false;
    const rel = relPath(cfg, p);
    return isProtected(cfg, rel) || isProtected(cfg, rel + '/');
  }, (p) => this.editorOf(p)?.who);

  constructor(private ctx: vscode.ExtensionContext) {
    this.status.command = 'sftpGuard.showActions';
    this.tree = new GuardTreeProvider(this);
    this.view = vscode.window.createTreeView('sftpGuard.status', { treeDataProvider: this.tree, canSelectMany: true });
    this.loadConfigs();
    this.registerCommands();

    const gw = vscode.workspace.createFileSystemWatcher('**/.gitignore');
    gw.onDidChange(() => this.reload()); gw.onDidCreate(() => this.reload()); gw.onDidDelete(() => this.reload());
    this.disposables.push(gw);
    const w = vscode.workspace.createFileSystemWatcher('**/.vscode/sftp.json');
    w.onDidChange(() => this.reload()); w.onDidCreate(() => this.reload()); w.onDidDelete(() => this.reload());
    this.disposables.push(w,
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reload()),
      vscode.window.onDidChangeActiveTextEditor((e) => this.onActiveEditor(e)),
      vscode.window.onDidChangeWindowState((s) => { if (s.focused) { this.checkVisible(); this.refreshTeam(true, true); } }),
      vscode.workspace.onWillSaveTextDocument((e) => this.onWillSave(e)),
      vscode.workspace.onDidSaveTextDocument((d) => this.onDidSave(d)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('sftpGuard')) return;
        if (['profile', 'ignore', 'neverUpload', 'respectGitignore'].some((k) => e.affectsConfiguration('sftpGuard.' + k))) this.reload();
        if (e.affectsConfiguration('sftpGuard.yourName')) { this.nameCache = undefined; this.teamProvider.refresh(); }
        if (e.affectsConfiguration('sftpGuard.liveSync') || e.affectsConfiguration('sftpGuard.enabled')) this.applyLiveSync();
        this.restartPolling();
      }),
      vscode.workspace.onDidCloseTextDocument(() => this.fire()),
      this.view.onDidChangeVisibility((e) => { if (e.visible && !this.scan && !this.scanning && this.allConfigs().length) this.checkAll(false, false, true); }),
      this.view, this.changed,
      vscode.window.registerFileDecorationProvider(this.deco),
      this.teamView, this.backupView,
      this.teamView.onDidChangeVisibility((e) => { if (e.visible) { this.refreshTeam(false); this.clearTeamAlert(); } }),
      this.teamStatus, this.editStatus,
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (!e.contentChanges.length || !e.document.isDirty || !this.settings.liveSync) return;
        const t = this.target(e.document.uri);
        if (t) this.sendEditing(t);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('sftpGuard.explorerBadges') && this.deco.refresh()),
    );
    this.fire();
    this.restartPolling();
    this.applyLiveSync();
    if (this.settings.enabled && this.settings.scanOnStartup && this.allConfigs().length) setTimeout(() => this.checkAll(false, false, true), 3000); // first check: show its progress
    setTimeout(() => this.pruneBackups(), 15000);
    setTimeout(() => this.refreshTeam(true), 4000);
    this.warnAboutSftpUploadOnSave();
    setTimeout(() => this.askNameOnce(), 6000);
    this.onActiveEditor(vscode.window.activeTextEditor);
  }

  // ---------------------------------------------------------------- config

  private get settings() {
    const c = vscode.workspace.getConfiguration('sftpGuard');
    return {
      enabled: c.get<boolean>('enabled', true),
      uploadOnSave: c.get<boolean>('uploadOnSave', true),
      pollInterval: c.get<number>('pollInterval', 20),
      liveSync: c.get<boolean>('liveSync', false),
      liveSyncDelay: c.get<number>('liveSyncDelay', 1500),
      ignoreLineEndings: c.get<boolean>('ignoreLineEndings', false),
      scanPrune: c.get<string[]>('scanPrune', ['.git', 'node_modules']),
      scanOnStartup: c.get<boolean>('scanOnStartup', true),
      scanInterval: c.get<number>('scanInterval', 10),
      profile: c.get<string>('profile', ''),
      ignore: c.get<string[]>('ignore', []),
      neverUpload: c.get<string[]>('neverUpload', []),
      respectGitignore: c.get<boolean>('respectGitignore', true),
      deepCheckHours: c.get<number>('deepCheckHours', 24),
      progressPage: c.get<boolean>('progressPage', true),
      parallelConnections: Math.min(8, Math.max(1, c.get<number>('parallelConnections', 4))),
      batchDownloads: c.get<boolean>('batchDownloads', true),
      backupEnabled: c.get<boolean>('backup.enabled', true),
      changelogEnabled: c.get<boolean>('changelog.enabled', true),
      changelogFile: c.get<string>('changelog.remoteFile', ''),
      notifyTeam: c.get<boolean>('changelog.notify', true),
      yourName: c.get<string>('yourName', ''),
      backupFolder: c.get<string>('backup.folder', ''),
      backupMaxGB: c.get<number>('backup.maxSizeGB', 5),
      backupMaxDays: c.get<number>('backup.maxAgeDays', 30),
    };
  }

  private loadConfigs() {
    this.configs.clear();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const file = path.join(folder.uri.fsPath, '.vscode', 'sftp.json');
      if (!fs.existsSync(file)) continue;
      try {
        const cfgs = parseSftpJson(fs.readFileSync(file, 'utf8'), folder.uri.fsPath, this.settings.profile || undefined, { ignore: this.settings.ignore, neverUpload: this.settings.neverUpload, gitignore: this.settings.respectGitignore })
          .filter((c) => {
            if (c.protocol !== 'sftp') this.log(`Skipping ${c.name ?? c.host}: protocol "${c.protocol}" not supported (SFTP only).`);
            return c.protocol === 'sftp';
          });
        this.configs.set(folder.uri.fsPath, cfgs);
        for (const c of cfgs) this.log(`Loaded ${c.key}  (local: ${c.contextAbs})`);
      } catch (e: any) {
        this.log(`Error reading ${file}: ${e.message}`);
      }
    }
  }

  private reload() {
    const hadScan = !!this.scan;
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
    this.info.clear();
    this.prompted.clear();
    this.serverErr.clear();
    this.backups.clear();
    this.team.clear();
    this.scanCaches.clear();
    this.scan = undefined;
    this.loadConfigs();
    this.fire();
    this.checkVisible();
    // e.g. after Ignore: refresh the panel right away instead of leaving it empty until the next check
    if (hadScan) this.checkAll(false).catch(() => { /* shown in the panel */ });
  }

  private allConfigs(): SftpConfig[] {
    return [...this.configs.values()].flat();
  }

  private target(uri: vscode.Uri): Target | undefined {
    if (uri.scheme !== 'file') return;
    const cfg = configForFile(this.allConfigs(), uri.fsPath);
    if (!cfg) return;
    const rel = relPath(cfg, uri.fsPath);
    if (isIgnored(cfg, rel)) return;
    return { cfg, rel, remotePath: remotePathFor(cfg, rel) };
  }

  /** The connection a transfer should use. */
  private rc(t: Target): RemoteClient { return t.via ?? this.client(t.cfg); }

  /**
   * Connection number `w` for parallel transfers: 0 is the main one, the others are extra
   * connections with the same login (no new password prompt). If the server refuses an extra
   * connection, that worker shares the main one.
   */
  private async pooled(cfg: SftpConfig, w: number, pools: Map<string, RemoteClient[]>): Promise<RemoteClient> {
    let list = pools.get(cfg.key);
    if (!list) pools.set(cfg.key, (list = [this.client(cfg)]));
    if (w === 0) return list[0];
    if (!list[w]) {
      const c = new RemoteClient(cfg, () => this.askCreds(cfg), (m) => this.log(m));
      try { await c.connect(); list[w] = c; } catch (e: any) {
        this.log(`Extra connection ${w + 1} refused (${e.message}); sharing the main one.`);
        list[w] = list[0];
      }
    }
    return list[w];
  }

  private client(cfg: SftpConfig): RemoteClient {
    let c = this.clients.get(cfg.key);
    if (!c) {
      c = new RemoteClient(cfg, () => this.askCreds(cfg), (m) => this.log(m));
      this.clients.set(cfg.key, c);
    }
    return c;
  }

  private async askCreds(cfg: SftpConfig): Promise<Credentials> {
    const cached = this.creds.get(cfg.key);
    if (cached) return cached;
    const creds: Credentials = {};
    if (cfg.privateKeyPath && cfg.passphrase === true) {
      creds.passphrase = await vscode.window.showInputBox({ prompt: `Passphrase for ${cfg.privateKeyPath}`, password: true, ignoreFocusOut: true });
    } else if (!cfg.password && !cfg.privateKeyPath && !cfg.agent) {
      creds.password = await vscode.window.showInputBox({ prompt: `SFTP Guard: password for ${cfg.username}@${cfg.host}`, password: true, ignoreFocusOut: true });
      if (creds.password === undefined) throw new Error('No password entered');
    }
    this.creds.set(cfg.key, creds);
    return creds;
  }

  // base hash = server hash when this machine last downloaded/uploaded the file
  private baseKey(t: Target) { return `base:${t.cfg.key}|${t.rel}`; }
  private getBase(t: Target): string | undefined {
    const k = this.baseKey(t);
    return this.pendingBase.has(k) ? this.pendingBase.get(k) : this.ctx.workspaceState.get<string>(k);
  }

  /**
   * Record the last synced hash. Kept in memory at once and saved to VS Code's storage in one go
   * every half second: each save sends the whole storage between processes, so saving per file
   * made a 10,000-file download crawl.
   */
  private setBase(t: Target, h: string | null | undefined): Promise<void> {
    this.pendingBase.set(this.baseKey(t), h ?? undefined);
    if (!this.baseTimer) this.baseTimer = setTimeout(() => { void this.flushBases(); }, 500);
    return Promise.resolve();
  }

  /** Save pending sync records now; resolves when these and any save already under way are done. */
  flushBases(): Promise<unknown> {
    if (this.baseTimer) { clearTimeout(this.baseTimer); this.baseTimer = undefined; }
    if (this.pendingBase.size) {
      const entries = [...this.pendingBase];
      this.pendingBase.clear();
      // all updates in one go: VS Code sends them together
      const p = Promise.all(entries.map(([k, v]) => this.ctx.workspaceState.update(k, v))).catch((e) => this.log(`Saving sync records failed: ${e.message}`));
      this.baseSaving = Promise.all([this.baseSaving, p]);
    }
    return this.baseSaving;
  }

  private localHash(fsPath: string): string | null {
    try { return sha256(fs.readFileSync(fsPath), this.settings.ignoreLineEndings); } catch { return null; }
  }

  // ---------------------------------------------------------------- checking

  async check(uri: vscode.Uri, force = false): Promise<FileInfo | undefined> {
    if (!this.settings.enabled) return;
    const t = this.target(uri);
    if (!t) return;
    const key = uri.fsPath;
    const prev = this.info.get(key);
    if (!force && prev && Date.now() - prev.checkedAt < 3000) return prev;
    const running = this.inflight.get(key);
    if (running) return running;

    const p = (async (): Promise<FileInfo> => {
      if (!prev) this.setInfo(key, { state: 'checking', checkedAt: 0 });
      try {
        const local = this.localHash(key);
        const remote = await this.client(t.cfg).hashFile(t.remotePath, this.settings.ignoreLineEndings);
        const base = this.getBase(t);
        const state = classify(local, remote, base);
        if (state === 'synced' && remote) await this.setBase(t, remote);
        this.serverErr.delete(t.cfg.key);
        const fi: FileInfo = { state, local, remote, checkedAt: Date.now() };
        this.setInfo(key, fi);
        this.log(`${t.rel}: ${state}  local=${short(local)} server=${short(remote)} base=${short(base)}`);
        return fi;
      } catch (e: any) {
        this.serverErr.set(t.cfg.key, e.message);
        const fi: FileInfo = { state: 'offline', checkedAt: Date.now(), error: e.message };
        this.setInfo(key, fi);
        this.log(`${t.rel}: check failed: ${e.message}`);
        return fi;
      }
    })();
    this.inflight.set(key, p);
    try {
      const fi = await p;
      await this.enforce(uri, fi);
      return fi;
    } finally {
      this.inflight.delete(key);
    }
  }

  private checkVisible() {
    const seen = new Set<string>();
    for (const e of vscode.window.visibleTextEditors) {
      if (seen.has(e.document.uri.fsPath)) continue;
      seen.add(e.document.uri.fsPath);
      if (this.fileQueue.busy(e.document.uri.fsPath)) continue; // being transferred right now
      this.check(e.document.uri, true);
    }
  }

  private restartPolling() {
    if (this.timer) clearInterval(this.timer);
    const s = this.settings.pollInterval;
    if (s > 0) this.timer = setInterval(() => {
      if (!this.settings.enabled || !this.allConfigs().length) return;
      if (vscode.window.state.focused) this.checkVisible();
      this.refreshTeam(true, true);
    }, s * 1000);
    if (this.scanTimer) clearInterval(this.scanTimer);
    const m = this.settings.scanInterval;
    if (m > 0) this.scanTimer = setInterval(() => this.settings.enabled && this.allConfigs().length && this.checkAll(), m * 60000);
    this.updateStatus();
  }

  private onActiveEditor(e: vscode.TextEditor | undefined) {
    this.updateStatus();
    if (e) this.check(e.document.uri);
  }

  // ---------------------------------------------------------------- blocking

  private async enforce(uri: vscode.Uri, fi: FileInfo) {
    const key = uri.fsPath;
    const active = vscode.window.activeTextEditor?.document.uri.fsPath === key;
    const block = isBlocking(fi.state as SyncState) && !this.bypass.has(key);

    if (!block) {
      this.prompted.delete(key);
      if (this.readonlySet.has(key) && active) {
        await vscode.commands.executeCommand(READONLY_RESET).then(undefined, () => {});
        this.readonlySet.delete(key);
      }
      return;
    }
    if (!active) return; // applied when the user switches to it

    if (!this.readonlySet.has(key)) {
      try {
        await vscode.commands.executeCommand(READONLY_ON);
        this.readonlySet.add(key);
      } catch (e: any) {
        this.log(`Could not make editor read-only (${e.message}); relying on the save check.`);
      }
    }

    const promptId = `${fi.state}:${fi.remote}`;
    if (this.prompted.get(key) === promptId) return;
    this.prompted.set(key, promptId);

    const name = path.basename(key);
    const why = fi.state === 'serverNewer'
      ? 'Someone uploaded a newer version to the server since you last synced it.'
      : fi.state === 'conflict'
        ? 'The file changed on the server AND locally since you last synced it.'
        : 'Your copy is different from the server and there is no record of which is newer.';
    const SYNC = 'Sync from server', DIFF = 'Compare', BYPASS = 'Edit anyway (overwrite on save)';
    const pick = await vscode.window.showWarningMessage(
      `${name} is out of sync with the server`,
      { modal: true, detail: `${why}\n\nThe editor is read-only until you sync. "Edit anyway" lets you edit and your next save will overwrite the server copy.` },
      SYNC, DIFF, BYPASS);
    if (pick === SYNC) await this.syncFromServer(uri);
    else if (pick === DIFF) await this.compare(uri);
    else if (pick === BYPASS) await this.allowEditing(uri);
  }

  private async allowEditing(uri: vscode.Uri) {
    const key = uri.fsPath;
    this.bypass.add(key);
    this.prompted.delete(key);
    if (vscode.window.activeTextEditor?.document.uri.fsPath !== key) await vscode.window.showTextDocument(uri);
    await vscode.commands.executeCommand(READONLY_RESET).then(undefined, () => {});
    this.readonlySet.delete(key);
    this.updateStatus();
    vscode.window.setStatusBarMessage(`SFTP Guard: editing ${path.basename(key)} anyway; next save overwrites the server`, 5000);
  }

  // ---------------------------------------------------------------- saving

  private onWillSave(e: vscode.TextDocumentWillSaveEvent) {
    // Only used when the SFTP extension does the uploading: we can't cancel its
    // upload, but we can at least warn before it overwrites a teammate's change.
    const s = this.settings;
    if (!s.enabled || s.uploadOnSave) return;
    const t = this.target(e.document.uri);
    if (!t || !t.cfg.uploadOnSave || this.bypass.has(e.document.uri.fsPath)) return;
    e.waitUntil((async () => {
      try {
        const remote = await this.client(t.cfg).hashFile(t.remotePath, s.ignoreLineEndings);
        const local = sha256(Buffer.from(e.document.getText(), 'utf8'), s.ignoreLineEndings);
        if (!uploadIsSafe(local, remote, this.getBase(t))) {
          vscode.window.showWarningMessage(
            `${path.basename(t.rel)}: the server copy changed since your last sync. The SFTP extension is uploading this save and will overwrite it. Turn on "sftpGuard.uploadOnSave" (and off "uploadOnSave" in sftp.json) to be asked first.`);
        }
      } catch { /* offline: nothing to warn about */ }
      return [];
    })());
  }

  private onDidSave(doc: vscode.TextDocument) {
    const s = this.settings;
    if (!s.enabled || !s.uploadOnSave) {
      this.info.delete(doc.uri.fsPath);
      setTimeout(() => this.check(doc.uri, true), 1500); // let the SFTP extension finish its upload
      return;
    }
    const key = doc.uri.fsPath;
    if (this.suppressSave.has(key)) return;
    const t = this.target(doc.uri);
    if (!t) { this.plainUpload(doc.uri); return; }
    this.fileLock(key, () => this.guardedUpload(doc.uri, t)).catch((e) => {
      this.log(`Upload of ${t.rel} failed: ${e.message}`);
      vscode.window.showErrorMessage(`SFTP Guard: upload of ${t.rel} failed: ${e.message}`);
    });
  }

  /**
   * Run `fn` once every earlier transfer of the same file has finished. Callers lock;
   * guardedUpload / writeLocal themselves don't, so nothing waits on itself.
   */
  private fileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.fileQueue.run(key, fn);
  }

  /**
   * mode: 'save' = you saved (may ask), 'bulk' = Upload all, 'auto' = Live sync (never asks:
   * anything doubtful is left for you and shown in the panel).
   */
  private async guardedUpload(uri: vscode.Uri, t: Target, force = false, mode: 'save' | 'bulk' | 'auto' = 'save') {
    const key = uri.fsPath;
    const ile = this.settings.ignoreLineEndings;
    const data = fs.readFileSync(key);
    const local = sha256(data, ile);
    this.setInfo(key, { state: 'checking', checkedAt: 0 });
    const remote = await this.rc(t).hashFile(t.remotePath, ile);
    const base = this.getBase(t);

    // An empty file over a server copy with content is almost always a tool bug (an editor or
    // sync extension that saved before the content arrived), not an edit.
    if (!data.length && remote !== null && remote !== sha256(Buffer.alloc(0), ile)) {
      if (mode !== 'save') {
        this.info.delete(key);
        await this.check(uri, true);
        throw new Error('the file is empty here but has content on the server, so it was not uploaded');
      }
      const UP = 'Upload empty file';
      const pick = await vscode.window.showWarningMessage(`${path.basename(key)} is empty. Upload it over the server copy, which has content?`, { modal: true, detail: 'An empty file is often a mistake by another tool. Your empty file stays on this PC either way.' }, UP);
      if (pick !== UP) { this.info.delete(key); await this.check(uri, true); return; }
    }

    if (!force && !this.bypass.has(key) && !uploadIsSafe(local, remote, base) && mode === 'auto') {
      this.info.delete(key);
      await this.check(uri, true);
      throw new Error('it also changed on the server, so it was not uploaded. Compare it in the SFTP Guard panel');
    }

    if (!force && !this.bypass.has(key) && !uploadIsSafe(local, remote, base)) {
      const OVERWRITE = 'Overwrite server', DIFF = 'Compare with server';
      const detail = remote === null
        ? 'The file was deleted on the server since you last synced it.'
        : base
          ? 'Someone uploaded a different version since you last synced. Uploading now would overwrite their changes.'
          : 'The server copy is different from yours and there is no record of which is newer. Uploading now would replace it.';
      const pick = await vscode.window.showWarningMessage(`Not uploaded: ${path.basename(key)} changed on the server`, { modal: true, detail: detail + '\n\nYour save is kept locally either way.' }, OVERWRITE, DIFF);
      if (pick === DIFF) await this.compare(uri);
      if (pick !== OVERWRITE) {
        this.info.delete(key);
        await this.check(uri, true);
        return;
      }
    }

    if (remote !== local) {
      const overwrote = remote !== null && remote !== base;
      const old = remote !== null ? await this.backupServerCopy(t, remote, overwrote ? 'overwritten with "Overwrite server"' : undefined) : null;
      this.refuseNeverUpload(t.cfg, t.rel);
      await this.rc(t).writeFile(t.remotePath, data);
      this.backup(t, 'uploaded', data);
      await this.recordChange(t, data, remote, old, overwrote);
      this.log(`Uploaded ${t.rel} -> ${t.remotePath}`);
      vscode.window.setStatusBarMessage(`$(cloud-upload) Uploaded ${path.basename(key)}`, 3000);
    }
    await this.setBase(t, local);
    this.bypass.delete(key);
    this.setInfo(key, { state: 'synced', local, remote: local, checkedAt: Date.now() });
    await this.enforce(uri, this.info.get(key)!);
  }

  // ---------------------------------------------------------------- actions

  private async syncFromServer(uri: vscode.Uri) {
    const t = this.target(uri);
    if (!t) return;
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
    if (doc?.isDirty) {
      const ok = await vscode.window.showWarningMessage(`Discard your unsaved changes to ${path.basename(uri.fsPath)} and load the server version?`, { modal: true }, 'Discard and sync');
      if (!ok) return;
    }
    const found = await this.fileLock(uri.fsPath, async () => {
      const data = await this.client(t.cfg).readFile(t.remotePath);
      if (data !== null) await this.writeLocal(uri, t, data);
      return data !== null;
    });
    if (!found) { vscode.window.showWarningMessage(`${t.rel} does not exist on the server.`); return; }
    vscode.window.setStatusBarMessage(`$(cloud-download) Synced ${path.basename(uri.fsPath)} from server`, 3000);
  }

  private async writeLocal(uri: vscode.Uri, t: Target, data: Buffer) {
    const key = uri.fsPath;
    const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === key);
    if (openDoc?.isDirty) this.backup(t, 'local-replaced', Buffer.from(openDoc.getText(), 'utf8'), 'unsaved changes');
    if (fs.existsSync(key)) {
      try {
        const old = fs.readFileSync(key);
        if (!old.equals(data)) this.backup(t, 'local-replaced', old);
      } catch { /* unreadable: nothing to keep */ }
    }
    try {
      await fs.promises.writeFile(key, data);
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
      await fs.promises.mkdir(path.dirname(key), { recursive: true }); // only when the folder is missing
      await fs.promises.writeFile(key, data);
    }
    this.backup(t, 'downloaded', data);
    const h = sha256(data, this.settings.ignoreLineEndings);
    await this.setBase(t, h);
    this.bypass.delete(key);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === key);
    if (doc?.isDirty) {
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
    this.setInfo(key, { state: 'synced', local: h, remote: h, checkedAt: Date.now() });
    await this.enforce(uri, this.info.get(key)!);
  }

  // ---------------------------------------------------------------- backups

  private backupRoot(): string {
    const f = this.settings.backupFolder;
    if (f) return f.replace(/^~(?=$|[\\/])/, os.homedir());
    return path.join(os.homedir(), 'Documents', 'SFTP Guard Backups');
  }

  private store(cfg: SftpConfig): BackupStore {
    let st = this.backups.get(cfg.key);
    if (!st) {
      const name = projectFolderName(cfg.name || `${cfg.host}${cfg.remotePath.replace(/\//g, '_')}`);
      let user = 'unknown';
      try { user = os.userInfo().username; } catch { /* ignore */ }
      st = new BackupStore(path.join(this.backupRoot(), name), { user, machine: os.hostname() }, () => ({
        maxBytes: Math.max(0, this.settings.backupMaxGB) * 1024 ** 3,
        maxAgeMs: Math.max(0, this.settings.backupMaxDays) * 86400000,
      }));
      this.backups.set(cfg.key, st);
    }
    return st;
  }

  private backup(t: Target, action: BackupAction, data: Buffer, note?: string) {
    if (!this.settings.backupEnabled) return;
    try {
      this.store(t.cfg).add(action, t.rel, data, note);
      this.fire();
    } catch (e: any) {
      this.log(`Backup of ${t.rel} failed: ${e.message}`);
    }
  }

  /** Save the server's current copy before overwriting it (skips the download if we already have it). */
  private async backupServerCopy(t: Target, remoteHash: string, note?: string): Promise<Buffer | null> {
    const s = this.settings;
    if (!s.backupEnabled && !s.changelogEnabled) return null;
    let old: Buffer | null = null;
    try {
      const known = !s.ignoreLineEndings ? this.store(t.cfg).list().find((e) => e.hash === remoteHash) : undefined;
      old = known ? this.store(t.cfg).read(known) : await this.rc(t).readFile(t.remotePath);
    } catch (e: any) {
      this.log(`Could not read server copy of ${t.rel}: ${e.message}`);
    }
    if (old && s.backupEnabled) this.backup(t, 'server-replaced', old, note);
    return old;
  }

  // ---------------------------------------------------------------- team changelog

  private yourName(): string {
    const set = this.settings.yourName.trim();
    if (set) return set;
    if (this.nameCache === undefined) {
      try { this.nameCache = execFileSync('git', ['config', '--global', 'user.name'], { timeout: 2000, windowsHide: true }).toString().trim(); }
      catch { this.nameCache = ''; }
      if (!this.nameCache) { try { this.nameCache = os.userInfo().username; } catch { this.nameCache = 'someone'; } }
    }
    return this.nameCache;
  }

  private changelogPath(cfg: SftpConfig): string {
    const f = this.settings.changelogFile.trim();
    if (f) return f.replace(/^~\//, '');
    return `.sftp-guard/changelog-${sha256(Buffer.from(cfg.host + ':' + cfg.remotePath)).slice(0, 12)}.jsonl`;
  }

  private async recordChange(t: Target, data: Buffer, prev: string | null, old: Buffer | null, overwrote: boolean) {
    if (!this.settings.changelogEnabled) return;
    const e: ChangeEntry = {
      time: Date.now(), who: this.yourName(), machine: os.hostname(),
      action: overwrote ? 'overwrote' : 'uploaded', rel: t.rel, size: data.length,
      hash: sha256(data), prevHash: prev,
      ...(old || prev === null ? lineStats(old, data) : {}),
    };
    try {
      await this.client(t.cfg).appendFile(this.changelogPath(t.cfg), JSON.stringify(e) + '\n');
      const list = this.team.get(t.cfg.key) ?? [];
      list.push(e);
      this.team.set(t.cfg.key, list);
      this.ctx.workspaceState.update(`teamSeen:${t.cfg.key}`, e.time);
      this.teamProvider.refresh();
    } catch (err: any) {
      this.log(`Could not write team changelog: ${err.message}`);
    }
  }

  private teamBusy = false;

  /**
   * Read the shared changelog. quick = only the last few lines (cheap, runs every
   * poll); new uploads by others are announced and their files re-checked at once,
   * so they get marked in the Explorer and locked if open.
   */
  private async refreshTeam(notify: boolean, quick = false) {
    if (!this.settings.changelogEnabled) return;
    if (this.teamBusy) { this.teamAgain = true; return; }
    this.teamBusy = true;
    try {
      for (const cfg of this.allConfigs()) {
        try {
          const got = parseChangelog(await this.client(cfg).tailFile(this.changelogPath(cfg), quick ? 30 : 500));
          const id = (e: ChangeEntry) => `${e.time}|${e.who}|${e.machine}|${e.rel}`;
          const prev = quick ? (this.team.get(cfg.key) ?? []) : [];
          const have = new Set(prev.map(id));
          const entries = prev.concat(got.filter((e) => !have.has(id(e)))).sort((x, y) => x.time - y.time).slice(-1000);
          this.team.set(cfg.key, entries);

          const seenKey = `teamSeen:${cfg.key}`;
          const seen = this.ctx.workspaceState.get<number>(seenKey, 0);
          const me = this.yourName(), host = os.hostname();
          const fresh = entries.filter((e) => e.time > seen && !(e.who === me && e.machine === host));
          // first read: mark what's there as seen (1 = "read, was empty", so the very first entry still counts)
          const newest = entries.length ? Math.max(seen, ...entries.map((e) => e.time)) : Math.max(seen, 1);
          if (newest !== seen) await this.ctx.workspaceState.update(seenKey, newest);
          if (!seen || !fresh.length) continue; // first run: don't announce history

          const files = [...new Set(fresh.map((e) => e.rel))];
          const uris = files.map((rel) => vscode.Uri.file(path.join(cfg.contextAbs, ...rel.split('/'))));
          // re-check now: marks them ↓ in the Explorer and locks them if they're open
          for (const u of uris) { this.info.delete(u.fsPath); this.prompted.delete(u.fsPath); }
          await Promise.all(uris.map((u) => this.check(u, true)));
          const people0 = [...new Set(fresh.map((e) => e.who))].join(', ');
          if (this.settings.liveSync) {
            // just so you know: the files themselves come down through the server watcher
            this.log(`Teammate upload: ${people0} -> ${files.join(', ')}`);
            this.unseen.push(...fresh);
            this.updateTeamAlert();
            continue;
          }

          if (!notify || !this.settings.notifyTeam) continue;
          const people = [...new Set(fresh.map((e) => e.who))].join(', ');
          const what = files.length === 1 ? files[0] : `${files.length} files (${files.slice(0, 3).join(', ')}${files.length > 3 ? ', …' : ''})`;
          this.log(`Teammate upload: ${people} -> ${files.join(', ')}`);
          this.unseen.push(...fresh);
          this.updateTeamAlert();
          const dirty = uris.filter((u) => vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.fsPath === u.fsPath));
          if (dirty.length) {
            const pick = await vscode.window.showWarningMessage(
              `${people} just uploaded ${what}, and you have unsaved changes in ${dirty.map((u) => path.basename(u.fsPath)).join(', ')}. Don't overwrite their work: compare first.`,
              'Compare', 'Show changes');
            if (pick === 'Compare') await this.compare(dirty[0]);
            else if (pick === 'Show changes') vscode.commands.executeCommand('sftpGuard.team.focus');
          } else {
            vscode.window.showInformationMessage(`SFTP Guard: ${people} uploaded ${what}`, 'Show changes')
              .then((p) => p && vscode.commands.executeCommand('sftpGuard.team.focus'));
          }
        } catch (e: any) {
          this.log(`Could not read team changelog: ${e.message}`);
        }
      }
    } finally {
      this.teamBusy = false;
      this.teamProvider.refresh();
      if (this.teamAgain) { this.teamAgain = false; void this.refreshTeam(notify, true); }
    }
  }

  // ---------------------------------------------------------------- live sync

  /** Start or stop Live sync to match the setting. */
  private applyLiveSync() {
    const on = this.settings.enabled && this.settings.liveSync && this.allConfigs().length > 0;
    if (!on) {
      this.liveWatcher?.dispose(); this.liveWatcher = undefined;
      for (const ac of this.liveTails.values()) ac.abort();
      this.liveTails.clear();
      for (const tm of this.liveTimers.values()) clearTimeout(tm);
      this.liveTimers.clear(); this.liveQueue.clear();
      this.liveStatus.hide();
      if (this.editSweep) { clearInterval(this.editSweep); this.editSweep = undefined; }
      if (this.editing.size) { this.editing.clear(); this.showEditing(); }
      return;
    }
    if (!this.liveWatcher) {
      // every change on disk, also from other programs (Android Studio, git, a build)
      const w = vscode.workspace.createFileSystemWatcher('**/*');
      w.onDidChange((u) => this.onLocalChange(u));
      w.onDidCreate((u) => this.onLocalChange(u));
      this.liveWatcher = w;
    }
    for (const cfg of this.allConfigs()) {
      if (!this.liveTails.has(cfg.key)) this.followChangelog(cfg);
      if (!this.liveTails.has('srv:' + cfg.key)) this.followServer(cfg);
    }
    for (const [k, ac] of this.liveTails) if (!this.allConfigs().some((c) => c.key === k.replace(/^srv:/, ''))) { ac.abort(); this.liveTails.delete(k); }
    this.liveStatus.text = '$(radio-tower) Live sync';
    this.liveStatus.tooltip = 'SFTP Guard Live sync is on: your changes upload by themselves, your teammate\'s download by themselves. Files changed on both sides are left for you. Click to turn it off.';
    this.liveStatus.command = 'sftpGuard.toggleLiveSync';
    this.liveStatus.show();
    if (!this.editSweep) this.editSweep = setInterval(() => this.showEditing(), 10000);
  }

  /** A file changed on disk: upload it once it has been quiet for a moment. */
  private onLocalChange(uri: vscode.Uri) {
    if (uri.scheme !== 'file') return;
    const key = uri.fsPath;
    const t = this.target(uri);
    if (!t) return; // outside the project, or ignored (.vscode, .git, .gitignore, Ignore list)
    const prune = new Set(this.settings.scanPrune);
    if (t.rel.split('/').some((p) => prune.has(p))) return; // node_modules, vendor, …
    // tell your teammate, unless it's a folder or the copy Live sync itself just downloaded
    if (Date.now() - (this.editSent.get(`${t.cfg.key}|${t.rel}`) ?? 0) >= 20000) {
      setTimeout(() => {
        try { if (!fs.statSync(key).isFile()) return; } catch { return; }
        if (this.localHash(key) !== this.getBase(t)) this.sendEditing(t);
      }, 200);
    }
    clearTimeout(this.liveTimers.get(key));
    this.liveTimers.set(key, setTimeout(() => {
      this.liveTimers.delete(key);
      this.liveQueue.set(key, uri);
      this.liveDrain();
    }, Math.max(100, this.settings.liveSyncDelay)));
  }

  private liveDrain() {
    while (this.liveRunning < Math.max(1, this.settings.parallelConnections) && this.liveQueue.size) {
      const [key, uri] = this.liveQueue.entries().next().value as [string, vscode.Uri];
      this.liveQueue.delete(key);
      this.liveRunning++;
      this.liveUpload(uri).finally(() => { this.liveRunning--; this.liveDrain(); });
    }
  }

  private async liveUpload(uri: vscode.Uri) {
    const key = uri.fsPath;
    const t = this.target(uri);
    if (!t || !this.settings.liveSync) return;
    try { if (!fs.statSync(key).isFile()) return; } catch { return; } // deleted again: nothing to do
    // still being edited in VS Code: its save uploads it
    if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.fsPath === key)) return;
    try {
      await this.fileLock(key, async () => {
        // nothing new since the last sync (also: a file we just downloaded ourselves)
        if (this.localHash(key) === this.getBase(t)) return;
        await this.guardedUpload(uri, t, false, 'auto');
      });
      this.liveWarned.delete(key);
    } catch (e: any) {
      this.log(`Live sync: ${t.rel} not uploaded: ${e.message}`);
      if (!this.liveWarned.has(key)) {
        this.liveWarned.add(key);
        vscode.window.showWarningMessage(`SFTP Guard Live sync: ${t.rel} was not uploaded: ${e.message}.`, 'Compare').then((p) => p && this.compare(uri));
      }
    }
  }

  /**
   * Teammate changed these files: download the ones you didn't change (and new ones). Files you
   * changed too, or have unsaved edits in, are left for you. Returns the files downloaded.
   */
  private async liveDownload(uris: vscode.Uri[]): Promise<vscode.Uri[]> {
    const got: vscode.Uri[] = [];
    for (const uri of uris) {
      const t = this.target(uri);
      const st = this.info.get(uri.fsPath)?.state;
      if (!t || (st !== 'serverNewer' && st !== 'onlyOnServer')) continue;
      if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.fsPath === uri.fsPath)) continue;
      try {
        const ok = await this.fileLock(uri.fsPath, async () => {
          const data = await this.client(t.cfg).readFile(t.remotePath);
          if (data === null) return false;
          await this.writeLocal(uri, t, data);
          return true;
        });
        if (ok) got.push(uri);
      } catch (e: any) {
        this.log(`Live sync: download of ${t.rel} failed: ${e.message}`);
      }
    }
    return got;
  }

  /**
   * Keep a line open to the server that reports each new line of the team changelog the moment
   * it is written (tail -F), so a teammate's upload shows up in about a second instead of at the
   * next 20-second check. Reconnects by itself.
   */
  private followChangelog(cfg: SftpConfig) {
    const file = this.changelogPath(cfg);
    const pres = this.presencePath(cfg);
    const cmd = `f=${shQuote(file)}; p=${shQuote(pres)}; mkdir -p "$(dirname "$f")" "$(dirname "$p")" && touch "$f" "$p" && exec tail -n 0 -F "$f" "$p" 2>/dev/null`;
    this.followLoop(cfg.key, cfg, 'teammate activity', cmd, (lines) => {
      let kick = false;
      for (const line of lines) {
        if (!line.trim() || line.startsWith('==> ')) continue; // tail's file headers
        let e: any;
        try { e = JSON.parse(line); } catch { kick = true; continue; }
        if (e && e.action === 'editing' && typeof e.rel === 'string') this.onEditing(cfg, e);
        else kick = true;
      }
      if (kick) this.liveKick();
    });
  }

  /**
   * Watch the server folder itself: every second the server lists files changed since the last
   * look (by anyone or anything: you, your teammate, Claude or git on the server), and each one
   * that is newer than yours downloads. This is what keeps your PC equal to what's live.
   */
  private followServer(cfg: SftpConfig) {
    const prune = this.settings.scanPrune.filter((p) => p && !p.includes('/'));
    const pr = prune.length ? `\\( ${prune.map((p) => `-name ${shQuote(p)}`).join(' -o ')} \\) -prune -o ` : '';
    const cmd = `cd ${shQuote(cfg.remotePath)} || exit 3; find . -maxdepth 0 -newermt @0 >/dev/null 2>&1 || exit 7; ` +
      `t=$(date +%s); while sleep 1; do n=$(date +%s); find . ${pr}-type f -newermt "@$t" ! -newermt "@$n" -printf '%P\\n' 2>/dev/null; t=$n; done`;
    this.followLoop('srv:' + cfg.key, cfg, 'server changes', cmd, (lines) => {
      for (const l of lines) if (l.trim()) this.srvPending.add(`${cfg.key}\n${l.replace(/\r$/, '')}`);
      if (this.srvPending.size && !this.srvTimer) this.srvTimer = setTimeout(() => { this.srvTimer = undefined; void this.pullServerChanges(); }, 300);
    }, (r) => r.code === 7 ? 'this server\'s find is too old to watch for changes; server changes are picked up by the regular checks instead.' : undefined);
  }

  private srvPending = new Set<string>();
  private srvTimer?: NodeJS.Timeout;
  private srvBusy = false;

  private async pullServerChanges() {
    if (this.srvBusy) { this.srvTimer ??= setTimeout(() => { this.srvTimer = undefined; void this.pullServerChanges(); }, 500); return; }
    this.srvBusy = true;
    try {
      const items = [...this.srvPending]; this.srvPending.clear();
      const uris: vscode.Uri[] = [];
      for (const it of items) {
        const [key, rel] = it.split('\n');
        const cfg = this.allConfigs().find((c) => c.key === key);
        if (!cfg || !rel || (process.platform === 'win32' && windowsNameProblem(rel))) continue;
        const uri = vscode.Uri.file(path.join(cfg.contextAbs, ...rel.split('/')));
        if (!this.target(uri)) continue; // ignored here
        this.info.delete(uri.fsPath); this.prompted.delete(uri.fsPath);
        uris.push(uri);
      }
      if (!uris.length) return;
      await Promise.all(uris.map((u) => this.check(u, true).catch(() => undefined)));
      const got = await this.liveDownload(uris);
      if (got.length) {
        this.log(`Live sync: updated from server: ${got.map((u) => vscode.workspace.asRelativePath(u)).join(', ')}`);
        vscode.window.setStatusBarMessage(`$(cloud-download) Updated from server: ${got.length === 1 ? path.basename(got[0].fsPath) : `${got.length} files`}`, 5000);
      }
    } finally { this.srvBusy = false; }
  }

  /** Keep a command running on the server and hand its output lines over; reconnects by itself. */
  private followLoop(id: string, cfg: SftpConfig, what: string, cmd: string, onLines: (lines: string[]) => void,
    explain: (r: { code: number }) => string | undefined = () => undefined) {
    const ac = new AbortController();
    this.liveTails.set(id, ac);
    const sleep = (ms: number) => new Promise<void>((res) => { const tm = setTimeout(res, ms); ac.signal.addEventListener('abort', () => { clearTimeout(tm); res(); }, { once: true }); });
    void (async () => {
      let delay = 2000;
      while (!ac.signal.aborted) {
        const started = Date.now();
        const c = new RemoteClient(cfg, () => this.askCreds(cfg), (m) => this.log(m));
        try {
          this.log(`Live sync: watching ${what} on ${cfg.host}`);
          let part = '';
          const r = await c.follow(cmd, (d) => {
            const lines = (part + d.toString('utf8')).split('\n');
            part = lines.pop() ?? '';
            onLines(lines);
          }, ac.signal);
          if (r === undefined) { this.log(`Live sync: this server account has no shell, so ${what} are picked up by the regular checks instead.`); break; }
          const why = explain(r);
          if (why) { this.log(`Live sync: ${why}`); break; }
        } catch (e: any) {
          if (ac.signal.aborted) break;
          this.log(`Live sync: connection to ${cfg.host} lost (${e.message}); reconnecting.`);
        } finally {
          c.close();
        }
        delay = Date.now() - started > 60000 ? 2000 : Math.min(delay * 2, 60000);
        await sleep(delay);
      }
    })();
  }

  // ---------------------------------------------------------------- who is editing

  /** Small file next to the changelog where everyone says which file they're editing. */
  private presencePath(cfg: SftpConfig): string {
    return this.changelogPath(cfg).replace(/\.jsonl$/, '') + '-editing.jsonl';
  }

  private editorOf(fsPath: string) {
    const cfg = configForFile(this.allConfigs(), fsPath);
    if (!cfg) return undefined;
    const e = this.editing.get(`${cfg.key}|${relPath(cfg, fsPath)}`);
    return e && Date.now() - e.time < EDIT_FRESH ? e : undefined;
  }

  /** You (or Claude, Android Studio, …) started changing a file: tell your teammate, at most every 20 s per file. */
  private sendEditing(t: Target) {
    if (!this.settings.liveSync) return;
    const key = `${t.cfg.key}|${t.rel}`;
    const now = Date.now();
    this.warnIfEditing(t);
    if (now - (this.editSent.get(key) ?? 0) < 20000) return;
    this.editSent.set(key, now);
    const line = JSON.stringify({ action: 'editing', time: now, who: this.yourName(), machine: os.hostname(), rel: t.rel });
    this.client(t.cfg).appendFile(this.presencePath(t.cfg), line + '\n')
      .catch((e: any) => this.log(`Live sync: could not send "editing" for ${t.rel}: ${e.message}`));
  }

  /** Your teammate says they're editing a file. */
  private onEditing(cfg: SftpConfig, e: { who: string; machine: string; time: number; rel: string }) {
    if (e.who === this.yourName() && e.machine === os.hostname()) return;
    this.editing.set(`${cfg.key}|${e.rel}`, { who: String(e.who), machine: String(e.machine), time: Date.now() });
    this.showEditing();
    // you're changing it too: warn now
    const mine = Date.now() - (this.editSent.get(`${cfg.key}|${e.rel}`) ?? 0) < EDIT_FRESH;
    if (mine) { const t = this.target(vscode.Uri.file(path.join(cfg.contextAbs, ...e.rel.split('/')))); if (t) this.warnIfEditing(t); }
  }

  /** Once per file every 5 minutes: "they're editing this too". */
  private warnIfEditing(t: Target) {
    const uri = vscode.Uri.file(path.join(t.cfg.contextAbs, ...t.rel.split("/")));
    const who = this.editorOf(uri.fsPath)?.who;
    if (!who) return;
    const key = `${t.cfg.key}|${t.rel}`;
    if (Date.now() - (this.editWarned.get(key) ?? 0) < 5 * 60000) return;
    this.editWarned.set(key, Date.now());
    this.log(`Live sync: ${who} is editing ${t.rel} too.`);
    vscode.window.showWarningMessage(`${who} is editing ${t.rel} right now too. Your changes may clash: agree who edits it.`, 'Compare')
      .then((p) => p && this.compare(uri));
  }

  /** Status bar and Explorer marks for files your teammate is editing; drops old ones. */
  private showEditing() {
    const now = Date.now();
    for (const [k, e] of this.editing) if (now - e.time >= EDIT_FRESH) this.editing.delete(k);
    const list = [...this.editing.entries()].sort((a, b) => b[1].time - a[1].time);
    if (!list.length) this.editStatus.hide();
    else {
      const [k0, e0] = list[0];
      const name = (k: string) => path.posix.basename(k.slice(k.indexOf('|') + 1));
      this.editStatus.text = `$(edit) ${e0.who} editing ${name(k0)}${list.length > 1 ? ` +${list.length - 1}` : ''}`;
      this.editStatus.tooltip = 'SFTP Guard: your teammate is editing:\n' +
        list.slice(0, 15).map(([k, e]) => `• ${e.who}: ${k.slice(k.indexOf('|') + 1)}`).join('\n');
      this.editStatus.show();
    }
    this.deco.refresh();
  }

  /** New changelog lines arrived: read them (once, even if several lines came at once). */
  private liveKick() {
    if (this.liveKickTimer) return;
    this.liveKickTimer = setTimeout(() => { this.liveKickTimer = undefined; void this.refreshTeam(true, true); }, 300);
  }

  private updateTeamAlert() {
    if (this.teamView.visible) { this.clearTeamAlert(); return; }
    const n = this.unseen.length;
    if (!n) { this.teamStatus.hide(); this.teamView.badge = undefined; return; }
    const last = this.unseen[this.unseen.length - 1];
    const others = new Set(this.unseen.map((e) => e.rel)).size - 1;
    this.teamStatus.text = `$(bell-dot) ${last.who} uploaded ${path.posix.basename(last.rel)}${others > 0 ? ` +${others}` : ''}`;
    this.teamStatus.tooltip = 'SFTP Guard: teammate uploads you haven\'t looked at:\n' +
      this.unseen.slice(-10).reverse().map((e) => `• ${e.who}: ${e.rel} (${new Date(e.time).toLocaleTimeString()})`).join('\n') + '\n\nClick to see Team Changes.';
    this.teamStatus.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    this.teamStatus.command = 'sftpGuard.team.focus';
    this.teamStatus.show();
    this.teamView.badge = { value: n, tooltip: `${n} teammate upload(s) you haven't looked at` };
  }

  private clearTeamAlert() {
    this.unseen = [];
    this.teamStatus.hide();
    this.teamView.badge = undefined;
  }

  teamRows(): TeamRow[] {
    const me = this.yourName(), host = os.hostname();
    const rows: TeamRow[] = [];
    for (const cfg of this.allConfigs()) {
      for (const e of this.team.get(cfg.key) ?? []) {
        rows.push({ ...e, mine: e.who === me && e.machine === host, uri: vscode.Uri.file(path.join(cfg.contextAbs, ...e.rel.split('/'))) });
      }
    }
    return rows.sort((a, b) => b.time - a.time).slice(0, 100);
  }

  private async showChangelog() {
    await this.refreshTeam(false);
    const all = this.allConfigs().flatMap((c) => this.team.get(c.key) ?? []);
    const name = this.allConfigs().map((c) => c.name || c.host).join(', ');
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: renderChangelog(all, name) });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  private pruneBackups() {
    if (!this.settings.backupEnabled) return;
    for (const cfg of this.allConfigs()) {
      try {
        const r = this.store(cfg).prune();
        if (r.removedEntries) this.log(`Backups: removed ${r.removedEntries} old version(s), freed ${(r.freedBytes / 1048576).toFixed(1)} MB`);
      } catch (e: any) { this.log(`Backup cleanup failed: ${e.message}`); }
    }
  }

  private findBackup(arg: any): { cfg: SftpConfig; e: BackupEntry } | undefined {
    const id = typeof arg === 'string' ? arg : arg?.id;
    for (const cfg of this.allConfigs()) {
      const e = this.store(cfg).list().find((x) => x.id === id);
      if (e) return { cfg, e };
    }
  }

  private async compareBackup(arg: any) {
    const f = this.findBackup(arg);
    if (!f) return;
    const tmp = await this.tempFile(`backup-${f.e.id}`, path.posix.basename(f.e.rel), this.store(f.cfg).read(f.e));
    const local = vscode.Uri.file(path.join(f.cfg.contextAbs, ...f.e.rel.split('/')));
    const when = new Date(f.e.time).toLocaleString();
    if (fs.existsSync(local.fsPath)) {
      await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(tmp), local, `${path.posix.basename(f.e.rel)} (backup ${when} ↔ current)`);
    } else {
      await vscode.window.showTextDocument(vscode.Uri.file(tmp), { preview: true });
    }
  }

  private async restoreBackup(arg: any) {
    const f = this.findBackup(arg);
    if (!f) return;
    const when = new Date(f.e.time).toLocaleString();
    const ok = await vscode.window.showWarningMessage(
      `Restore ${f.e.rel} to the version from ${when}?`,
      { modal: true, detail: 'Your local file is replaced (its current content is backed up first). Nothing is uploaded until you save.' },
      'Restore');
    if (!ok) return;
    const t: Target = { cfg: f.cfg, rel: f.e.rel, remotePath: remotePathFor(f.cfg, f.e.rel) };
    const uri = vscode.Uri.file(path.join(f.cfg.contextAbs, ...f.e.rel.split('/')));
    const data = this.store(f.cfg).read(f.e);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
    await this.fileLock(uri.fsPath, async () => {
      if (doc?.isDirty) this.backup(t, 'restored-over', Buffer.from(doc.getText(), 'utf8'), 'unsaved changes');
      try { this.backup(t, 'restored-over', fs.readFileSync(uri.fsPath)); } catch { /* file didn't exist */ }
      await fs.promises.mkdir(path.dirname(uri.fsPath), { recursive: true });
      await fs.promises.writeFile(uri.fsPath, data);
    });
    if (doc) {
      await vscode.window.showTextDocument(doc);
      if (doc.isDirty) await vscode.commands.executeCommand('workbench.action.files.revert');
    } else {
      await vscode.window.showTextDocument(uri);
    }
    // treat it as your own edit: allowed to save, and the save upload re-checks the server
    this.bypass.add(uri.fsPath);
    this.info.delete(uri.fsPath);
    await this.check(uri, true);
    vscode.window.showInformationMessage(`Restored ${path.posix.basename(f.e.rel)} from ${when}. Save it to upload.`);
  }

  private async browseBackups() {
    const all: { cfg: SftpConfig; e: BackupEntry }[] = [];
    for (const cfg of this.allConfigs()) for (const e of this.store(cfg).list()) all.push({ cfg, e });
    if (!all.length) { vscode.window.showInformationMessage('No backups yet. Versions are saved whenever a file is uploaded or replaced.'); return; }
    all.sort((a, b) => b.e.time - a.e.time);
    const pick = await vscode.window.showQuickPick(all.map((x) => ({
      label: `${ACTION_ICON[x.e.action]} ${x.e.rel}`,
      description: `${ACTION_LABEL[x.e.action]} · ${new Date(x.e.time).toLocaleString()}`,
      detail: `${x.e.user}@${x.e.machine} · ${fmtSize(x.e.size)}${x.e.note ? ' · ' + x.e.note : ''}`,
      id: x.e.id,
    })), { title: `${all.length} backed-up versions (newest first)`, matchOnDescription: true, matchOnDetail: true });
    if (!pick) return;
    const act = await vscode.window.showQuickPick(['$(diff) Compare with current file', '$(discard) Restore this version'], { title: pick.label });
    if (act?.includes('Compare')) await this.compareBackup(pick.id);
    else if (act?.includes('Restore')) await this.restoreBackup(pick.id);
  }

  private async openBackupFolder() {
    const root = this.backupRoot();
    await fs.promises.mkdir(root, { recursive: true });
    await vscode.env.openExternal(vscode.Uri.file(root));
  }

  history(): HistoryRow[] {
    const rows: HistoryRow[] = [];
    for (const cfg of this.allConfigs()) {
      for (const e of this.store(cfg).list()) rows.push({ id: e.id, rel: e.rel, action: e.action, time: e.time, who: `${e.user}@${e.machine}`, size: e.size, note: e.note });
    }
    return rows.sort((a, b) => b.time - a.time).slice(0, 5000); // grouped by day in the view
  }

  backupUsage() {
    let bytes = 0;
    for (const cfg of this.allConfigs()) { try { bytes += this.store(cfg).diskUsage(); } catch { /* ignore */ } }
    return { bytes, maxGB: this.settings.backupMaxGB, maxDays: this.settings.backupMaxDays, enabled: this.settings.backupEnabled };
  }

  private async tempFile(tag: string, name: string, data: Buffer): Promise<string> {
    const dir = path.join(os.tmpdir(), 'sftp-guard', tag);
    await fs.promises.mkdir(dir, { recursive: true });
    const p = path.join(dir, name);
    await fs.promises.writeFile(p, data);
    return p;
  }

  private async compare(uri: vscode.Uri) {
    const t = this.target(uri);
    if (!t) return;
    const data = await this.client(t.cfg).readFile(t.remotePath);
    if (data === null) { vscode.window.showInformationMessage(`${t.rel} does not exist on the server.`); return; }
    const dir = path.join(os.tmpdir(), 'sftp-guard', sha256(Buffer.from(t.cfg.key + t.rel)).slice(0, 12));
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, path.basename(t.rel));
    await fs.promises.writeFile(tmp, data);
    await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(tmp), uri, `${path.basename(t.rel)} (server ↔ local)`);
  }

  private async forceUpload(uri: vscode.Uri) {
    const t = this.target(uri);
    if (!t) return;
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
    if (doc?.isDirty) {
      this.suppressSave.add(uri.fsPath);
      try { await doc.save(); } finally { this.suppressSave.delete(uri.fsPath); }
    }
    await this.fileLock(uri.fsPath, () => this.guardedUpload(uri, t, true));
  }

  private registerCommands() {
    const withUri = (fn: (u: vscode.Uri) => any) => (u?: any) => {
      const uri = uriFromArg(u) ?? vscode.window.activeTextEditor?.document.uri;
      if (!uri) return;
      if (!this.target(uri)) {
        const cfg = configForFile(this.allConfigs(), uri.fsPath);
        if (cfg && isProtected(cfg, relPath(cfg, uri.fsPath))) {
          vscode.window.showInformationMessage(`${relPath(cfg, uri.fsPath)} is ${this.protectReason(cfg, relPath(cfg, uri.fsPath))}, so SFTP Guard doesn't check or upload it.`, 'Upload Once…')
            .then((p) => p && this.uploadOnce(uri));
        } else {
          vscode.window.showInformationMessage('This file is not covered by .vscode/sftp.json, or it is ignored.');
        }
        return;
      }
      return Promise.resolve(fn(uri)).catch((e: any) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`));
    };
    const reg = (id: string, fn: (...a: any[]) => any) => this.disposables.push(vscode.commands.registerCommand(id, fn));
    reg('sftpGuard.checkActiveFile', withUri(async (u) => {
      this.prompted.delete(u.fsPath);
      const fi = await this.check(u, true);
      if (fi && !isBlocking(fi.state as SyncState)) vscode.window.showInformationMessage(`${path.basename(u.fsPath)}: ${labelFor(fi)}`);
    }));
    reg('sftpGuard.syncFromServer', withUri((u) => this.syncFromServer(u)));
    reg('sftpGuard.compare', withUri((u) => this.compare(u)));
    reg('sftpGuard.forceUpload', withUri((u) => this.forceUpload(u)));
    reg('sftpGuard.allowEditing', withUri((u) => this.allowEditing(u)));
    reg('sftpGuard.showActions', withUri((u) => this.showActions(u)));
    reg('sftpGuard.checkAll', () => vscode.commands.executeCommand('sftpGuard.status.focus').then(() => this.checkAll(true)));
    reg('sftpGuard.downloadGroup', (n: any) => this.groupAction(n, 'download').catch((e) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`)));
    reg('sftpGuard.uploadGroup', (n: any) => this.groupAction(n, 'upload').catch((e) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`)));
    reg('sftpGuard.reconnect', () => { this.creds.clear(); this.reload(); });
    const safe = (fn: (a: any) => Promise<any>) => (a: any) => fn(a).catch((e) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`));
    reg('sftpGuard.backup.compare', safe((a) => this.compareBackup(a)));
    reg('sftpGuard.backup.restore', safe((a) => this.restoreBackup(a)));
    reg('sftpGuard.backup.browse', safe(() => this.browseBackups()));
    reg('sftpGuard.backup.openFolder', safe(() => this.openBackupFolder()));
    reg('sftpGuard.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:PaulSamy.sftp-sync-guard'));
    reg('sftpGuard.switchProfile', safe(() => this.switchProfile()));
    reg('sftpGuard.ignorePath', (u?: any, sel?: any[]) => this.ignorePaths('ignore', u, sel).catch((e) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`)));
    reg('sftpGuard.uploadOnce', (u?: vscode.Uri) => {
      const uri = u instanceof vscode.Uri ? u : vscode.window.activeTextEditor?.document.uri;
      if (uri) this.uploadOnce(uri).catch((e) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`));
    });
    reg('sftpGuard.deepCheck', () => vscode.commands.executeCommand('sftpGuard.status.focus').then(() => this.checkAll(true, true)));
    reg('sftpGuard.manageIgnored', safe(() => this.manageIgnored()));
    reg('sftpGuard.toggleLiveSync', safe(async () => {
      const on = !this.settings.liveSync;
      await vscode.workspace.getConfiguration('sftpGuard').update('liveSync', on, vscode.ConfigurationTarget.Workspace);
      vscode.window.showInformationMessage(on
        ? 'SFTP Guard Live sync is on for this project: your changes upload by themselves, your teammate\'s download by themselves. Files changed on both sides are left for you to compare.'
        : 'SFTP Guard Live sync is off. Saving still uploads after the usual check.');
    }));
    reg('sftpGuard.stop', () => {
      if (SyncProgress.stopCurrent()) return;
      if (this.bulkStop || this.scanStop) { this.bulkStop?.abort(); this.scanStop?.abort(); return; }
      vscode.window.setStatusBarMessage('SFTP Guard: nothing is running', 3000);
    });
    reg('sftpGuard.ignoreExtension', (u?: any, sel?: any[]) => this.ignoreExtensions(u, sel).catch((e) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`)));
    reg('sftpGuard.setName', safe(async () => {
      const cur = this.yourName();
      const name = await vscode.window.showInputBox({ title: 'SFTP Guard: your name', value: cur, prompt: 'Shown to your teammate in Team Changes.', ignoreFocusOut: true });
      if (name !== undefined) await vscode.workspace.getConfiguration('sftpGuard').update('yourName', name.trim(), vscode.ConfigurationTarget.Global);
    }));
    reg('sftpGuard.team.refresh', safe(() => this.refreshTeam(false)));
    reg('sftpGuard.team.showChangelog', safe(() => this.showChangelog()));
  }

  private async showActions(uri: vscode.Uri) {
    const fi = this.info.get(uri.fsPath);
    const items: (vscode.QuickPickItem & { run: () => any })[] = [
      { label: '$(refresh) Check again', run: () => vscode.commands.executeCommand('sftpGuard.checkActiveFile', uri) },
      { label: '$(diff) Compare with server', run: () => this.compare(uri) },
      { label: '$(cloud-download) Sync from server', description: 'replace local copy', run: () => this.syncFromServer(uri) },
      { label: '$(cloud-upload) Upload to server', description: 'overwrite server copy', run: () => this.forceUpload(uri) },
      { label: '$(unlock) Edit anyway', description: 'next save overwrites the server', run: () => this.allowEditing(uri) },
      { label: '$(checklist) Check all files…', run: () => vscode.commands.executeCommand('sftpGuard.checkAll') },
    ];
    const p = await vscode.window.showQuickPick(items, { title: `${path.basename(uri.fsPath)} — ${fi ? labelFor(fi) : 'not checked yet'}` });
    await p?.run();
  }

  // ---------------------------------------------------------------- whole project

  /**
   * @param manual  the user asked (errors are shown)
   * @param showPage  show the progress page: manual checks and the first check of the session;
   *                  never the periodic background ones
   */
  private checkAll(manual = false, deep = false, showPage = manual): Promise<void> {
    if (this.scanning) {
      // Asked while a background check is already running: put a page on that one instead of hiding it.
      if (showPage && this.scanPage && !this.scanPage.p && this.settings.progressPage) {
        const h = this.scanPage, p = (h.p = this.openCheckPage(deep));
        // catch the new page up with what the running check already knows
        if (h.last) p.setScan(h.last);
        p.onStop(() => h.stop?.abort());
      }
      else if (showPage) SyncProgress.revealCurrent();
      return this.scanning;
    }
    if (this.bulk) {
      // Don't compare files while they are being replaced: check once the sync is done.
      if (manual) vscode.window.setStatusBarMessage(`$(sync~spin) SFTP Guard will check all files when it finishes ${this.bulk.label}`, 5000);
      this.scanning = this.bulk.done.then(() => { this.scanning = undefined; return this.checkAll(manual, deep, showPage); });
      return this.scanning;
    }
    const holder: ScanPage = {
      p: showPage && this.settings.progressPage && this.allConfigs().length ? this.openCheckPage(deep) : undefined,
      stop: new AbortController(),
    };
    holder.p?.onStop(() => holder.stop?.abort());
    this.scanPage = holder;
    this.scanStop = holder.stop;
    this.scanning = this.runScan(deep, holder)
      .then(() => {
        const prog = holder.p;
        if (!prog || !this.scan) return;
        const n = this.scan.rows.length, bad = this.scan.badNames.length;
        const badNote = bad ? ` ${bad} server file${bad === 1 ? ' was' : 's were'} skipped: ${bad === 1 ? 'its name isn\'t' : 'their names aren\'t'} allowed on Windows (details in the SFTP Guard output).` : '';
        prog.finish((n ? `${n} of ${this.scan.total} files differ from the server. See the SFTP Guard panel.` : `All ${this.scan.total} files match the server.`) + badNote);
      })
      .catch((e) => {
        if (holder.stop?.signal.aborted) {
          this.log('Check all stopped.');
          holder.p?.finish('Check stopped. Nothing was changed; the panel still shows the previous result.', 'stopped');
          return;
        }
        this.log(`Check all failed: ${e.message}`);
        if (manual) vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`);
        holder.p?.finish(`Check failed: ${e.message}`, 'failed');
      })
      .finally(() => {
        this.scanning = undefined; this.scanPage = undefined;
        if (this.scanStop === holder.stop) this.scanStop = undefined;
        this.fire();
      });
    this.fire();
    return this.scanning;
  }

  private openCheckPage(deep: boolean): SyncProgress {
    return SyncProgress.start({ mode: 'check', title: deep ? 'Deep check: re-hashing every file' : 'Checking all files', subtitle: this.projectLabel() });
  }

  private cacheFile(cfg: SftpConfig) {
    return path.join(this.ctx.globalStorageUri.fsPath, `scan-${sha256(Buffer.from(cfg.key + '|' + cfg.contextAbs)).slice(0, 16)}.json`);
  }

  /** Hash both sides: fast (cached, changed files only) when possible, else the full method. */
  private async hashBothSides(cfg: SftpConfig, forceDeep: boolean, page: ScanPage = {}): Promise<{ remote: Map<string, string>; local: Map<string, string>; sizes?: Map<string, number> }> {
    const s = this.settings;
    const ign = (rel: string) => isIgnored(cfg, rel);
    if (!s.ignoreLineEndings) {
      let cache = this.scanCaches.get(cfg.key);
      if (!cache) { cache = loadCache(this.cacheFile(cfg)); this.scanCaches.set(cfg.key, cache); }
      const deep = forceDeep || (s.deepCheckHours > 0 && Date.now() - cache.deepAt > s.deepCheckHours * 3600e3);
      const r = await fastScan({
        client: this.client(cfg), remoteRoot: cfg.remotePath, localRoot: cfg.contextAbs,
        pruneNames: s.scanPrune, pruneDirs: cfg.ignoredDirs, isIgnored: ign, cache, deep,
        // page.p is read each time: a page can be attached after the check started.
        onProgress: (p) => { page.last = p; page.p?.setScan(p); },
        signal: page.stop?.signal,
        parallel: s.parallelConnections,
      });
      if (r) {
        try { saveCache(this.cacheFile(cfg), cache); } catch (e: any) { this.log(`Could not save scan cache: ${e.message}`); }
        const f = (x: { files: number; hashed: number; ms: number }) => `${x.files} files, ${x.hashed} hashed, ${x.ms} ms`;
        this.log(`Fast check${deep ? ' (deep: re-hashed everything)' : ''}: server ${f(r.remoteStats)}; local ${f(r.localStats)}`);
        return { remote: r.remote, local: r.local, sizes: r.remoteSizes };
      }
      this.log('Fast check not supported by this server (needs GNU find and sha256sum); using full hashing.');
    }
    const remoteAll = await this.client(cfg).hashTree(cfg.remotePath, s.scanPrune, s.ignoreLineEndings);
    const local = await hashLocalTree(cfg.contextAbs, s.scanPrune, ign, s.ignoreLineEndings);
    return { remote: new Map([...remoteAll].filter(([rel]) => !ign(rel))), local };
  }

  private projectLabel(): string {
    return this.allConfigs().map((c) => c.name || `${c.username}@${c.host}`).join(', ');
  }

  private async runScan(deep = false, page: ScanPage = {}) {
    const cfgs = this.allConfigs();
    if (!cfgs.length) { vscode.window.showInformationMessage('No SFTP config found in .vscode/sftp.json.'); return; }
    const s = this.settings;
    const rows: Row[] = [];
    const badNames: string[] = []; // server files Windows can't store (e.g. ':' in the name)
    let total = 0;

    await vscode.window.withProgress({ location: { viewId: 'sftpGuard.status' } }, async () => {
      for (const cfg of cfgs) {
        let remote: Map<string, string>, local: Map<string, string>, sizes: Map<string, number> | undefined;
        try {
          ({ remote, local, sizes } = await this.hashBothSides(cfg, deep, page));
          this.serverErr.delete(cfg.key);
        } catch (e: any) {
          this.serverErr.set(cfg.key, e.message);
          throw e;
        }
        const keys = new Set([...local.keys(), ...remote.keys()]);
        for (const rel of keys) {
          if (process.platform === 'win32' && !local.has(rel)) {
            const why = windowsNameProblem(rel);
            if (why) { badNames.push(`${rel} (${why})`); continue; }
          }
          total++;
          const t: Target = { cfg, rel, remotePath: remotePathFor(cfg, rel) };
          const l = local.get(rel) ?? null, r = remote.get(rel) ?? null;
          const state = classify(l, r, this.getBase(t));
          if (state === 'synced') { if (r && this.getBase(t) !== r) await this.setBase(t, r); continue; }
          rows.push({ t, state, rel, uri: vscode.Uri.file(path.join(cfg.contextAbs, ...rel.split('/'))), size: sizes?.get(rel) });
        }
      }
    });

    this.scan = new ScanResult(rows, total, badNames);
    this.pruneBackups();
    this.refreshTeam(true);
    this.log(`Check all: ${total} files, ${rows.length} out of sync`);
    if (badNames.length) {
      this.log(`  ${badNames.length} server file${badNames.length === 1 ? ' has a name' : 's have names'} Windows can't use, so ${badNames.length === 1 ? 'it is' : 'they are'} left out of the check and can't be downloaded here:`);
      for (const b of badNames.slice(0, 10)) this.log(`    ${b}`);
      if (badNames.length > 10) this.log(`    … and ${badNames.length - 10} more`);
    }
    for (const r of rows) this.log(`  ${r.state.padEnd(15)} ${r.t.rel}`);
    this.checkVisible();
  }

  /**
   * Download/Upload a whole group. For "Different" and "Both changed" nobody knows which copy is
   * newer, so ask once for the whole group (both sides are backed up before anything is replaced).
   */
  private async groupAction(node: any, dir: 'download' | 'upload') {
    if (this.bulk) { this.showBulkBusy(); return; }
    const rows = this.rowsOf(node);
    if (!rows.length) return;
    const risky = node?.id === 'unknown' || node?.id === 'conflicts';
    // How much a download brings down, and whether it fits on this disk.
    const bytes = dir === 'download' ? rows.reduce((a, r) => a + (r.size ?? 0), 0) : 0;
    if (bytes > 0 && !(await this.enoughSpace(rows, bytes))) return;
    const sizeNote = bytes > 0 ? ` (${formatSize(bytes)})` : '';
    if (risky) {
      const n = rows.length, files = `${n} file${n === 1 ? '' : 's'}${sizeNote}`;
      const why = node.id === 'conflicts'
        ? 'These files were changed both by you and on the server.'
        : "These files are different from the server, and SFTP Guard has no record of which copy is newer (this is normal the first time it runs).";
      const what = dir === 'download'
        ? 'Your local copies will be replaced with the server versions.'
        : "The server copies will be replaced with yours, including your teammate's changes if they made any.";
      const GO = dir === 'download' ? `Download ${files}` : `Upload ${files}`;
      const pick = await vscode.window.showWarningMessage(
        dir === 'download' ? `Download ${files} from the server?` : `Upload ${files} to the server?`,
        { modal: true, detail: `${why}\n\n${what}\n\nEvery replaced copy is saved first, so you can restore it from Backups.\n\nNot sure? Click a file in the list to compare it first.` },
        GO,
      );
      if (pick !== GO) return;
    }
    if (this.bulk) { this.showBulkBusy(); return; } // another one started while the question was open
    const n = rows.length;
    const run = dir === 'download' ? this.bulkDownload(rows, bytes) : this.bulkUpload(rows, risky);
    this.bulk = { label: `${dir === 'download' ? 'downloading' : 'uploading'} ${n} file${n === 1 ? '' : 's'}`, done: run.then(() => undefined, () => undefined) };
    try { await run; } finally { this.bulk = undefined; }
  }

  /**
   * Refuse a download that can't fit. Replaced local files free their own space, so only the
   * growth counts. Returns true when there is room (or free space can't be read).
   */
  private async enoughSpace(rows: Row[], bytes: number): Promise<boolean> {
    const statfs = (fs.promises as any).statfs as ((p: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>) | undefined;
    if (!statfs || !rows.length) return true;
    let growth = bytes;
    for (const r of rows) { try { growth -= fs.statSync(r.uri.fsPath).size; } catch { /* new file */ } }
    if (growth <= 0) return true;
    let free: number;
    try {
      const st = await statfs(rows[0].t.cfg.contextAbs);
      free = Number(st.bavail) * Number(st.bsize);
    } catch { return true; }
    const margin = 100 * 1024 * 1024; // keep some room for the OS and backups
    if (growth + margin <= free) return true;
    await vscode.window.showErrorMessage(`Not enough disk space to download ${formatSize(bytes)}.`, {
      modal: true,
      detail: `These files need about ${formatSize(growth)} more than they take now, and the drive has ${formatSize(free)} free. Free up some space, or download fewer files.`,
    });
    return false;
  }

  /** A sync is already running: show it instead of starting a second one. */
  private showBulkBusy() {
    if (!this.bulk) return;
    if (SyncProgress.revealCurrent()) {
      vscode.window.setStatusBarMessage(`$(sync~spin) SFTP Guard is already ${this.bulk.label}`, 4000);
      return;
    }
    vscode.window.showInformationMessage(`SFTP Guard is already ${this.bulk.label}. Wait for it to finish before starting another sync.`);
  }

  private rowsOf(node: any): Row[] {
    const want = new Set(groupRows(node).map((r) => r.uri.fsPath));
    return (this.scan?.rows ?? []).filter((r) => want.has(r.uri.fsPath));
  }

  // ---------------------------------------------------------------- ViewModel

  servers(): ViewServer[] {
    return this.allConfigs().map((c) => ({
      key: c.key, label: c.name ? `${c.name} (${c.username}@${c.host})` : `${c.username}@${c.host}`,
      remotePath: c.remotePath, connected: !!this.clients.get(c.key)?.connected, error: this.serverErr.get(c.key),
      profile: c.profile, profiles: c.profiles,
    }));
  }

  openFiles(): ViewRow[] {
    const out: ViewRow[] = [];
    const seen = new Set<string>();
    for (const d of vscode.workspace.textDocuments) {
      const key = d.uri.fsPath;
      if (seen.has(key)) continue;
      const t = this.target(d.uri);
      const fi = this.info.get(key);
      if (!t || !fi) continue;
      seen.add(key);
      out.push({ uri: d.uri, rel: t.rel, state: fi.state });
    }
    return out.sort((a, b) => a.rel.localeCompare(b.rel));
  }

  scanResult() { return this.scan; }
  isScanning() { return !!this.scanning; }

  /** Redraw the panel, Explorer marks and Backups: at most every 150 ms (a bulk download changes thousands of files). */
  private fire() {
    if (this.fireTimer) return;
    this.fireTimer = setTimeout(() => { this.fireTimer = undefined; this.fireNow(); }, 150);
  }

  private fireNow() {
    if (!this.tree) return;
    const n = this.tree.attentionCount();
    this.view.badge = n ? { value: n, tooltip: `${n} file(s) out of sync with the server` } : undefined;
    this.changed.fire();
    this.deco.refresh();
    this.backupProvider?.refresh();
  }

  /** Freshest known state of a file: a single-file check beats the last full scan. */
  private stateOf(fsPath: string): SyncState | undefined {
    const fi = this.info.get(fsPath);
    if (fi && fi.state !== 'checking' && fi.state !== 'offline') return fi.state;
    return this.scan?.get(fsPath)?.state;
  }

  private bulkDownload(rows: Row[], totalBytes = 0) {
    return this.runBulk('download', rows, totalBytes, async (r, via, stop) => {
      const data = await via.readFile(r.t.remotePath);
      if (stop.aborted) return 0; // Stop was pressed while reading: write nothing
      if (data) await this.writeLocal(r.uri, r.t, data);
      return data?.length ?? 0;
    });
  }

  private bulkUpload(rows: Row[], force = false) {
    let bytes = 0;
    for (const r of rows) { try { bytes += fs.statSync(r.uri.fsPath).size; } catch { /* gone */ } }
    return this.runBulk('upload', rows, bytes, async (r, via) => {
      await this.guardedUpload(r.uri, { ...r.t, via }, force, 'bulk');
      try { return fs.statSync(r.uri.fsPath).size; } catch { return 0; }
    });
  }

  /**
   * Split a download into jobs: small files go in batches (one compressed stream each), big
   * files and files of unknown size one by one. Batches come first. Batch size spreads the
   * files over all connections: 50 to 500 files, at most 20 MB.
   */
  static batchJobs(rows: Row[], connections = 4): ({ batch: Row[] } | { row: Row })[] {
    const SMALL = 10 * 1024 * 1024, MAX_BYTES = 20 * 1024 * 1024;
    const smallCount = rows.filter((r) => r.size !== undefined && r.size <= SMALL).length;
    const MAX_FILES = Math.min(500, Math.max(50, Math.ceil(smallCount / Math.max(1, connections))));
    const batches: { batch: Row[] }[] = [], singles: { row: Row }[] = [];
    const open = new Map<string, { batch: Row[]; bytes: number }>();
    for (const r of rows) {
      const winBad = process.platform === 'win32' && windowsNameProblem(r.t.rel);
      if (r.size === undefined || r.size > SMALL || winBad) { singles.push({ row: r }); continue; }
      let cur = open.get(r.t.cfg.key);
      if (!cur || cur.batch.length >= MAX_FILES || cur.bytes + r.size > MAX_BYTES) {
        cur = { batch: [], bytes: 0 };
        open.set(r.t.cfg.key, cur);
        batches.push(cur);
      }
      cur.batch.push(r);
      cur.bytes += r.size;
    }
    // a "batch" of one file is just a file
    const jobs: ({ batch: Row[] } | { row: Row })[] = [];
    for (const b of batches) jobs.push(b.batch.length > 1 ? { batch: b.batch } : { row: b.batch[0] });
    return [...jobs, ...singles];
  }

  /**
   * Download/upload many files: several at a time, each worker on its own connection, with a
   * Stop button. One failed file doesn't stop the rest. Stop starts no new files. Downloads in
   * progress are dropped at once (a file is read whole before anything is written here, so
   * nothing is left half-written); uploads in progress finish, so no server file is half-written.
   */
  private async runBulk(kind: 'download' | 'upload', rows: Row[], totalBytes: number, work: (r: Row, via: RemoteClient, stop: AbortSignal) => Promise<number>) {
    const n = rows.length, files = `${n} file${n === 1 ? '' : 's'}`;
    const size = totalBytes > 0 ? ` (${formatSize(totalBytes)})` : '';
    const page = this.settings.progressPage && n > 1
      ? SyncProgress.start({ mode: kind, title: kind === 'download' ? `Downloading ${files}${size} from the server` : `Uploading ${files}${size} to the server`, subtitle: this.projectLabel(), total: n, totalBytes })
      : undefined;
    const ac = new AbortController();
    page?.onStop(() => ac.abort());
    this.bulkStop = ac;
    const pools = new Map<string, RemoteClient[]>();
    const workers = Math.min(Math.max(1, this.settings.parallelConnections), n);
    let done = 0, next = 0;
    const failed: string[] = [];
    const inFlight = new Set<string>();
    const jobs = kind === 'download' && this.settings.batchDownloads ? Guard.batchJobs(rows, workers) : rows.map((row) => ({ row }));
    const STOPPED = Symbol('stopped');
    const stopped = new Promise<typeof STOPPED>((res) => ac.signal.addEventListener('abort', () => res(STOPPED), { once: true }));
    const waitNote = () => {
      if (!ac.signal.aborted || kind !== 'upload' || !inFlight.size) return;
      const [first] = inFlight;
      page?.stoppingNote(`Stopping: waiting for ${inFlight.size} upload${inFlight.size === 1 ? '' : 's'} in progress to finish (${first}${inFlight.size > 1 ? ', …' : ''}), so no server file is left half-written.`);
    };
    ac.signal.addEventListener('abort', () => {
      this.log(`Stop pressed: ${done} of ${n} files done, ${inFlight.size} in progress${kind === 'download' && inFlight.size ? ' (dropped, nothing written)' : ''}.`);
      waitNote();
    }, { once: true });
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `SFTP Guard: ${kind === 'download' ? 'downloading' : 'uploading'}` }, async (prog) => {
        /** One file on its own. False once Stop was pressed. */
        const doOne = async (r: Row, via: RemoteClient): Promise<boolean> => {
          prog.report({ message: r.t.rel });
          inFlight.add(r.t.rel);
          try {
            const bad = kind === 'download' && process.platform === 'win32' && !fs.existsSync(r.uri.fsPath) ? windowsNameProblem(r.t.rel) : undefined;
            if (bad) throw new Error(`Windows doesn't allow ${bad} in a file name`);
            const job = this.fileLock(r.uri.fsPath, () => work(r, via, ac.signal));
            // a download is dropped the moment Stop is pressed; an upload is always let finish
            const b = kind === 'download' ? await Promise.race([job, stopped]) : await job;
            if (b === STOPPED) { job.catch(() => { /* dropped after Stop */ }); return false; }
            done++;
            page?.step(r.t.rel, b);
          } catch (e: any) {
            failed.push(r.t.rel);
            this.log(`${kind === 'download' ? 'Download' : 'Upload'} of ${r.t.rel} failed: ${e.message}`);
            page?.step(r.t.rel, 0);
          } finally {
            inFlight.delete(r.t.rel);
            waitNote();
          }
          return !ac.signal.aborted;
        };

        /**
         * Many small files in one compressed stream: each is written as soon as it has arrived.
         * Whatever the stream didn't bring (or a server that can't do it) goes one by one.
         */
        const doBatch = async (b: Row[], via: RemoteClient): Promise<boolean> => {
          const byRel = new Map(b.map((r) => [r.t.rel, r] as const));
          for (const r of b) inFlight.add(r.t.rel);
          prog.report({ message: `${b.length} files in one batch` });
          let got: Set<string> | undefined;
          try {
            const p = via.downloadBatch(b[0].t.cfg.remotePath, b.map((r) => r.t.rel), async (rel, data) => {
              const r = byRel.get(rel)!;
              inFlight.delete(rel);
              if (ac.signal.aborted) return;
              try {
                await this.fileLock(r.uri.fsPath, () => this.writeLocal(r.uri, r.t, data));
                done++;
                page?.step(rel, data.length);
              } catch (e: any) {
                failed.push(rel);
                this.log(`Download of ${rel} failed: ${e.message}`);
                page?.step(rel, 0);
              }
            }, ac.signal);
            const res = await Promise.race([p, stopped]);
            if (res === STOPPED) { p.catch(() => { /* dropped after Stop */ }); return false; }
            got = res;
          } catch (e: any) {
            if (ac.signal.aborted) return false;
            this.log(`Batch download failed (${e.message}); downloading those ${b.length} files one by one.`);
          }
          for (const r of b) {
            if (got?.has(r.t.rel)) continue;
            inFlight.delete(r.t.rel);
            if (ac.signal.aborted || !(await doOne(r, via))) return false;
          }
          return true;
        };

        const worker = async (w: number) => {
          while (next < jobs.length && !ac.signal.aborted) {
            const j = jobs[next++];
            const first = 'batch' in j ? j.batch[0] : j.row;
            const via = await this.pooled(first.t.cfg, w, pools);
            const goOn = 'batch' in j ? await doBatch(j.batch, via) : await doOne(j.row, via);
            if (!goOn) break;
          }
        };
        await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, (_, w) => worker(w)));
      });
    } finally {
      for (const list of pools.values()) for (const c of new Set(list.slice(1))) if (c !== list[0]) c.close();
      if (this.bulkStop === ac) this.bulkStop = undefined;
    }
    const verb = kind === 'download' ? 'Downloaded' : 'Uploaded', where = kind === 'download' ? 'from the server' : 'to the server';
    let msg: string, status: 'ok' | 'stopped' | 'errors' = 'ok';
    if (ac.signal.aborted) { status = 'stopped'; msg = `Stopped. ${verb} ${done} of ${n} files ${where}; the others were not touched.`; this.log(msg); }
    else if (failed.length) { status = 'errors'; msg = `${verb} ${done} of ${n} files. ${failed.length} failed: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? ', …' : ''} (details in the SFTP Guard output).`; }
    else msg = `${verb} ${files} ${where}.`;
    await this.flushBases();
    if (page) page.finish(msg, status);
    else if (status === 'ok') vscode.window.showInformationMessage(msg);
    else vscode.window.showWarningMessage(msg);
  }

  // ---------------------------------------------------------------- sftp.json uploadOnSave clash

  // ---------------------------------------------------------------- settings helpers

  /** Ask for a display name once, if we'd otherwise show a generic Windows user name. */
  private async askNameOnce() {
    const s = this.settings;
    if (!s.enabled || !s.changelogEnabled || s.yourName.trim() || !this.allConfigs().length) return;
    if (this.ctx.globalState.get('askedName')) return;
    let git = '';
    try { git = execFileSync('git', ['config', '--global', 'user.name'], { timeout: 2000, windowsHide: true }).toString().trim(); } catch { /* no git */ }
    if (git) return; // a real name is already available
    await this.ctx.globalState.update('askedName', true);
    let fallback = 'you';
    try { fallback = os.userInfo().username; } catch { /* ignore */ }
    const name = await vscode.window.showInputBox({
      title: 'SFTP Guard: your name',
      prompt: `Shown to your teammate in Team Changes, e.g. "Paul uploaded index.php". Right now you'd appear as "${fallback}".`,
      placeHolder: 'Your name', ignoreFocusOut: true,
    });
    if (name?.trim()) await vscode.workspace.getConfiguration('sftpGuard').update('yourName', name.trim(), vscode.ConfigurationTarget.Global);
  }

  /**
   * Saving a file SFTP Guard doesn't check because sftp.json's own ignore is not
   * involved but the user's Ignore list / .gitignore is: those are NOT uploaded.
   */
  private async plainUpload(uri: vscode.Uri) {
    if (uri.scheme !== 'file') return;
    const cfg = configForFile(this.allConfigs(), uri.fsPath);
    if (!cfg) return;
    const rel = relPath(cfg, uri.fsPath);
    if (cfg.sftpIgnoreMatcher.ignores(rel)) return; // sftp.json says never upload
    if (isProtected(cfg, rel)) {
      this.log(`Not uploaded: ${rel} is ${this.protectReason(cfg, rel)}`);
      vscode.window.setStatusBarMessage(`$(circle-slash) Saved locally only: ${path.basename(uri.fsPath)} is ignored, not uploaded`, 6000);
      if (!this.protectedNoticeShown.has(rel)) {
        this.protectedNoticeShown.add(rel);
        vscode.window.showInformationMessage(
          `${rel} was saved but not uploaded: it's ${this.protectReason(cfg, rel)}.`, 'Upload Once…')
          .then((p) => p && this.uploadOnce(uri));
      }
      return;
    }
    try {
      this.refuseNeverUpload(cfg, rel);
      await this.client(cfg).writeFile(remotePathFor(cfg, rel), fs.readFileSync(uri.fsPath));
      this.log(`Uploaded ${rel} (ignored by SFTP Guard: no check)`);
      vscode.window.setStatusBarMessage(`$(cloud-upload) Uploaded ${path.basename(uri.fsPath)} (not checked: ignored)`, 3000);
    } catch (e: any) {
      vscode.window.showErrorMessage(`SFTP Guard: upload of ${rel} failed: ${e.message}`);
    }
  }

  private protectedNoticeShown = new Set<string>();

  private protectReason(cfg: SftpConfig, rel: string): string {
    const mine = ignore().add([...this.settings.ignore, ...this.settings.neverUpload].map((p) => p.trim().replace(/\\/g, '/')).filter(Boolean));
    return mine.ignores(rel) ? 'ignored by SFTP Guard' : 'in .gitignore';
  }

  /** Deliberately upload a protected file once (server copy is backed up first). */
  /** Last check before any upload: .vscode (sftp.json), .git and sftp.json's ignore list never leave this PC. */
  private refuseNeverUpload(cfg: SftpConfig, rel: string) {
    if (neverUpload(cfg, rel)) throw new Error(`${rel} is never uploaded (it is in .vscode, .git or sftp.json's ignore list)`);
  }

  private async uploadOnce(uri: vscode.Uri) {
    const cfg = configForFile(this.allConfigs(), uri.fsPath);
    if (!cfg) return;
    const rel = relPath(cfg, uri.fsPath);
    if (neverUpload(cfg, rel)) {
      vscode.window.showInformationMessage(`${rel} is never uploaded: files in .vscode (like sftp.json with your password), .git, and sftp.json's ignore list always stay on this PC.`);
      return;
    }
    const ok = await vscode.window.showWarningMessage(`Upload ${rel} to the server?`, {
      modal: true,
      detail: `This file is ${this.protectReason(cfg, rel)}, so it is normally never uploaded. Uploading replaces the server's copy (it is backed up first). It stays ignored afterwards.`,
    }, 'Upload Once');
    if (ok !== 'Upload Once') return;
    const t: Target = { cfg, rel, remotePath: remotePathFor(cfg, rel) };
    await this.fileLock(uri.fsPath, async () => {
      const data = fs.readFileSync(uri.fsPath);
      const remote = await this.client(cfg).hashFile(t.remotePath, false);
      const old = remote !== null ? await this.backupServerCopy(t, remote, 'protected file, uploaded once') : null;
      this.refuseNeverUpload(cfg, rel);
      await this.client(cfg).writeFile(t.remotePath, data);
      this.backup(t, 'uploaded', data, 'protected file, uploaded once');
      await this.recordChange(t, data, remote, old, false);
    });
    vscode.window.showInformationMessage(`Uploaded ${rel} once. It stays ignored for future saves.`);
  }

  /** Explorer right-click: add folders/files to the Ignore or Never Upload list. */
  private async ignorePaths(kind: 'ignore' | 'neverUpload', clicked?: any, selected?: any[]) {
    const uris = Guard.clickedUris(clicked, selected);
    if (!uris.length) return;
    const add: string[] = [];
    for (const u of uris) {
      const cfg = configForFile(this.allConfigs(), u.fsPath);
      if (!cfg) continue;
      let isDir = false;
      try { isDir = fs.statSync(u.fsPath).isDirectory(); } catch { /* gone */ }
      add.push(relPath(cfg, u.fsPath) + (isDir ? '/' : ''));
    }
    if (!add.length) { vscode.window.showInformationMessage('That is outside the folder covered by .vscode/sftp.json.'); return; }
    const list = [...new Set([...this.settings[kind], ...add])];
    await vscode.workspace.getConfiguration('sftpGuard').update(kind, list, vscode.ConfigurationTarget.Workspace);
    vscode.window.showInformationMessage(`SFTP Guard now ignores ${add.join(', ')}: not checked and not uploaded. Undo with "Manage Ignored Files".`);
  }

  /** Files from a right-click: Explorer passes Uris, the SFTP Guard panel passes its rows. */
  private static clickedUris(clicked?: any, selected?: any[]): vscode.Uri[] {
    const list = selected?.length ? selected : clicked ? [clicked] : [];
    return list.map((a) => uriFromArg(a)).filter((u): u is vscode.Uri => !!u && u.scheme === 'file');
  }

  /** Turn "sql", ".sql" or "*.sql" into the pattern "*.sql". */
  private static extPattern(v: string): string | undefined {
    const e = v.trim().replace(/^\*?\.?/, '').toLowerCase();
    return /^[\w.+-]+$/.test(e) ? `*.${e}` : undefined;
  }

  /** Explorer right-click on a file: ignore every file with the same extension. */
  private async ignoreExtensions(clicked?: any, selected?: any[]) {
    const uris = Guard.clickedUris(clicked, selected);
    const add = [...new Set(uris.map((u) => path.extname(u.fsPath)).filter(Boolean).map((e) => Guard.extPattern(e)!).filter(Boolean))];
    if (!add.length) { vscode.window.showInformationMessage('That file has no extension. Use "SFTP Guard: Ignore" to ignore just this file.'); return; }
    const list = [...new Set([...this.settings.ignore, ...add])];
    await vscode.workspace.getConfiguration('sftpGuard').update('ignore', list, vscode.ConfigurationTarget.Workspace);
    const names = add.map((p) => p.slice(1)).join(', ');
    vscode.window.showInformationMessage(`SFTP Guard now ignores all ${names} files: not checked and not uploaded. Undo with "Manage Ignored Files".`);
  }

  private async manageIgnored() {
    const s = this.settings;
    const current = [...new Set([...s.ignore, ...s.neverUpload])];
    type It = vscode.QuickPickItem & { add?: boolean; addExt?: boolean };
    const gitInfo = this.allConfigs().reduce((n, c) => n + c.gitignoreCount, 0);
    const items: It[] = [
      ...current.map((p): It => ({ label: p, picked: true, description: /^\*\.[\w.+-]+$/.test(p) ? `all ${p.slice(1)} files` : undefined })),
      { label: '$(add) Add a folder, file or pattern…', add: true },
      { label: '$(symbol-file) Add a file type…', description: 'e.g. .sql or .md', addExt: true },
    ];
    const qp = await vscode.window.showQuickPick(items, {
      canPickMany: true, title: 'Ignored by SFTP Guard: not checked, not uploaded (untick to remove)',
      placeHolder: s.respectGitignore ? `Files in .gitignore are ignored too (${gitInfo} rule${gitInfo === 1 ? '' : 's'} found).` : '.gitignore is not used (sftpGuard.respectGitignore is off).',
    });
    if (!qp) return;
    const next = qp.filter((i) => !i.add && !i.addExt).map((i) => i.label);
    if (qp.some((i) => i.addExt)) {
      const v = await vscode.window.showInputBox({
        title: 'Ignore a file type', prompt: 'Extensions, separated by spaces or commas. Example: .sql .md .log', ignoreFocusOut: true,
        validateInput: (t) => t.split(/[\s,]+/).filter(Boolean).every((x) => Guard.extPattern(x)) ? undefined : 'Use extensions like .sql or md',
      });
      for (const x of (v ?? '').split(/[\s,]+/).filter(Boolean)) { const p = Guard.extPattern(x); if (p) next.push(p); }
    }
    if (qp.some((i) => i.add)) {
      const v = await vscode.window.showInputBox({ title: 'Ignore', prompt: 'Relative to the project. Examples: logs/   public/gallery/   config.php   *.log', ignoreFocusOut: true });
      if (v?.trim()) next.push(v.trim());
    }
    const conf = vscode.workspace.getConfiguration('sftpGuard');
    await conf.update('ignore', [...new Set(next)], vscode.ConfigurationTarget.Workspace);
    if (s.neverUpload.length) await conf.update('neverUpload', undefined, vscode.ConfigurationTarget.Workspace);
  }

  private async switchProfile() {
    const withProfiles = this.allConfigs().filter((c) => c.profiles.length);
    if (!withProfiles.length) {
      const pick = await vscode.window.showInformationMessage('Your .vscode/sftp.json has no "profiles", so there is only one server.', 'Open sftp.json');
      if (pick) {
        const folder = [...this.configs.keys()][0];
        if (folder) await vscode.window.showTextDocument(vscode.Uri.file(path.join(folder, '.vscode', 'sftp.json')));
      }
      return;
    }
    const cfg = withProfiles[0];
    const pick = await vscode.window.showQuickPick(cfg.profiles.map((p) => ({ label: p, description: p === cfg.profile ? 'current' : '' })), { title: 'Which server should SFTP Guard watch?' });
    if (!pick || pick.label === cfg.profile) return;
    await vscode.workspace.getConfiguration('sftpGuard').update('profile', pick.label, vscode.ConfigurationTarget.Workspace);
    vscode.window.showInformationMessage(`SFTP Guard now watches profile "${pick.label}". (The SFTP extension has its own profile switch: "SFTP: Set Profile".)`);
  }

  private async warnAboutSftpUploadOnSave() {
    if (!this.settings.enabled || !this.settings.uploadOnSave) return;
    const clash = this.allConfigs().filter((c) => c.uploadOnSave);
    if (!clash.length) return;
    const OFF = 'Use SFTP Guard (recommended)', KEEP = 'Keep the SFTP extension';
    this.log('Asking who should upload on save (uploadOnSave is on in sftp.json)');
    const pick = await vscode.window.showWarningMessage(
      'Who should upload your files when you save?',
      {
        modal: true,
        detail: 'Right now the SFTP extension uploads every save straight away. It never checks whether your teammate changed the file first, so it can overwrite their work, and SFTP Guard can\'t stop it.\n\n'
          + '"Use SFTP Guard": saving still uploads automatically, but only after checking the server. If your teammate changed the file, you\'re asked first. (This sets "uploadOnSave": false in .vscode/sftp.json; nothing else changes.)\n\n'
          + '"Keep the SFTP extension": nothing changes, and SFTP Guard can only warn you after an overwrite has happened.',
      },
      OFF, KEEP);
    this.log(`Upload-on-save choice: ${pick ?? 'dismissed'}`);
    if (pick === KEEP) {
      await vscode.workspace.getConfiguration('sftpGuard').update('uploadOnSave', false, vscode.ConfigurationTarget.Workspace);
    } else if (pick === OFF) {
      for (const [root, cfgs] of this.configs) {
        const file = path.join(root, '.vscode', 'sftp.json');
        let text = fs.readFileSync(file, 'utf8');
        for (const c of cfgs.filter((x) => x.uploadOnSave)) {
          const edits = jsonc.modify(text, c.isArray ? [c.index, 'uploadOnSave'] : ['uploadOnSave'], false, { formattingOptions: { insertSpaces: true, tabSize: 4 } });
          text = jsonc.applyEdits(text, edits);
        }
        fs.writeFileSync(file, text);
      }
      vscode.window.showInformationMessage('Done. Your saves are now uploaded by SFTP Guard, after a server check. Your teammate should install SFTP Guard and choose the same.');
    }
  }

  // ---------------------------------------------------------------- UI helpers

  private setInfo(key: string, fi: FileInfo) {
    this.info.set(key, fi);
    if (this.scan && fi.state !== 'checking' && fi.state !== 'offline') {
      const row = this.scan.get(key);
      if (row) {
        if (fi.state === 'synced') this.scan.remove(key);
        else row.state = fi.state;
      } else if (fi.state !== 'synced') {
        const uri = vscode.Uri.file(key);
        const t = this.target(uri);
        if (t) this.scan.add({ t, state: fi.state, rel: t.rel, uri });
      }
    }
    this.fire();
    if (vscode.window.activeTextEditor?.document.uri.fsPath === key) this.updateStatus();
  }

  private updateStatus() {
    const ed = vscode.window.activeTextEditor;
    if (!this.settings.enabled || !ed || !this.target(ed.document.uri)) { this.status.hide(); return; }
    const key = ed.document.uri.fsPath;
    const fi = this.info.get(key);
    const bypassed = this.bypass.has(key);
    const state = fi?.state ?? 'checking';
    this.status.text = bypassed && isBlocking(state as SyncState) ? '$(unlock) Overwrite on save' : `${ICON[state]} ${SHORT[state]}`;
    this.status.tooltip = `SFTP Guard: ${fi ? labelFor(fi) : 'checking…'}${bypassed ? '\nEdit-anyway is on: your next save overwrites the server.' : ''}\nClick for actions.`;
    const bad = isBlocking(state as SyncState) || state === 'offline';
    this.status.backgroundColor = bad && !bypassed ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : state === 'localAhead' || state === 'deletedOnServer' || bypassed ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.status.show();
  }

  logLine(m: string) { this.log(m); }

  private log(m: string) {
    this.out.appendLine(`[${new Date().toLocaleTimeString()}] ${m}`);
  }

  dispose() {
    if (this.fireTimer) clearTimeout(this.fireTimer);
    for (const ac of this.liveTails.values()) ac.abort();
    this.liveWatcher?.dispose();
    this.liveStatus.dispose();
    if (this.editSweep) clearInterval(this.editSweep);
    if (this.timer) clearInterval(this.timer);
    if (this.scanTimer) clearInterval(this.scanTimer);
    for (const c of this.clients.values()) c.close();
    this.disposables.forEach((d) => d.dispose());
    this.status.dispose();
    this.view.dispose();
    this.out.dispose();
  }
}

const ICON: Record<string, string> = {
  synced: '$(check)', localAhead: '$(cloud-upload)', serverNewer: '$(cloud-download)', conflict: '$(error)',
  unknown: '$(question)', newLocal: '$(new-file)', deletedOnServer: '$(trash)', onlyOnServer: '$(cloud)',
  offline: '$(debug-disconnect)', checking: '$(sync~spin)',
};
const SHORT: Record<string, string> = {
  synced: 'Synced', localAhead: 'Not uploaded', serverNewer: 'Server newer', conflict: 'Conflict',
  unknown: 'Differs', newLocal: 'New file', deletedOnServer: 'Deleted on server', onlyOnServer: 'Only on server',
  offline: 'Offline', checking: 'Checking',
};

function labelFor(fi: FileInfo): string {
  if (fi.state === 'offline') return `can't reach server (${fi.error})`;
  if (fi.state === 'checking') return 'checking…';
  return STATE_LABEL[fi.state];
}

function short(h: string | null | undefined) {
  return h ? h.slice(0, 8) : String(h);
}

const ACTION_LABEL: Record<BackupAction, string> = {
  'uploaded': 'Uploaded', 'downloaded': 'Downloaded', 'server-replaced': 'Server copy before overwrite',
  'local-replaced': 'Local copy before download', 'restored-over': 'Local copy before restore',
};
const ACTION_ICON: Record<BackupAction, string> = {
  'uploaded': '$(cloud-upload)', 'downloaded': '$(cloud-download)', 'server-replaced': '$(server)',
  'local-replaced': '$(file)', 'restored-over': '$(history)',
};

function fmtSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
