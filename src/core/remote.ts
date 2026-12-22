// SSH/SFTP access to the server. Hashes are computed ON the server with sha256sum
// (one small command per file, one command for a whole-tree scan), so nothing is
// downloaded just to compare. Accounts without a shell fall back to download+hash.
import * as fs from 'fs';
import * as path from 'path';
import { Client, SFTPWrapper, ConnectConfig } from 'ssh2';
import { SftpConfig } from './config';
import { sha256 } from './state';
import { TarGzReader } from './tarstream';

export interface Credentials {
  password?: string;
  passphrase?: string;
}

export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const HASH_FN = `H(){ if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; }`;
const HEX64 = /^[0-9a-f]{64}$/;
/** Per server: can it stream tar batches? (unknown until the first try) */
const TAR_SUPPORT = new Map<string, boolean>();

export class RemoteClient {
  private client?: Client;
  private connecting?: Promise<Client>;
  private sftpP?: Promise<SFTPWrapper>;
  /** undefined = not tried yet */
  private canExec?: boolean;

  constructor(private cfg: SftpConfig, private getCreds: () => Promise<Credentials>, private log: (m: string) => void = () => {}) {}

  get connected() { return !!this.client; }

  async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const creds = await this.getCreds();
      const opts: ConnectConfig = {
        host: this.cfg.host,
        port: this.cfg.port,
        username: this.cfg.username,
        readyTimeout: this.cfg.connectTimeout,
        keepaliveInterval: 15000,
      };
      if (this.cfg.privateKeyPath) {
        opts.privateKey = fs.readFileSync(this.cfg.privateKeyPath);
        const pp = typeof this.cfg.passphrase === 'string' ? this.cfg.passphrase : creds.passphrase;
        if (pp) opts.passphrase = pp;
      }
      if (this.cfg.agent) opts.agent = this.cfg.agent.startsWith('$') ? process.env[this.cfg.agent.slice(1)] : this.cfg.agent;
      const pw = this.cfg.password ?? creds.password;
      if (pw) opts.password = pw;

      const c = new Client();
      await new Promise<void>((resolve, reject) => {
        c.once('ready', () => resolve());
        c.once('error', reject);
        c.connect(opts);
      });
      c.on('error', (e) => { this.log(`SSH error: ${e.message}`); this.reset(); });
      c.on('close', () => this.reset());
      this.client = c;
      this.log(`Connected to ${this.cfg.username}@${this.cfg.host}:${this.cfg.port}`);
      return c;
    })();
    try { return await this.connecting; } finally { this.connecting = undefined; }
  }

  private reset() {
    this.client = undefined;
    this.sftpP = undefined;
  }

  close() {
    this.client?.end();
    this.reset();
  }

  private async sftp(): Promise<SFTPWrapper> {
    if (!this.sftpP) {
      const c = await this.connect();
      this.sftpP = new Promise((res, rej) => c.sftp((e, s) => (e ? rej(e) : res(s))));
      this.sftpP.catch(() => (this.sftpP = undefined));
    }
    return this.sftpP;
  }

  /** Run a shell command; returns undefined if this account can't exec. */
  /** Run a shell command. `onData` sees stdout as it arrives (for live progress). */
  async exec(cmd: string, onData?: (chunk: Buffer) => void, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string } | undefined> {
    if (this.canExec === false) return undefined;
    const c = await this.connect();
    try {
      const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
        c.exec(cmd, (err, stream) => {
          if (err) return reject(err);
          let out = '', errOut = '';
          const chunks: Buffer[] = [];
          const abort = () => { try { stream.signal?.('TERM'); } catch { /* not supported */ } stream.close(); reject(new Error('Stopped')); };
          if (signal?.aborted) return abort();
          signal?.addEventListener('abort', abort, { once: true });
          stream.on('data', (d: Buffer) => { chunks.push(d); onData?.(d); });
          stream.stderr.on('data', (d: Buffer) => (errOut += d.toString('utf8')));
          // decode once at the end, so a multi-byte character split across chunks stays intact
          stream.on('close', (code: number) => resolve({ code: code ?? 0, stdout: (out = Buffer.concat(chunks).toString('utf8')), stderr: errOut }));
        });
      });
      return r;
    } catch (e: any) {
      if (this.canExec === undefined) {
        this.log(`Shell commands not available (${e.message}); falling back to download+hash.`);
        this.canExec = false;
        return undefined;
      }
      throw e;
    }
  }

  /** Run a command with data on its stdin (e.g. a NUL-separated file list). */
  async execInput(cmd: string, input: Buffer, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string } | undefined> {
    if (this.canExec === false) return undefined;
    const c = await this.connect();
    return new Promise((resolve, reject) => {
      c.exec(cmd, (err, stream) => {
        if (err) return reject(err);
        const out: Buffer[] = [];
        let errOut = '';
        const abort = () => { try { stream.signal?.('TERM'); } catch { /* not supported */ } stream.close(); reject(new Error('Stopped')); };
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        stream.on('data', (d: Buffer) => out.push(d));
        stream.stderr.on('data', (d: Buffer) => (errOut += d.toString('utf8')));
        stream.on('close', (code: number) => resolve({ code: code ?? 0, stdout: Buffer.concat(out).toString('utf8'), stderr: errOut }));
        stream.end(input);
      });
    });
  }

  /**
   * Batched download: the server packs `rels` (paths under `root`) into one gzip-compressed tar
   * stream; each file is handed to `onFile` as soon as it has fully arrived. Returns the names
   * received, or undefined if this server can't do it (no shell, or no GNU tar): then download
   * those files one by one. Files missing from the result (deleted meanwhile, unreadable, or the
   * stream was cut) should also be fetched one by one.
   */
  async downloadBatch(root: string, rels: string[], onFile: (rel: string, data: Buffer) => Promise<void> | void, signal?: AbortSignal): Promise<Set<string> | undefined> {
    const key = `${this.cfg.username}@${this.cfg.host}:${this.cfg.port}`;
    if (this.canExec === false || TAR_SUPPORT.get(key) === false || !rels.length) return undefined;
    const want = new Set(rels);
    const got = new Set<string>();
    const reader = new TarGzReader(async (f) => {
      // only files we asked for, by their exact name: nothing else is ever written
      if (!want.has(f.name) || got.has(f.name) || signal?.aborted) return;
      got.add(f.name);
      await onFile(f.name, f.data);
    });
    // "./" in front so a name starting with "-" is never read as an option
    const list = Buffer.from(rels.map((r) => './' + r).join('\0') + '\0', 'utf8');
    const cmd = `cd ${shQuote(root)} && tar -czf - --format=gnu --no-recursion --null -T -`;
    let r: { code: number; stderr: string } | undefined;
    try {
      r = await this.execStream(cmd, list, (d) => reader.push(d), signal);
    } catch (e) {
      reader.abort();
      await reader.end().catch(() => undefined);
      throw e;
    }
    if (!r) return undefined;
    let complete = false;
    try { ({ complete } = await reader.end()); } catch (e: any) { this.log(`Batch download stream error: ${e.message}`); }
    if (!got.size && r.code !== 0 && !complete) {
      // tar missing or too old (e.g. BusyBox): don't try again this session
      TAR_SUPPORT.set(key, false);
      this.log(`Batched downloads not available on this server (${(r.stderr.trim().split('\n')[0] || `exit ${r.code}`).slice(0, 200)}); downloading files one by one.`);
      return undefined;
    }
    TAR_SUPPORT.set(key, true);
    if (got.size < want.size && r.stderr.trim()) this.log(`Batch: ${want.size - got.size} file(s) not in the stream (${r.stderr.trim().split('\n')[0].slice(0, 200)}); fetching them one by one.`);
    return got;
  }

  /** Run a long-lived command (e.g. tail -F), handing its output to `onData` until it ends or `signal` stops it. */
  follow(cmd: string, onData: (d: Buffer) => void, signal?: AbortSignal) {
    return this.execStream(cmd, Buffer.alloc(0), onData, signal);
  }

  /** Run a command with `input` on stdin, handing stdout to `onData` as it arrives. */
  private async execStream(cmd: string, input: Buffer, onData: (d: Buffer) => void, signal?: AbortSignal): Promise<{ code: number; stderr: string } | undefined> {
    if (this.canExec === false) return undefined;
    const c = await this.connect();
    return new Promise((resolve, reject) => {
      c.exec(cmd, (err, stream) => {
        if (err) return reject(err);
        let errOut = '';
        const abort = () => { try { stream.signal?.('TERM'); } catch { /* not supported */ } stream.close(); reject(new Error('Stopped')); };
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        stream.on('data', (d: Buffer) => onData(d));
        stream.stderr.on('data', (d: Buffer) => { if (errOut.length < 4000) errOut += d.toString('utf8'); });
        stream.on('close', (code: number) => { signal?.removeEventListener('abort', abort); resolve({ code: code ?? 0, stderr: errOut }); });
        stream.end(input);
      });
    });
  }

  /** sha256 of a remote file, or null if it doesn't exist. */
  async hashFile(remotePath: string, ignoreLineEndings: boolean): Promise<string | null> {
    const filter = ignoreLineEndings ? `tr -d '\\r' < "$f" | H` : `H < "$f"`;
    const cmd = `${HASH_FN}; f=${shQuote(remotePath)}; if [ -f "$f" ]; then ${filter} | cut -c1-64; else echo __MISSING__; fi`;
    const r = await this.exec(cmd);
    if (r) {
      const out = r.stdout.trim();
      if (out === '__MISSING__') return null;
      if (HEX64.test(out)) { this.canExec = true; return out; }
      this.log(`Unexpected hash output for ${remotePath}: ${JSON.stringify(out)} ${r.stderr.trim()}; using download fallback.`);
    }
    const buf = await this.readFile(remotePath);
    return buf === null ? null : sha256(buf, ignoreLineEndings);
  }

  /** Hash every file under remoteRoot. Keys are paths relative to remoteRoot with '/'. */
  async hashTree(remoteRoot: string, prune: string[], ignoreLineEndings: boolean): Promise<Map<string, string>> {
    const pruneExpr = prune.length ? `\\( ${prune.map((p) => `-name ${shQuote(p)}`).join(' -o ')} \\) -prune -o` : '';
    const fast = `find . ${pruneExpr} -type f -exec sha256sum {} +`;
    const loopFilter = ignoreLineEndings ? `tr -d '\\r' < "$f" | H` : `H < "$f"`;
    const slow = `find . ${pruneExpr} -type f -print | while IFS= read -r f; do printf '%s  %s\\n' "$(${loopFilter} | cut -c1-64)" "$f"; done`;
    const body = ignoreLineEndings ? slow : `if command -v sha256sum >/dev/null 2>&1; then ${fast}; else ${slow}; fi`;
    const cmd = `${HASH_FN}; cd ${shQuote(remoteRoot)} 2>/dev/null || exit 0; ${body}`;
    const r = await this.exec(cmd);
    if (r) {
      const map = new Map<string, string>();
      for (const line of r.stdout.split('\n')) {
        const m = /^([0-9a-f]{64}) [ *]\.\/(.+)$/.exec(line);
        if (m) map.set(m[2], m[1]);
      }
      if (map.size || r.code === 0) { this.canExec = true; return map; }
    }
    return this.hashTreeBySftp(remoteRoot, prune, ignoreLineEndings);
  }

  private async hashTreeBySftp(root: string, prune: string[], ile: boolean): Promise<Map<string, string>> {
    const s = await this.sftp();
    const map = new Map<string, string>();
    const walk = async (rel: string) => {
      const list = await new Promise<any[]>((res, rej) => s.readdir(path.posix.join(root, rel), (e, l) => (e ? rej(e) : res(l))));
      for (const ent of list) {
        if (prune.includes(ent.filename)) continue;
        const childRel = rel ? `${rel}/${ent.filename}` : ent.filename;
        if (ent.attrs.isDirectory()) await walk(childRel);
        else if (ent.attrs.isFile()) {
          const buf = await this.readFile(path.posix.join(root, childRel));
          if (buf) map.set(childRel, sha256(buf, ile));
        }
      }
    };
    try { await walk(''); } catch (e: any) { if (e.code !== 2) throw e; }
    return map;
  }

  async readFile(remotePath: string): Promise<Buffer | null> {
    const s = await this.sftp();
    return new Promise((resolve, reject) => {
      s.readFile(remotePath, (err: any, data: Buffer) => {
        if (err) return err.code === 2 ? resolve(null) : reject(err);
        resolve(data);
      });
    });
  }

  async writeFile(remotePath: string, data: Buffer): Promise<void> {
    const s = await this.sftp();
    await this.mkdirp(s, path.posix.dirname(remotePath));
    await new Promise<void>((resolve, reject) => s.writeFile(remotePath, data, (e) => (e ? reject(e) : resolve())));
  }

  /** Append text to a file (path relative to the SSH home, or absolute), creating folders. */
  async appendFile(p: string, text: string): Promise<void> {
    const s = await this.sftp();
    await this.mkdirp(s, path.posix.dirname(p));
    await new Promise<void>((resolve, reject) => s.appendFile(p, text, (e) => (e ? reject(e) : resolve())));
  }

  /** Last N lines of a text file ('' if it doesn't exist). Uses tail when possible. */
  async tailFile(p: string, lines: number): Promise<string> {
    const r = await this.exec(`f=${shQuote(p)}; [ -f "$f" ] && tail -n ${lines | 0} "$f" || true`).catch(() => undefined);
    if (r && r.code === 0) return r.stdout;
    const buf = await this.readFile(p);
    if (!buf) return '';
    return buf.toString('utf8').split('\n').slice(-lines - 1).join('\n');
  }

  private async mkdirp(s: SFTPWrapper, dir: string): Promise<void> {
    const exists = await new Promise<boolean>((res) => s.stat(dir, (e) => res(!e)));
    if (exists || dir === '/' || dir === '.') return;
    await this.mkdirp(s, path.posix.dirname(dir));
    await new Promise<void>((res, rej) => s.mkdir(dir, (e: any) => (e && e.code !== 4 ? rej(e) : res())));
  }
}

/** Hash every local file under root, skipping pruned folder names and ignored paths. */
export async function hashLocalTree(root: string, prune: string[], isIgnored: (rel: string) => boolean, ile: boolean): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const walk = async (rel: string) => {
    const dir = path.join(root, rel);
    let ents: fs.Dirent[];
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (prune.includes(ent.name)) continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!isIgnored(childRel + '/')) await walk(childRel);
      } else if (ent.isFile() && !isIgnored(childRel)) {
        map.set(childRel, sha256(await fs.promises.readFile(path.join(root, childRel)), ile));
      }
    }
  };
  await walk('');
  return map;
}
