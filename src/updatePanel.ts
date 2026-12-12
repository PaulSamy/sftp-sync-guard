// Centre-page update flow: what's new → Install → progress → Reload, all on one editor page.
import * as vscode from 'vscode';
import * as crypto from 'crypto';

export type UpdateChoice = 'install' | 'skip' | 'later' | 'notes' | 'reload';

export class UpdatePanel {
  private static current?: UpdatePanel;
  private panel: vscode.WebviewPanel;
  private closed = false;

  /** Open (or reuse) the update page. `onChoice` receives the user's button clicks. */
  static show(info: { current: string; latest: string; notes: string }, onChoice: (c: UpdateChoice) => void): UpdatePanel {
    const prev = UpdatePanel.current;
    if (prev && !prev.closed) {
      prev.dispose();
    }
    const p = new UpdatePanel(info, onChoice);
    UpdatePanel.current = p;
    return p;
  }

  /** Bring an open update page to the front. False if there is none. */
  static revealCurrent(): boolean {
    const c = UpdatePanel.current;
    if (!c || c.closed) return false;
    c.panel.reveal(undefined, false);
    return true;
  }

  private constructor(info: { current: string; latest: string; notes: string }, onChoice: (c: UpdateChoice) => void) {
    this.panel = vscode.window.createWebviewPanel('sftpGuard.update', `SFTP Guard v${info.latest}`,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: true }, { enableScripts: true });
    const nonce = crypto.randomBytes(16).toString('base64');
    this.panel.webview.html = html(nonce, info.current, info.latest, renderNotes(info.notes));
    this.panel.webview.onDidReceiveMessage((m) => {
      if (m?.type !== 'choice') return;
      const c = m.choice as UpdateChoice;
      if (c === 'later' || c === 'skip') this.dispose();
      onChoice(c);
    });
    this.panel.onDidDispose(() => { this.closed = true; });
  }

  /** Switch the page to its progress view. */
  phase(text: string) { this.post({ type: 'phase', text }); }
  installed(version: string) { this.post({ type: 'installed', version }); }
  failed(message: string) { this.post({ type: 'failed', message }); }
  dispose() { if (!this.closed) this.panel.dispose(); }

  private post(m: any) { if (!this.closed) this.panel.webview.postMessage(m); }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Tiny, safe Markdown subset for release notes: headings, bullets, **bold**, `code`. Everything is escaped first. */
export function renderNotes(md: string): string {
  const inline = (t: string) => esc(t)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
  const out: string[] = [];
  let inList = false;
  for (const raw of md.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    if (li) { if (!inList) { out.push('<ul>'); inList = true; } out.push(`<li>${inline(li[1])}</li>`); continue; }
    if (inList) { out.push('</ul>'); inList = false; }
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) out.push(`<h3>${inline(h[1])}</h3>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (inList) out.push('</ul>');
  return out.join('\n') || '<p class="muted">No release notes.</p>';
}

function html(nonce: string, current: string, latest: string, notes: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  :root {
    --accent: var(--vscode-progressBar-background, #0e70c0);
    --ok: var(--vscode-testing-iconPassed, #3fb950);
    --bad: var(--vscode-errorForeground, #f85149);
    --muted: var(--vscode-descriptionForeground, #888);
    --line: var(--vscode-widget-border, rgba(128,128,128,.35));
    --card: var(--vscode-editorWidget-background, rgba(128,128,128,.06));
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 24px 0; }
  .wrap { width: min(600px, 92vw); text-align: center; }

  /* badge: version jump */
  .badge { position: relative; width: 132px; height: 132px; margin: 0 auto 22px; }
  .badge > svg { position: absolute; left: -25px; top: -25px; width: calc(100% + 50px); height: calc(100% + 50px); overflow: visible; }
  .badge circle { fill: none; stroke-width: 7; }
  .badge .bg { stroke: var(--line); }
  .badge .fg { stroke: var(--accent); stroke-linecap: round; stroke-dasharray: 80 234; filter: drop-shadow(0 0 5px var(--accent)); transform-origin: 60px 60px; opacity: 0; transition: opacity .3s, stroke .4s; }
  .badge .icon { position: absolute; inset: 0; display: grid; place-items: center; }
  .badge .icon svg { width: 54px; height: 54px; fill: none; stroke: var(--accent); stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; transition: stroke .4s; }
  .arrow { animation: bob 1.8s ease-in-out infinite; }
  @keyframes bob { 50% { transform: translateY(4px); } }
  .tick { display: none; stroke: var(--ok) !important; stroke-width: 5 !important; stroke-dasharray: 60; stroke-dashoffset: 60; }

  .working .badge .fg { opacity: 1; animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .done .badge .fg { opacity: 1; stroke-dasharray: 314 0; stroke: var(--ok); filter: drop-shadow(0 0 4px var(--ok)) drop-shadow(0 0 12px var(--ok)); }
  .done .arrow { display: none; } .done .tick { display: inline; animation: draw .55s .1s ease forwards; }
  .done .badge { animation: pop .5s ease; }
  .fail .badge .fg { opacity: 1; stroke-dasharray: 314 0; stroke: var(--bad); }
  .fail .badge .icon svg { stroke: var(--bad); } .fail .arrow { animation: none; }
  @keyframes draw { to { stroke-dashoffset: 0; } }
  @keyframes pop { 50% { transform: scale(1.06); } }

  h1 { font-size: 1.4rem; font-weight: 600; margin: 0 0 6px; }
  .ver { color: var(--muted); margin: 0 0 22px; font-variant-numeric: tabular-nums; }
  .ver b { color: var(--vscode-foreground); font-weight: 600; }
  .notes { text-align: left; background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 6px 20px; max-height: 46vh; overflow: auto; font-size: .92rem; line-height: 1.5; }
  .notes h3 { font-size: .95rem; margin: 14px 0 4px; }
  .notes ul { padding-left: 18px; margin: 10px 0; } .notes li { margin: 6px 0; }
  .notes code { font-family: var(--vscode-editor-font-family); font-size: .88em; background: rgba(128,128,128,.15); padding: 1px 5px; border-radius: 3px; }
  .notes .muted { color: var(--muted); }
  .status { min-height: 1.4em; margin: 18px 0 0; color: var(--muted); }
  .fail .status { color: var(--bad); }
  .buttons { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; margin-top: 20px; }
  button { background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.2)); color: var(--vscode-button-secondaryForeground, inherit); border: 0; padding: 7px 18px; border-radius: 4px; cursor: pointer; font: inherit; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.3)); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); padding: 7px 24px; }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  button.link { background: none; color: var(--vscode-textLink-foreground); padding: 7px 8px; }
  button.link:hover { text-decoration: underline; background: none; }
  [hidden] { display: none !important; }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } .tick { stroke-dashoffset: 0; } }
</style></head>
<body><div class="wrap" id="root">
  <div class="badge">
    <svg viewBox="-20 -20 160 160"><circle class="bg" cx="60" cy="60" r="50"/><circle class="fg" cx="60" cy="60" r="50"/></svg>
    <div class="icon"><svg viewBox="0 0 48 48">
      <g class="arrow"><path d="M24 8v22M15 21l9 9 9-9"/></g><path class="arrow" d="M12 38h24"/>
      <path class="tick" d="M12 25l8 8 16-17"/>
    </svg></div>
  </div>
  <h1 id="title">A new version of SFTP Guard is ready</h1>
  <p class="ver">You have v${esc(current)} &nbsp;→&nbsp; <b>v${esc(latest)}</b></p>
  <div class="notes" id="notes">${notes}</div>
  <p class="status" id="status"></p>
  <div class="buttons" id="ask">
    <button class="primary" data-c="install">Install update</button>
    <button data-c="later">Later</button>
    <button class="link" data-c="skip">Skip this version</button>
    <button class="link" data-c="notes">Open on GitHub</button>
  </div>
  <div class="buttons" id="after" hidden>
    <button class="primary" data-c="reload">Reload now</button>
    <button data-c="later">Later</button>
  </div>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const root = $('root');
  document.querySelectorAll('button[data-c]').forEach((b) => b.addEventListener('click', () => {
    const c = b.dataset.c;
    if (c === 'install') { root.className = 'wrap working'; $('ask').hidden = true; $('status').textContent = 'Starting…'; $('title').textContent = 'Updating SFTP Guard'; }
    vscode.postMessage({ type: 'choice', choice: c });
  }));
  window.addEventListener('message', ({ data: m }) => {
    if (m.type === 'phase') { root.className = 'wrap working'; $('ask').hidden = true; $('status').textContent = m.text; }
    else if (m.type === 'installed') {
      root.className = 'wrap done'; $('title').textContent = 'SFTP Guard v' + m.version + ' is installed';
      $('status').textContent = 'Reload VS Code to start using it. Your open files and unsaved changes stay as they are.';
      $('after').hidden = false;
    } else if (m.type === 'failed') {
      root.className = 'wrap fail'; $('title').textContent = 'The update did not install';
      $('status').textContent = m.message; $('ask').hidden = false;
      document.querySelector('[data-c=install]').textContent = 'Try again';
    }
  });
</script></body></html>`;
}
