import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as jsonc from 'jsonc-parser';
import { SftpConfig, parseSftpJson, configForFile, relPath, isIgnored, remotePathFor } from './core/config';
import { RemoteClient, Credentials, hashLocalTree } from './core/remote';
import { Updater } from './updater';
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

interface Target { cfg: SftpConfig; rel: string; remotePath: string; }
type Row = { t: Target; state: SyncState; uri: vscode.Uri; rel: string };

let guard: Guard | undefined;

export function activate(context: vscode.ExtensionContext) {
  guard = new Guard(context);
  context.subscriptions.push(guard);
  const updater = new Updater(context, (m) => guard?.logLine(m));
  context.subscriptions.push(...updater.register());
  setTimeout(() => updater.autoCheck(), 10000);
}

export function deactivate() {
  guard?.dispose();
}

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
  private saveLocks = new Map<string, Promise<void>>();
  private suppressSave = new Set<string>();
  private disposables: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;
  private scanTimer?: NodeJS.Timeout;
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private scan?: { rows: Row[]; total: number; at: number };
  private scanning?: Promise<void>;
  private serverErr = new Map<string, string>();
  private tree: GuardTreeProvider;
  private view: vscode.TreeView<any>;
  private deco = new GuardDecorations((p) => this.stateOf(p));

  constructor(private ctx: vscode.ExtensionContext) {
    this.status.command = 'sftpGuard.showActions';
    this.tree = new GuardTreeProvider(this);
    this.view = vscode.window.createTreeView('sftpGuard.status', { treeDataProvider: this.tree });
    this.loadConfigs();
    this.registerCommands();

    const w = vscode.workspace.createFileSystemWatcher('**/.vscode/sftp.json');
    w.onDidChange(() => this.reload()); w.onDidCreate(() => this.reload()); w.onDidDelete(() => this.reload());
    this.disposables.push(w,
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reload()),
      vscode.window.onDidChangeActiveTextEditor((e) => this.onActiveEditor(e)),
      vscode.window.onDidChangeWindowState((s) => s.focused && this.checkVisible()),
      vscode.workspace.onWillSaveTextDocument((e) => this.onWillSave(e)),
      vscode.workspace.onDidSaveTextDocument((d) => this.onDidSave(d)),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('sftpGuard') && this.restartPolling()),
      vscode.workspace.onDidCloseTextDocument(() => this.fire()),
      this.view.onDidChangeVisibility((e) => { if (e.visible && !this.scan && !this.scanning && this.allConfigs().length) this.checkAll(); }),
      this.view, this.changed,
      vscode.window.registerFileDecorationProvider(this.deco),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('sftpGuard.explorerBadges') && this.deco.refresh()),
    );
    this.fire();
    this.restartPolling();
    if (this.settings.enabled && this.settings.scanOnStartup && this.allConfigs().length) setTimeout(() => this.checkAll(), 3000);
    this.warnAboutSftpUploadOnSave();
    this.onActiveEditor(vscode.window.activeTextEditor);
  }

  // ---------------------------------------------------------------- config

  private get settings() {
    const c = vscode.workspace.getConfiguration('sftpGuard');
    return {
      enabled: c.get<boolean>('enabled', true),
      uploadOnSave: c.get<boolean>('uploadOnSave', true),
      pollInterval: c.get<number>('pollInterval', 20),
      ignoreLineEndings: c.get<boolean>('ignoreLineEndings', false),
      scanPrune: c.get<string[]>('scanPrune', ['.git', 'node_modules']),
      scanOnStartup: c.get<boolean>('scanOnStartup', true),
      scanInterval: c.get<number>('scanInterval', 10),
      profile: c.get<string>('profile', ''),
    };
  }

  private loadConfigs() {
    this.configs.clear();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const file = path.join(folder.uri.fsPath, '.vscode', 'sftp.json');
      if (!fs.existsSync(file)) continue;
      try {
        const cfgs = parseSftpJson(fs.readFileSync(file, 'utf8'), folder.uri.fsPath, this.settings.profile || undefined)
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
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
    this.info.clear();
    this.prompted.clear();
    this.serverErr.clear();
    this.scan = undefined;
    this.loadConfigs();
    this.fire();
    this.checkVisible();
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
  private getBase(t: Target) { return this.ctx.workspaceState.get<string>(this.baseKey(t)); }
  private setBase(t: Target, h: string | null | undefined) { return this.ctx.workspaceState.update(this.baseKey(t), h ?? undefined); }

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
      this.check(e.document.uri, true);
    }
  }

  private restartPolling() {
    if (this.timer) clearInterval(this.timer);
    const s = this.settings.pollInterval;
    if (s > 0) this.timer = setInterval(() => vscode.window.state.focused && this.checkVisible(), s * 1000);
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
    if (!t) return;
    const prev = this.saveLocks.get(key) ?? Promise.resolve();
    const next = prev.then(() => this.guardedUpload(doc.uri, t)).catch((e) => {
      this.log(`Upload of ${t.rel} failed: ${e.message}`);
      vscode.window.showErrorMessage(`SFTP Guard: upload of ${t.rel} failed: ${e.message}`);
    });
    this.saveLocks.set(key, next);
  }

  private async guardedUpload(uri: vscode.Uri, t: Target, force = false) {
    const key = uri.fsPath;
    const ile = this.settings.ignoreLineEndings;
    const data = fs.readFileSync(key);
    const local = sha256(data, ile);
    this.setInfo(key, { state: 'checking', checkedAt: 0 });
    const remote = await this.client(t.cfg).hashFile(t.remotePath, ile);
    const base = this.getBase(t);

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
      await this.client(t.cfg).writeFile(t.remotePath, data);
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
    const data = await this.client(t.cfg).readFile(t.remotePath);
    if (data === null) { vscode.window.showWarningMessage(`${t.rel} does not exist on the server.`); return; }
    await this.writeLocal(uri, t, data);
    vscode.window.setStatusBarMessage(`$(cloud-download) Synced ${path.basename(uri.fsPath)} from server`, 3000);
  }

  private async writeLocal(uri: vscode.Uri, t: Target, data: Buffer) {
    const key = uri.fsPath;
    await fs.promises.mkdir(path.dirname(key), { recursive: true });
    await fs.promises.writeFile(key, data);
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
    await this.guardedUpload(uri, t, true);
  }

  private registerCommands() {
    const withUri = (fn: (u: vscode.Uri) => any) => (u?: any) => {
      const uri = uriFromArg(u) ?? vscode.window.activeTextEditor?.document.uri;
      if (!uri) return;
      if (!this.target(uri)) { vscode.window.showInformationMessage('This file is not covered by .vscode/sftp.json (or is ignored).'); return; }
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
    reg('sftpGuard.downloadGroup', (n: any) => this.bulkDownload(this.rowsOf(n)).catch((e) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`)));
    reg('sftpGuard.uploadGroup', (n: any) => this.bulkUpload(this.rowsOf(n)).catch((e) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`)));
    reg('sftpGuard.reconnect', () => { this.creds.clear(); this.reload(); });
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

  private checkAll(manual = false): Promise<void> {
    if (this.scanning) return this.scanning;
    this.scanning = this.runScan()
      .catch((e) => {
        this.log(`Check all failed: ${e.message}`);
        if (manual) vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`);
      })
      .finally(() => { this.scanning = undefined; this.fire(); });
    this.fire();
    return this.scanning;
  }

  private async runScan() {
    const cfgs = this.allConfigs();
    if (!cfgs.length) { vscode.window.showInformationMessage('No SFTP config found in .vscode/sftp.json.'); return; }
    const s = this.settings;
    const rows: Row[] = [];
    let total = 0;

    await vscode.window.withProgress({ location: { viewId: 'sftpGuard.status' } }, async () => {
      for (const cfg of cfgs) {
        let remoteAll: Map<string, string>;
        try {
          remoteAll = await this.client(cfg).hashTree(cfg.remotePath, s.scanPrune, s.ignoreLineEndings);
          this.serverErr.delete(cfg.key);
        } catch (e: any) {
          this.serverErr.set(cfg.key, e.message);
          throw e;
        }
        const ign = (rel: string) => isIgnored(cfg, rel);
        const local = await hashLocalTree(cfg.contextAbs, s.scanPrune, ign, s.ignoreLineEndings);
        const remote = new Map([...remoteAll].filter(([rel]) => !ign(rel)));
        const keys = new Set([...local.keys(), ...remote.keys()]);
        for (const rel of keys) {
          total++;
          const t: Target = { cfg, rel, remotePath: remotePathFor(cfg, rel) };
          const l = local.get(rel) ?? null, r = remote.get(rel) ?? null;
          const state = classify(l, r, this.getBase(t));
          if (state === 'synced') { if (r) await this.setBase(t, r); continue; }
          rows.push({ t, state, rel, uri: vscode.Uri.file(path.join(cfg.contextAbs, ...rel.split('/'))) });
        }
      }
    });

    this.scan = { rows, total, at: Date.now() };
    this.log(`Check all: ${total} files, ${rows.length} out of sync`);
    for (const r of rows) this.log(`  ${r.state.padEnd(15)} ${r.t.rel}`);
    this.checkVisible();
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

  private fire() {
    if (!this.tree) return;
    const n = this.tree.attentionCount();
    this.view.badge = n ? { value: n, tooltip: `${n} file(s) out of sync with the server` } : undefined;
    this.changed.fire();
    this.deco.refresh();
  }

  /** Freshest known state of a file: a single-file check beats the last full scan. */
  private stateOf(fsPath: string): SyncState | undefined {
    const fi = this.info.get(fsPath);
    if (fi && fi.state !== 'checking' && fi.state !== 'offline') return fi.state;
    return this.scan?.rows.find((r) => r.uri.fsPath === fsPath)?.state;
  }

  private async bulkDownload(rows: { t: Target; uri: vscode.Uri }[]) {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Downloading' }, async (prog) => {
      for (const r of rows) {
        prog.report({ message: r.t.rel });
        const data = await this.client(r.t.cfg).readFile(r.t.remotePath);
        if (data) await this.writeLocal(r.uri, r.t, data);
      }
    });
    vscode.window.showInformationMessage(`Downloaded ${rows.length} file(s) from the server.`);
  }

  private async bulkUpload(rows: { t: Target; uri: vscode.Uri }[]) {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Uploading' }, async (prog) => {
      for (const r of rows) { prog.report({ message: r.t.rel }); await this.guardedUpload(r.uri, r.t); }
    });
    vscode.window.showInformationMessage(`Uploaded ${rows.length} file(s).`);
  }

  // ---------------------------------------------------------------- sftp.json uploadOnSave clash

  private async warnAboutSftpUploadOnSave() {
    if (!this.settings.enabled || !this.settings.uploadOnSave) return;
    const clash = this.allConfigs().filter((c) => c.uploadOnSave);
    if (!clash.length) return;
    const OFF = 'Turn it off in sftp.json', KEEP = 'Keep SFTP uploading (warn only)';
    const pick = await vscode.window.showWarningMessage(
      'SFTP Guard: "uploadOnSave" is on in .vscode/sftp.json, so the SFTP extension uploads every save without checking the server first, and SFTP Guard cannot stop it. Let SFTP Guard do the uploading instead (it checks first)?',
      OFF, KEEP);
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
      vscode.window.showInformationMessage('Done. Saves are now uploaded by SFTP Guard after a server check. Tell your teammate to install SFTP Guard too.');
    }
  }

  // ---------------------------------------------------------------- UI helpers

  private setInfo(key: string, fi: FileInfo) {
    this.info.set(key, fi);
    if (this.scan && fi.state !== 'checking' && fi.state !== 'offline') {
      const i = this.scan.rows.findIndex((r) => r.uri.fsPath === key);
      if (i >= 0) {
        if (fi.state === 'synced') this.scan.rows.splice(i, 1);
        else this.scan.rows[i].state = fi.state;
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
