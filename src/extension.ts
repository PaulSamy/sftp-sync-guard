import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as jsonc from 'jsonc-parser';
import { SftpConfig, parseSftpJson, configForFile, relPath, isIgnored, remotePathFor } from './core/config';
import { RemoteClient, Credentials, hashLocalTree } from './core/remote';
import { Updater } from './updater';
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

class Guard implements vscode.Disposable {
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

  constructor(private ctx: vscode.ExtensionContext) {
    this.status.command = 'sftpGuard.showActions';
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
    );
    this.restartPolling();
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
    this.loadConfigs();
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
        const fi: FileInfo = { state, local, remote, checkedAt: Date.now() };
        this.setInfo(key, fi);
        this.log(`${t.rel}: ${state}  local=${short(local)} server=${short(remote)} base=${short(base)}`);
        return fi;
      } catch (e: any) {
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
    const withUri = (fn: (u: vscode.Uri) => any) => (u?: vscode.Uri) => {
      const uri = u instanceof vscode.Uri ? u : vscode.window.activeTextEditor?.document.uri;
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
    reg('sftpGuard.checkAll', () => this.checkAll().catch((e) => vscode.window.showErrorMessage(`SFTP Guard: ${e.message}`)));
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
      { label: '$(checklist) Check all files…', run: () => this.checkAll() },
    ];
    const p = await vscode.window.showQuickPick(items, { title: `${path.basename(uri.fsPath)} — ${fi ? labelFor(fi) : 'not checked yet'}` });
    await p?.run();
  }

  // ---------------------------------------------------------------- whole project

  private async checkAll() {
    const cfgs = this.allConfigs();
    if (!cfgs.length) { vscode.window.showInformationMessage('No SFTP config found in .vscode/sftp.json.'); return; }
    const s = this.settings;
    type Row = { t: Target; state: SyncState; uri: vscode.Uri };
    const rows: Row[] = [];
    let total = 0;

    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'SFTP Guard', cancellable: false }, async (prog) => {
      for (const cfg of cfgs) {
        prog.report({ message: `hashing server files (${cfg.host})…` });
        const remoteAll = await this.client(cfg).hashTree(cfg.remotePath, s.scanPrune, s.ignoreLineEndings);
        prog.report({ message: 'hashing local files…' });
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
          rows.push({ t, state, uri: vscode.Uri.file(path.join(cfg.contextAbs, ...rel.split('/'))) });
        }
      }
    });

    this.log(`Check all: ${total} files, ${rows.length} out of sync`);
    for (const r of rows) this.log(`  ${r.state.padEnd(15)} ${r.t.rel}`);
    this.checkVisible();
    if (!rows.length) { vscode.window.showInformationMessage(`SFTP Guard: all ${total} files match the server.`); return; }

    const order: SyncState[] = ['conflict', 'serverNewer', 'unknown', 'onlyOnServer', 'deletedOnServer', 'localAhead', 'newLocal'];
    rows.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.t.rel.localeCompare(b.t.rel));
    const pullable = rows.filter((r) => r.state === 'serverNewer' || r.state === 'onlyOnServer');
    const pushable = rows.filter((r) => r.state === 'localAhead' || r.state === 'newLocal');

    type Item = vscode.QuickPickItem & { run?: () => any };
    const items: Item[] = [];
    if (pullable.length) items.push({ label: `$(cloud-download) Download all ${pullable.length} newer/missing from server`, description: 'safe: only files you did not change', run: () => this.bulkDownload(pullable) });
    if (pushable.length) items.push({ label: `$(cloud-upload) Upload all ${pushable.length} of your un-uploaded changes`, description: 'safe: server copies unchanged since your last sync', run: () => this.bulkUpload(pushable) });
    if (items.length) items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    for (const r of rows) items.push({ label: `${ICON[r.state]} ${r.t.rel}`, description: STATE_LABEL[r.state], run: () => this.rowActions(r) });

    const pick = await vscode.window.showQuickPick(items, { title: `${rows.length} of ${total} files differ from the server`, matchOnDescription: true });
    await pick?.run?.();
  }

  private async rowActions(r: { t: Target; state: SyncState; uri: vscode.Uri }) {
    const items: (vscode.QuickPickItem & { run: () => any })[] = [];
    const onServer = r.state !== 'newLocal' && r.state !== 'deletedOnServer';
    const onLocal = r.state !== 'onlyOnServer';
    if (onServer && onLocal) items.push({ label: '$(diff) Compare', run: () => this.compare(r.uri) });
    if (onServer) items.push({ label: '$(cloud-download) Download from server', description: onLocal ? 'replace local copy' : '', run: () => this.bulkDownload([r]) });
    if (onLocal) items.push({ label: '$(cloud-upload) Upload to server', description: onServer ? 'overwrite server copy' : '', run: () => this.guardedUpload(r.uri, r.t, true) });
    if (onLocal) items.push({ label: '$(go-to-file) Open', run: () => vscode.window.showTextDocument(r.uri) });
    const p = await vscode.window.showQuickPick(items, { title: `${r.t.rel} — ${STATE_LABEL[r.state]}` });
    await p?.run();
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
    for (const c of this.clients.values()) c.close();
    this.disposables.forEach((d) => d.dispose());
    this.status.dispose();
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
