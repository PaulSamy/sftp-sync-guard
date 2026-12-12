// Self-update from GitHub Releases: the release workflow attaches a .vsix to each
// tagged release; this checks the latest one and installs it on request.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isNewer } from './core/version';
import { fetchFollow, redirectTarget, withRetry, changelogSection } from './core/http';
import { UpdatePanel } from './updatePanel';

const TOKEN_KEY = 'sftpGuard.githubToken';
const LAST_CHECK = 'sftpGuard.lastUpdateCheck';
const SKIPPED = 'sftpGuard.skippedVersion';
const EVERY = 6 * 60 * 60 * 1000; // check for a new version every 6 hours

interface Release { tag_name: string; name: string; html_url: string; body?: string; assets: { name: string; url: string; browser_download_url?: string }[]; }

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

  async check(manual: boolean): Promise<void> {
    const repo = this.repo;
    if (!repo) { if (manual) vscode.window.showWarningMessage('SFTP Guard: no GitHub repo configured (sftpGuard.updateRepo).'); return; }
    // A manual check while the update page is already open just brings it back (no network needed).
    if (manual && UpdatePanel.revealCurrent()) return;
    let rel: Release;
    try {
      rel = await this.latestRelease(repo);
      await this.ctx.globalState.update(LAST_CHECK, Date.now());
    } catch (e: any) {
      this.log(`Update check failed: ${e.message}`);
      if (manual) {
        const AGAIN = 'Try again', PAGE = 'Open releases page';
        const why = /404/.test(e.message)
          ? 'GitHub says the repo was not found. If it is private, run "SFTP Guard: Set GitHub Token".'
          : `Couldn't reach GitHub (${e.message}). This is usually a short network hiccup.`;
        const pick = await vscode.window.showWarningMessage(`SFTP Guard: update check failed. ${why}`, AGAIN, PAGE);
        if (pick === AGAIN) return this.check(true);
        if (pick === PAGE) vscode.env.openExternal(vscode.Uri.parse(`https://github.com/${repo}/releases/latest`));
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

  /**
   * The latest release. Tries the GitHub API (with retries); if that keeps failing, falls back to
   * github.com itself: /releases/latest redirects to the newest tag, the .vsix has a fixed URL, and
   * the notes come from that tag's CHANGELOG.md.
   */
  private async latestRelease(repo: string): Promise<Release> {
    try {
      return await withRetry(async () => JSON.parse((await this.get(`https://api.github.com/repos/${repo}/releases/latest`, 'application/vnd.github+json', 10000)).toString('utf8')), 3);
    } catch (apiErr: any) {
      if (/^HTTP 404$/.test(apiErr.message) && (await this.ctx.secrets.get(TOKEN_KEY)) === undefined) throw apiErr;
      this.log(`GitHub API unreachable (${apiErr.message}), trying github.com`);
      try {
        const target = await withRetry(() => redirectTarget(`https://github.com/${repo}/releases/latest`), 2);
        const tag = target && /\/releases\/tag\/([^/?#]+)/.exec(target)?.[1];
        if (!tag) throw new Error('no release found');
        const version = decodeURIComponent(tag).replace(/^v/, '');
        const name = `${this.ctx.extension.packageJSON.name}-${version}.vsix`;
        let body = '';
        try {
          const md = (await fetchFollow(`https://raw.githubusercontent.com/${repo}/${tag}/CHANGELOG.md`, 'text/plain', undefined, 3, { timeout: 8000 })).toString('utf8');
          body = changelogSection(md, version);
        } catch { /* notes are optional */ }
        const download = `https://github.com/${repo}/releases/download/${tag}/${name}`;
        return { tag_name: decodeURIComponent(tag), name: tag, html_url: target!, body, assets: [{ name, url: download, browser_download_url: download }] };
      } catch (e: any) {
        throw new Error(apiErr.message === e.message ? e.message : `${apiErr.message}; github.com: ${e.message}`);
      }
    }
  }

  private async install(rel: Release, version: string, page: UpdatePanel) {
    const asset = rel.assets.find((a) => a.name.endsWith('.vsix'));
    if (!asset) { page.failed('That release has no .vsix file attached. Try again in a few minutes, the release may still be building.'); return; }
    try {
      page.phase(`Downloading v${version}…`);
      // Public repo: the plain download link (github.com). Private repo: the API link, which takes the token.
      const token = await this.ctx.secrets.get(TOKEN_KEY);
      const url = !token && asset.browser_download_url ? asset.browser_download_url : asset.url;
      const data = await withRetry(() => this.get(url, 'application/octet-stream', 60000), 3);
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

  private async get(url: string, accept: string, timeout = 20000): Promise<Buffer> {
    const token = await this.ctx.secrets.get(TOKEN_KEY);
    return fetchFollow(url, accept, token, 5, { timeout });
  }
}
