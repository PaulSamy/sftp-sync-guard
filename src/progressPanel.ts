// Animated progress page shown in the editor area while SFTP Guard downloads,
// uploads or checks many files.
import * as vscode from 'vscode';
import * as crypto from 'crypto';

export type ProgressMode = 'download' | 'upload' | 'check';

export class SyncProgress {
  private static current?: SyncProgress;
  private panel?: vscode.WebviewPanel;
  private done = 0;
  private total = 0;
  private bytes = 0;
  private started = Date.now();
  private lastPost = 0;
  private pending?: NodeJS.Timeout;
  private file = '';
  private phaseMsg?: any;
  private doneMsg?: any;
  /** Set when a newer operation took over the page: this one must not post to it any more. */
  private detached = false;
  private startMsg: any;
  private stopHandlers: (() => void)[] = [];
  private stopped = false;

  /** Called when the user clicks Stop on the page (or runs "SFTP Guard: Stop"). */
  onStop(cb: () => void) { if (this.stopped) cb(); else this.stopHandlers.push(cb); }

  /** Stop whatever the page currently shows. False if nothing is running. */
  static stopCurrent(): boolean {
    const c = SyncProgress.current;
    if (!c || c.detached || c.doneMsg) return false;
    c.requestStop();
    return true;
  }

  /** While stopping: say what it is still waiting for. */
  stoppingNote(text: string) { if (this.stopped && !this.doneMsg) this.post({ type: 'stopping', note: text }); }

  private requestStop() {
    if (this.stopped) return;
    this.stopped = true;
    this.post({ type: 'stopping' });
    for (const cb of this.stopHandlers.splice(0)) cb();
  }

  static start(opts: { mode: ProgressMode; title: string; subtitle?: string; total?: number; totalBytes?: number }): SyncProgress {
    const prev = SyncProgress.current;
    const reuse = prev && !prev.detached ? prev.panel : undefined;
    if (prev) prev.detached = true;
    const p = new SyncProgress(opts, reuse);
    SyncProgress.current = p;
    return p;
  }

  /** Bring the running operation's page back, reopening it if it was closed. False if nothing is running. */
  static revealCurrent(): boolean {
    const c = SyncProgress.current;
    if (!c || c.detached || c.doneMsg) return false;
    c.reveal();
    return true;
  }

  private constructor(opts: { mode: ProgressMode; title: string; subtitle?: string; total?: number; totalBytes?: number }, reuse?: vscode.WebviewPanel) {
    this.total = opts.total ?? 0;
    this.startMsg = { type: 'start', mode: opts.mode, title: opts.title, subtitle: opts.subtitle ?? '', total: this.total, totalBytes: opts.totalBytes ?? 0 };
    if (reuse) {
      this.panel = reuse;
      this.listen(reuse);
      reuse.reveal(undefined, true);
    } else {
      this.openPanel();
    }
    this.post(this.startMsg);
  }

  private openPanel() {
    const panel = vscode.window.createWebviewPanel('sftpGuard.progress', 'SFTP Guard', { viewColumn: vscode.ViewColumn.Active, preserveFocus: true }, { enableScripts: true });
    panel.webview.html = html(crypto.randomBytes(16).toString('base64'));
    panel.webview.onDidReceiveMessage((m) => {
      if (m?.type === 'close') panel.dispose();
      // the page always shows the newest operation, so a Stop click is meant for that one
      if (m?.type === 'stop') SyncProgress.stopCurrent();
    });
    this.panel = panel;
    this.listen(panel);
  }

  private listen(panel: vscode.WebviewPanel) {
    panel.onDidDispose(() => { if (this.panel === panel) this.panel = undefined; });
  }

  private reveal() {
    if (this.panel) { this.panel.reveal(undefined, true); return; }
    // The page was closed while the work kept running: rebuild it at the current state.
    this.openPanel();
    this.post(this.startMsg);
    if (this.scopeMsg) this.post(this.scopeMsg);
    if (this.phaseMsg) this.post(this.phaseMsg);
    this.sendProgress();
  }

  setTotal(n: number) { this.total = n; this.flush(); }

  phase(text: string, indeterminate = true) {
    this.phaseMsg = { type: 'phase', text, indeterminate };
    this.post(this.phaseMsg);
  }

  private totalBytes = 0;
  private scopeMsg?: any;
  /** A full check's own progress (percent, counts, current step); replaces the file-count view. */
  private scan?: { pct?: number; filesText: string; doneBytes: number; totalBytes: number; detail: string };

  setScan(p: { pct?: number; filesText: string; doneBytes: number; totalBytes: number; detail: string }) {
    this.scan = p;
    this.flush();
  }

  /** The work ahead is known: `files` files, `bytes` bytes. Progress is measured against it. */
  setScope(files: number, bytes: number) {
    this.total = files;
    this.totalBytes = bytes;
    this.scopeMsg = { type: 'scope', total: files, totalBytes: bytes };
    this.post(this.scopeMsg);
    this.sendProgress();
  }

  /** Absolute progress: `done` files and `bytes` bytes finished, `file` the latest one. */
  setDone(done: number, bytes: number, file: string) {
    this.done = done;
    this.bytes = bytes;
    this.file = file;
    this.flush();
  }

  /** One file finished (bytes moved, if any). */
  step(file: string, bytes = 0) {
    this.done++;
    this.bytes += bytes;
    this.file = file;
    this.flush();
  }

  /** Throttled progress update (~20 per second). */
  private flush() {
    const now = Date.now();
    if (now - this.lastPost >= 50) { this.sendProgress(); return; }
    if (!this.pending) this.pending = setTimeout(() => { this.pending = undefined; this.sendProgress(); }, 50);
  }

  private sendProgress() {
    this.lastPost = Date.now();
    if (this.scan) { this.post({ type: 'scan', ...this.scan, elapsed: Date.now() - this.started }); return; }
    this.post({ type: 'progress', done: this.done, total: this.total, file: this.file, bytes: this.bytes, elapsed: Date.now() - this.started });
  }

  /** End the page. `status` picks the line under the bar: All done / Stopped / Some files failed / Failed. */
  finish(summary: string, status: 'ok' | 'stopped' | 'errors' | 'failed' = 'ok') {
    const ok = status === 'ok';
    if (this.pending) { clearTimeout(this.pending); this.pending = undefined; }
    this.sendProgress();
    const autoClose = vscode.workspace.getConfiguration('sftpGuard').get<number>('progressAutoCloseSeconds', 3);
    this.doneMsg = { type: 'done', ok, status, summary, elapsed: Date.now() - this.started, autoClose: ok ? autoClose : 0 };
    this.post(this.doneMsg);
  }

  private post(m: any) {
    if (!this.detached && this.panel) this.panel.webview.postMessage(m);
  }
}

function html(nonce: string): string {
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
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  .wrap { width: min(560px, 92vw); text-align: center; }
  h1 { font-size: 1.35rem; font-weight: 600; margin: 0 0 4px; }
  .sub { color: var(--muted); margin: 0 0 34px; font-size: .92rem; }

  /* stage: server <— packets —> pc */
  .stage { position: relative; display: flex; align-items: center; justify-content: space-between; height: 92px; margin: 0 8px 30px; }
  .node { width: 72px; display: grid; justify-items: center; gap: 6px; color: var(--muted); font-size: .78rem; z-index: 1; }
  .node svg { width: 46px; height: 46px; stroke: var(--vscode-foreground); fill: none; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; transition: stroke .4s; }
  .node .glow { filter: drop-shadow(0 0 8px var(--accent)); }
  .track { position: absolute; left: 80px; right: 80px; top: 34px; height: 2px; background: repeating-linear-gradient(90deg, var(--line) 0 6px, transparent 6px 12px); overflow: visible; }
  .pkt { position: absolute; top: -4px; width: 10px; height: 10px; border-radius: 3px; background: var(--accent); box-shadow: 0 0 10px var(--accent), 0 0 2px #fff inset; opacity: 0; }
  .down .pkt { animation: flowR 1.6s cubic-bezier(.45,.05,.55,.95) infinite; }
  .up .pkt   { animation: flowL 1.6s cubic-bezier(.45,.05,.55,.95) infinite; }
  .check .pkt:nth-child(odd)  { animation: flowR 2.2s ease-in-out infinite; }
  .check .pkt:nth-child(even) { animation: flowL 2.2s ease-in-out infinite; }
  .pkt:nth-child(2) { animation-delay: .32s !important; } .pkt:nth-child(3) { animation-delay: .64s !important; }
  .pkt:nth-child(4) { animation-delay: .96s !important; } .pkt:nth-child(5) { animation-delay: 1.28s !important; }
  @keyframes flowR { 0% { left: 0; opacity: 0; transform: scale(.5) rotate(0); } 15% { opacity: 1; } 85% { opacity: 1; } 100% { left: calc(100% - 10px); opacity: 0; transform: scale(.5) rotate(180deg); } }
  @keyframes flowL { 0% { left: calc(100% - 10px); opacity: 0; transform: scale(.5) rotate(0); } 15% { opacity: 1; } 85% { opacity: 1; } 100% { left: 0; opacity: 0; transform: scale(.5) rotate(-180deg); } }
  .finished .pkt { animation: none !important; opacity: 0 !important; }

  /* ring */
  .ring { position: relative; width: 148px; height: 148px; margin: 0 auto 22px; }
  /* the svg is padded 25px on every side (viewBox -20..140) so the glow can fade out instead of being clipped */
  .ring > svg { position: absolute; left: -25px; top: -25px; width: calc(100% + 50px); height: calc(100% + 50px); overflow: visible; transform: rotate(-90deg); }
  .ring circle { fill: none; stroke-width: 9; }
  .ring .bg { stroke: var(--line); }
  .ring .fg { stroke: var(--accent); stroke-linecap: round; transition: stroke-dashoffset .35s ease, stroke .4s; filter: drop-shadow(0 0 5px var(--accent)); }
  .indet .ring > svg { animation: spin 1.1s linear infinite; }
  .indet .ring .fg { stroke-dashoffset: 300 !important; }
  @keyframes spin { to { transform: rotate(270deg); } }
  .pct { position: absolute; inset: 0; display: grid; place-items: center; font-size: 2.1rem; font-weight: 600; font-variant-numeric: tabular-nums; }
  .check-mark { position: absolute; inset: 0; display: none; place-items: center; }
  .check-mark svg { width: 64px; height: 64px; overflow: visible; stroke: var(--ok); stroke-width: 6; fill: none; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 60; stroke-dashoffset: 60; }
  .finished.ok .pct { display: none; } .finished.ok .check-mark { display: grid; }
  .finished.ok .check-mark svg { animation: draw .55s .1s ease forwards; }
  .finished.ok .ring .fg { stroke: var(--ok); filter: drop-shadow(0 0 4px var(--ok)) drop-shadow(0 0 12px var(--ok)); }
  .finished.bad .ring .fg { stroke: var(--bad); }
  @keyframes draw { to { stroke-dashoffset: 0; } }
  .finished.ok .ring { animation: pop .5s ease; }
  @keyframes pop { 50% { transform: scale(1.06); } }

  .stats { display: flex; justify-content: center; gap: 22px; flex-wrap: wrap; font-variant-numeric: tabular-nums; margin-bottom: 14px; }
  .stat b { display: block; font-size: 1.05rem; } .stat span { color: var(--muted); font-size: .76rem; text-transform: uppercase; letter-spacing: .04em; }
  .file { font-family: var(--vscode-editor-font-family); font-size: .85rem; color: var(--muted); background: var(--card); border: 1px solid var(--line); border-radius: 6px; padding: 8px 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-height: 34px; }
  .summary { margin-top: 18px; font-size: 1rem; min-height: 1.4em; }
  .finished.bad .summary { color: var(--bad); }
  .foot { margin-top: 16px; color: var(--muted); font-size: .8rem; min-height: 1.2em; }
  button { position: relative; overflow: hidden; margin-top: 14px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; padding: 6px 22px; border-radius: 4px; cursor: pointer; font: inherit; display: none; }
  /* auto-close countdown: a bar that drains across the Close button */
  .drain { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; background: currentColor; opacity: 0; transform-origin: left; pointer-events: none; }
  .closing .drain { opacity: .75; animation: drain var(--close-ms, 3000ms) linear forwards; }
  .kept .drain { opacity: 0; transition: opacity .3s; }
  @keyframes drain { from { transform: scaleX(1); } to { transform: scaleX(0); } }
  button:hover { background: var(--vscode-button-hoverBackground); }
  .finished button { display: inline-block; }
  button.stop { display: inline-block; background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.2)); color: var(--vscode-button-secondaryForeground, inherit); }
  button.stop:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.3)); }
  button.stop:disabled { opacity: .6; cursor: default; }
  .finished button.stop { display: none; }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } .pkt { opacity: .8; left: 45%; } }
</style></head>
<body><div class="wrap" id="root">
  <h1 id="title">Working…</h1>
  <p class="sub" id="sub"></p>
  <div class="stage" id="stage">
    <div class="node" id="nServer"><svg viewBox="0 0 48 48"><rect x="8" y="8" width="32" height="12" rx="3"/><rect x="8" y="26" width="32" height="12" rx="3"/><path d="M14 14h.01M14 32h.01M20 14h10M20 32h10"/></svg>Server</div>
    <div class="track"><div class="pkt"></div><div class="pkt"></div><div class="pkt"></div><div class="pkt"></div><div class="pkt"></div></div>
    <div class="node" id="nPc"><svg viewBox="0 0 48 48"><rect x="8" y="10" width="32" height="21" rx="2.5"/><path d="M4 37h40M18 31l-1 6M30 31l1 6"/></svg>This PC</div>
  </div>
  <div class="ring"><svg viewBox="-20 -20 160 160"><circle class="bg" cx="60" cy="60" r="50"/><circle class="fg" id="fg" cx="60" cy="60" r="50" stroke-dasharray="314.16" stroke-dashoffset="314.16"/></svg>
    <div class="pct" id="pct">0%</div>
    <div class="check-mark"><svg viewBox="0 0 64 64"><path d="M16 33l11 11 22-24"/></svg></div>
  </div>
  <div class="stats">
    <div class="stat"><b id="sFiles">0</b><span>files</span></div>
    <div class="stat"><b id="sBytes">–</b><span id="lBytes">transferred</span></div>
    <div class="stat"><b id="sSpeed">–</b><span>speed</span></div>
    <div class="stat"><b id="sEta">–</b><span>left</span></div>
  </div>
  <div class="file" id="file">Connecting…</div>
  <div class="summary" id="summary"></div>
  <div class="foot" id="foot"></div>
  <button id="stop" class="stop">Stop</button>
  <button id="close">Close<span class="drain" id="drain"></span></button>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const root = $('root'), fg = $('fg'), C = 314.16;
  let shown = 0, target = 0, closing = false, totalBytes = 0;
  // Rates over the last ~8 seconds, not since the start: early slow seconds (connecting, listing)
  // otherwise make the estimate wildly long.
  const meter = () => { let s = []; return (t, w) => {
    s.push([t, w]); while (s.length > 2 && t - s[0][0] > 8000) s.shift();
    const dt = t - s[0][0], dw = w - s[0][1];
    return dt >= 1500 && dw > 0 ? dw / dt : null; // per millisecond
  }; };
  let workRate = meter(), byteRate = meter();
  function showRates(elapsed, work, totalWork, bytes) {
    const br = bytes ? byteRate(elapsed, bytes) : null;
    $('sSpeed').textContent = br ? mb(br * 1000) + '/s' : '–';
    if (totalWork > 0 && work >= totalWork) { $('sEta').textContent = '–'; return; }
    const wr = totalWork > 0 ? workRate(elapsed, work) : null;
    $('sEta').textContent = wr && elapsed > 2500 ? '~' + dur((totalWork - work) / wr) : '…';
  }
  const mb = (b) => b < 1024 ? Math.round(b) + ' B' : b < 1048576 ? (b / 1024).toFixed(b < 10240 ? 1 : 0) + ' KB' : (b / 1048576).toFixed(1) + ' MB';
  const dur = (ms) => {
    const s = Math.max(1, Math.round(ms / 1000));
    if (s < 60) return s + ' s';
    const m = Math.floor(s / 60);
    if (m < 10) return m + ' min ' + String(s % 60).padStart(2, '0') + ' s';
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') + ' min';
  };
  function animate() {            // smooth count-up of the percentage
    shown += (target - shown) * 0.18;
    if (Math.abs(target - shown) < 0.2) shown = target;
    $('pct').textContent = Math.round(shown) + '%';
    fg.style.strokeDashoffset = String(C * (1 - shown / 100));
    if (shown !== target) requestAnimationFrame(animate);
  }
  window.addEventListener('message', ({ data: m }) => {
    if (m.type === 'start') {
      closing = false; totalBytes = m.totalBytes || 0;
      $('lBytes').textContent = m.mode === 'check' ? 'checked' : 'transferred';
      root.className = 'wrap ' + (m.mode === 'download' ? 'down' : m.mode === 'upload' ? 'up' : 'check') + (m.total ? '' : ' indet');
      $('title').textContent = m.title; $('sub').textContent = m.subtitle;
      $('nServer').querySelector('svg').classList.toggle('glow', m.mode === 'download');
      $('nPc').querySelector('svg').classList.toggle('glow', m.mode === 'upload');
      $('summary').textContent = ''; $('foot').textContent = ''; $('file').textContent = 'Connecting…'; $('sEta').nextElementSibling.textContent = 'left';
      $('sFiles').textContent = m.total ? '0 / ' + m.total : '0'; $('sBytes').textContent = '–'; $('sSpeed').textContent = '–'; $('sEta').textContent = '–'; if (totalBytes) $('sBytes').textContent = '0 of ' + mb(totalBytes);
      shown = target = 0; animate();
      workRate = meter(); byteRate = meter();
      const stop = $('stop'); stop.disabled = false; stop.textContent = 'Stop';
    } else if (m.type === 'scope') {
      totalBytes = m.totalBytes || 0;
      if (m.total) root.classList.remove('indet');
      $('sFiles').textContent = '0 / ' + m.total;
      if (totalBytes) $('sBytes').textContent = '0 of ' + mb(totalBytes);
      if (!m.total) { target = 100; requestAnimationFrame(animate); }
    } else if (m.type === 'scan') {
      if (m.pct === undefined) root.classList.add('indet');
      else { root.classList.remove('indet'); target = m.pct; requestAnimationFrame(animate); }
      $('sFiles').textContent = m.filesText;
      $('sBytes').textContent = m.totalBytes ? mb(m.doneBytes) + ' of ' + mb(m.totalBytes) : '–';
      showRates(m.elapsed, m.pct ?? 0, m.pct === undefined ? 0 : 100, m.doneBytes);
      $('file').textContent = m.detail;
    } else if (m.type === 'phase') {
      $('file').textContent = m.text;
      root.classList.toggle('indet', !!m.indeterminate);
    } else if (m.type === 'progress') {
      if (m.total) root.classList.remove('indet');
      $('sFiles').textContent = m.total ? m.done + ' / ' + m.total : String(m.done);
      if (m.bytes) $('sBytes').textContent = totalBytes ? mb(m.bytes) + ' of ' + mb(totalBytes) : mb(m.bytes);
      else if (totalBytes) $('sBytes').textContent = '0 of ' + mb(totalBytes);
      if (totalBytes) showRates(m.elapsed, m.bytes, totalBytes, m.bytes);
      else showRates(m.elapsed, m.done, m.total, m.bytes);
      if (m.file) $('file').textContent = m.file;
      // measure by size when known (one big file is more work than many tiny ones)
      target = totalBytes ? Math.min(100, 100 * m.bytes / totalBytes) : m.total ? Math.min(100, 100 * m.done / m.total) : target;
      requestAnimationFrame(animate);
    } else if (m.type === 'stopping') {
      const stop = $('stop'); stop.disabled = true; stop.textContent = 'Stopping…';
      $('file').textContent = m.note || 'Stopping after the files in progress finish…';
    } else if (m.type === 'done') {
      root.classList.remove('indet'); root.classList.add('finished', m.ok ? 'ok' : 'bad');
      target = 100; requestAnimationFrame(animate);
      $('sEta').textContent = dur(m.elapsed).replace(' s', ' s') ; $('sEta').nextElementSibling.textContent = 'took';
      $('summary').textContent = m.summary; $('file').textContent = ({ ok: 'All done.', stopped: 'Stopped.', errors: 'Some files failed.', failed: 'Failed.' })[m.status] || (m.ok ? 'All done.' : 'Stopped.');
      if (m.autoClose > 0) {
        const btn = $('close');
        btn.style.setProperty('--close-ms', (m.autoClose * 1000) + 'ms');
        btn.title = 'Closes automatically. Move the mouse to keep it open.';
        btn.classList.remove('kept'); btn.classList.add('closing'); closing = true;
      }
    }
  });
  $('close').onclick = () => vscode.postMessage({ type: 'close' });
  $('stop').onclick = () => vscode.postMessage({ type: 'stop' });
  $('drain').addEventListener('animationend', () => { if (closing) vscode.postMessage({ type: 'close' }); });
  // moving the mouse over the page keeps it open: the bar fades out
  document.addEventListener('mousemove', () => {
    if (!closing) return;
    closing = false;
    const btn = $('close'); btn.classList.remove('closing'); btn.classList.add('kept'); btn.title = '';
  });
</script></body></html>`;
}
