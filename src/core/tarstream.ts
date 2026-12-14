// Streaming tar reader: feed it bytes as they arrive, it hands back each file as soon as the
// file is complete. Used for batched downloads: the server packs many small files into one
// (gzip-compressed) tar stream, so they come down in one request instead of one each.
// No vscode import here so it can be tested with plain node.
import * as zlib from 'zlib';

const BLOCK = 512;

/** One finished file from the stream. `name` is relative, without a leading "./". */
export type TarFile = { name: string; data: Buffer };

function cstr(b: Buffer, start: number, len: number): string {
  const s = b.subarray(start, start + len);
  const z = s.indexOf(0);
  return (z === -1 ? s : s.subarray(0, z)).toString('utf8');
}

/** Size field: octal text, or GNU base-256 for very large files. */
function sizeOf(h: Buffer): number {
  const f = h.subarray(124, 136);
  if (f[0] & 0x80) {
    let n = 0;
    for (let i = 1; i < f.length; i++) n = n * 256 + f[i];
    return n;
  }
  const t = cstr(h, 124, 12).trim();
  return t ? parseInt(t, 8) : 0;
}

function checksumOk(h: Buffer): boolean {
  const want = parseInt(cstr(h, 148, 8).trim(), 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  return sum === want;
}

/** "path" from a pax extended header ("<len> path=<value>\n" records). */
function paxPath(data: Buffer): string | undefined {
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp === -1) break;
    const len = parseInt(data.subarray(i, sp).toString('ascii'), 10);
    if (!len || len < 0) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8'); // drop trailing \n
    const eq = rec.indexOf('=');
    if (eq > 0 && rec.slice(0, eq) === 'path') return rec.slice(eq + 1);
    i += len;
  }
  return undefined;
}

export function cleanName(n: string): string {
  return n.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
}

export class TarReader {
  private buf: Buffer = Buffer.alloc(0);
  /** current entry: header read, waiting for `need` bytes of data (+ padding) */
  private entry?: { name: string; type: string; size: number };
  private longName?: string;
  private zeroBlocks = 0;
  private done = false;

  constructor(private onFile: (f: TarFile) => void) {}

  /** True once the end-of-archive marker was seen. */
  get finished() { return this.done; }

  push(chunk: Buffer) {
    if (this.done) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (!this.entry) {
        if (this.buf.length < BLOCK) return;
        const h = this.buf.subarray(0, BLOCK);
        this.buf = this.buf.subarray(BLOCK);
        if (h.every((b) => b === 0)) {
          if (++this.zeroBlocks >= 2) { this.done = true; return; }
          continue;
        }
        this.zeroBlocks = 0;
        if (!checksumOk(h)) throw new Error('Damaged download stream (tar header checksum)');
        const prefix = h.subarray(257, 263).toString('ascii').startsWith('ustar') ? cstr(h, 345, 155) : '';
        const base = cstr(h, 0, 100);
        const name = this.longName ?? (prefix ? `${prefix}/${base}` : base);
        this.longName = undefined;
        this.entry = { name, type: String.fromCharCode(h[156] || 48), size: sizeOf(h) };
      }
      const e = this.entry;
      const padded = Math.ceil(e.size / BLOCK) * BLOCK;
      if (this.buf.length < padded) return;
      const data = Buffer.from(this.buf.subarray(0, e.size)); // copy: don't pin the big buffer
      this.buf = this.buf.subarray(padded);
      this.entry = undefined;
      if (e.type === 'L') this.longName = cstr(data, 0, data.length);         // GNU long name
      else if (e.type === 'x') this.longName = paxPath(data) ?? this.longName; // pax header
      else if (e.type === '0' || e.type === '7') this.onFile({ name: cleanName(e.name), data });
      // directories, links, global pax headers etc. are skipped
    }
  }
}

/**
 * Reads a gzip-compressed tar stream chunk by chunk. `onFile` runs one file at a time, in
 * order (it may be async, e.g. writing the file to disk); `end()` resolves when every file
 * has been handled.
 */
export class TarGzReader {
  private gunzip = zlib.createGunzip();
  private tar: TarReader;
  private chain: Promise<void> = Promise.resolve();
  private failed?: Error;
  private ended: Promise<void>;

  constructor(onFile: (f: TarFile) => void | Promise<void>) {
    this.tar = new TarReader((f) => { this.chain = this.chain.then(() => onFile(f)); });
    this.gunzip.on('data', (d: Buffer) => {
      if (this.failed) return;
      try { this.tar.push(d); } catch (e: any) { this.failed = e; }
    });
    this.ended = new Promise((res, rej) => {
      this.gunzip.on('end', () => res());
      this.gunzip.on('close', () => res()); // after abort() there is no 'end'
      this.gunzip.on('error', (e) => rej(e));
    });
    this.ended.catch(() => { /* reported by end() */ });
  }

  push(chunk: Buffer) { if (!this.failed) this.gunzip.write(chunk); }

  /** Finish: wait for the last bytes and for every onFile to complete. */
  async end(): Promise<{ complete: boolean }> {
    this.gunzip.end();
    let streamErr: Error | undefined;
    try { await this.ended; } catch (e: any) { streamErr = e; }
    await this.chain;
    if (this.failed) throw this.failed;
    return { complete: !streamErr && this.tar.finished };
  }

  /** Give up (e.g. Stop): files already handled stay, the rest is dropped. */
  abort() { this.failed = this.failed ?? new Error('Stopped'); try { this.gunzip.destroy(); } catch { /* already closed */ } }
}
