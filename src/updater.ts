// Self-update from GitHub Releases: the release workflow attaches a .vsix to each
// tagged release; this checks the latest one and installs it on request.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isNewer } from './core/version';
import { fetchFollow } from './core/http';
import { UpdatePanel } from './updatePanel';

const TOKEN_KEY = 'sftpGuard.githubToken';
const LAST_CHECK = 'sftpGuard.lastUpdateCheck';
const SKIPPED = 'sftpGuard.skippedVersion';
const EVERY = 6 * 60 * 60 * 1000; // check for a new version every 6 hours

interface Release { tag_name: string; name: string; html_url: string; body?: string; assets: { name: string; url: string }[]; }

export class Updater {
  /** True while an update is downloading/installing: never run two installs at once. */
  private installing = false;
  constructor(private ctx: vscode.ExtensionContext, private log: (m: string) => void) {}

  get current(): string { return this.ctx.extension.packageJSON.version; }

  get repo(): string | undefined {
    const setting = vscode.workspace.getConfiguration('sftpGuard').get<string>('updateRepo');
    if (setting) return setting;
    const url: string | undefined = this.ctx.extension.packageJSON.repository?.url;
    const m = url && /github\.com[/:]([^/]+\/[^/.]+)/.exec(url);
    return m ? m[1] : undefined;
  }

  register(): vscode.Disposable[] {
    return [
      vscode.commands.registerCommand('sftpGuard.checkForUpdates', () => this.check(true)),
      vscode.commands.registerCommand('sftpGuard.setGithubToken', async () => {
        const t = await vscode.window.showInputBox({
          prompt: 'GitHub token with read access to the repo (only needed if the repo is private). Leave empty to remove.',
          password: true, ignoreFocusOut: true,
        });
        if (t === undefined) return;
        if (t) await this.ctx.secrets.store(TOKEN_KEY, t); else await this.ctx.secrets.delete(TOKEN_KEY);
        vscode.window.showInformationMessage(t ? 'GitHub token saved.' : 'GitHub token removed.');
      }),
    ];
  }

  /** Always checks when VS Code starts; after that, hourly ticks check GitHub at most every 6 hours. */
  async autoCheck(startup = false) {
    if (!vscode.workspace.getConfiguration('sftpGuard').get<boolean>('checkForUpdates', true)) return;
    const last = this.ctx.globalState.get<number>(LAST_CHECK, 0);
    if (!startup && Date.now() - last < EVERY) return;
    await this.check(false);
  }

  async check(manual: boolean) {
    const repo = this.repo;
    if (!repo) { if (manual) vscode.window.showWarningMessage('SFTP Guard: no GitHub repo configured (sftpGuard.updateRepo).'); return; }
    let rel: Release;
    try {
      rel = JSON.parse((await this.get(`https://api.github.com/repos/${repo}/releases/latest`, 'application/vnd.github+json')).toString('utf8'));
      await this.ctx.globalState.update(LAST_CHECK, Date.now());
    } catch (e: any) {
      this.log(`Update check failed: ${e.message}`);
      if (manual) {
        const hint = /404/.test(e.message) ? ' If the repo is private, run "SFTP Guard: Set GitHub Token".' : '';
        vscode.window.showWarningMessage(`SFTP Guard: update check failed (${e.message}).${hint}`);
      }
      return;
    }
    const latest = rel.tag_name.replace(/^v/, '');
    this.log(`Update check: installed ${this.current}, latest ${latest}`);
    if (!isNewer(latest, this.current)) {
      if (manual) vscode.window.showInformationMessage(`SFTP Guard is up to date (v${this.current}).`);
      return;
    }
    if (!manual && this.ctx.globalState.get(SKIPPED) === latest) return;

    // The whole flow (what's new → install → progress → reload) happens on one page in the editor.
    if (this.installing) return; // an install is already running; don't replace its page
    const page = UpdatePanel.show({ current: this.current, latest, notes: rel.body ?? '' }, async (choice) => {
      if (choice === 'notes') vscode.env.openExternal(vscode.Uri.parse(rel.html_url));
      else if (choice === 'skip') await this.ctx.globalState.update(SKIPPED, latest);
      else if (choice === 'reload') vscode.commands.executeCommand('workbench.action.reloadWindow');
      else if (choice === 'later') page.dispose();
      else if (choice === 'install' && !this.installing) {
        this.installing = true;
        try { await this.install(rel, latest, page); } finally { this.installing = false; }
      }
    });
  }

  private async install(rel: Release, version: string, page: UpdatePanel) {
    const asset = rel.assets.find((a) => a.name.endsWith('.vsix'));
    if (!asset) { page.failed('That release has no .vsix file attached. Try again in a few minutes, the release may still be building.'); return; }
    try {
      page.phase(`Downloading v${version}…`);
      const data = await this.get(asset.url, 'application/octet-stream');
      const file = path.join(os.tmpdir(), asset.name);
      await fs.promises.writeFile(file, data);
      page.phase('Installing…');
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
    } catch (e: any) {
      this.log(`Update failed: ${e.message}`);
      page.failed(`Error: ${e.message}`);
      return;
    }
    page.installed(version);
  }

  private async get(url: string, accept: string): Promise<Buffer> {
    const token = await this.ctx.secrets.get(TOKEN_KEY);
    return fetchFollow(url, accept, token, 5);
  }
}
