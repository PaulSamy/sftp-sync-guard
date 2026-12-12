// Fast whole-project check.
//
// A plain check reads every byte of every file on both sides each time. This one:
//   1. lists files with size + modified time + change time (no file contents read:
//      one `find -printf` on the server, fs.stat locally) - milliseconds;
//   2. reuses the hash from the previous scan for every file whose signature is
//      unchanged ("change time" can't be faked by upload tools, so edits always show);
//   3. hashes only new/changed files, in batches (server and this PC at the same time),
//      after working out the total size first so progress can be shown.
// With nothing changed, a full check reads zero files.
import * as fs from 'fs';
import * as path from 'path';
import { RemoteClient, shQuote } from './remote';
import { sha256 } from './state';

/** rel path -> [signature, sha256] */
export type HashCache = Record<string, [string, string]>;

export interface ScanCache {
  v: 1;
  remote: HashCache;
  local: HashCache;
  deepAt: number;   // last time everything was re-hashed
}

export const emptyCache = (): ScanCache => ({ v: 1, remote: {}, local: {}, deepAt: 0 });

export interface ScanStats { files: number; hashed: number; reused: number; ms: number; }

/** find prune expression for folder names (anywhere) and exact relative folders. */
export function pruneExpr(names: string[], dirs: string[]): string {
  const parts = [
    ...names.map((n) => `-name ${shQuote(n)}`),
    ...dirs.map((d) => `-path ${shQuote('./' + d)}`),
  ];
  return parts.length ? `\\( ${parts.join(' -o ')} \\) -prune -o` : '';
}

/** List remote files: rel -> "size mtime ctime". undefined if the server can't do it. */
export async function remoteList(c: RemoteClient, root: string, names: string[], dirs: string[], onCount?: (found: number) => void, signal?: AbortSignal): Promise<Map<string, string> | undefined> {
  const cmd = `cd ${shQuote(root)} 2>/dev/null || exit 0; find . ${pruneExpr(names, dirs)} -type f -printf '%P\\0%s %T@ %C@\\0'`;
  let nuls = 0;
  const r = await c.exec(cmd, onCount && ((d) => { for (const b of d) if (b === 0) nuls++; onCount(nuls >> 1); }), signal);
  if (!r) return undefined;
  if (r.code !== 0 && !r.stdout) return undefined; // e.g. find without -printf
  const parts = r.stdout.split('\0');
  const map = new Map<string, string>();
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) map.set(parts[i], parts[i + 1]);
  return map;
}

/** sha256 of many remote files in one command. Paths relative to root. */
export async function remoteHashMany(c: RemoteClient, root: string, rels: string[], signal?: AbortSignal): Promise<Map<string, string> | undefined> {
  const out = new Map<string, string>();
  if (!rels.length) return out;
  const input = Buffer.from(rels.join('\0') + '\0', 'utf8');
  const r = await c.execInput(`cd ${shQuote(root)} && xargs -0 -r sha256sum -z --`, input, signal);
  if (!r) return undefined;
  for (const rec of r.stdout.split('\0')) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/s.exec(rec);
    if (m) out.set(m[2], m[1]);
  }
  if (!out.size && rels.length) return undefined; // no -z support etc.
  return out;
}

/** List local files: rel -> { sig, abs }. */
export async function localList(root: string, names: string[], isIgnored: (rel: string) => boolean, onCount?: (found: number) => void, signal?: AbortSignal): Promise<Map<string, { sig: string; abs: string }>> {
  const map = new Map<string, { sig: string; abs: string }>();
  const walk = async (rel: string) => {
    if (signal?.aborted) throw new Error('Stopped');
    let ents: fs.Dirent[];
    try { ents = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    await Promise.all(ents.map(async (ent) => {
      if (names.includes(ent.name)) return;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!isIgnored(childRel + '/')) await walk(childRel);
      } else if (ent.isFile() && !isIgnored(childRel)) {
        const abs = path.join(root, childRel);
        try {
          const st = await fs.promises.stat(abs, { bigint: true });
          map.set(childRel, { sig: `${st.size} ${st.mtimeNs} ${st.ctimeNs}`, abs });
          if (onCount && (map.size & 63) === 0) onCount(map.size);
        } catch { /* vanished */ }
      }
    }));
  };
  await walk('');
  return map;
}

/**
 * Hash both sides using the cache. Returns rel->hash maps plus stats, and updates
 * the cache in place. `deep` = ignore the cache and re-hash everything.
 */
/** What the progress page shows while a check runs. */
export interface ScanProgress {
  /** 0-100, or undefined while the amount of work is still unknown (first check ever). */
  pct?: number;
  filesText: string;
  doneBytes: number;
  totalBytes: number;
  detail: string;
}

export async function fastScan(opts: {
  client: RemoteClient; remoteRoot: string; localRoot: string;
  pruneNames: string[]; pruneDirs: string[]; isIgnored: (rel: string) => boolean;
  cache: ScanCache; deep: boolean;
  onProgress?: (p: ScanProgress) => void;
  /** Stop request: listing and hashing end early with an Error('Stopped'). */
  signal?: AbortSignal;
  /** How many server hashing batches run at once (separate SSH channels). */
  parallel?: number;
}): Promise<{ remote: Map<string, string>; local: Map<string, string>; remoteSizes: Map<string, number>; remoteStats: ScanStats; localStats: ScanStats } | undefined> {
  const { client, cache } = opts;
  const sizeOf = (sig: string) => Number(sig.split(' ')[0]) || 0;
  const MB = 1048576;
  // Work units, so one ring covers the whole check: listing a file = 1, hashing a file = 1 + 160 per MB
  // (roughly what each costs: ~16k files are listed in the time ~100 MB is hashed).
  const PER_MB = 160;
  const n = (x: number) => x.toLocaleString('en-US');
  const fmt = (b: number) => (b < MB ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / MB).toFixed(b < 10 * MB ? 1 : 0)} MB`);

  // Expected work, from the previous check: how many files each side had (and their size, for a deep check).
  const prevR = Object.keys(cache.remote).length, prevL = Object.keys(cache.local).length;
  const prevBytes = (hc: HashCache) => Object.values(hc).reduce((t, [sig]) => t + sizeOf(sig), 0);
  let total = prevR + prevL + (opts.deep ? prevR + prevL + ((prevBytes(cache.remote) + prevBytes(cache.local)) / MB) * PER_MB : 0);
  let shown = 0;
  const emit = (done: number, p: Omit<ScanProgress, 'pct'>) => {
    let pct: number | undefined;
    if (total > 0) { pct = Math.max(shown, Math.min(99.5, (100 * done) / total)); shown = pct; } // never goes backwards
    opts.onProgress?.({ pct, ...p });
  };

  // ---- 1. list both sides at the same time (no file contents read)
  let rFound = 0, lFound = 0;
  const listing = () => emit(rFound + lFound, {
    filesText: prevR + prevL ? `${n(rFound + lFound)} of ~${n(prevR + prevL)}` : `${n(rFound + lFound)} found`,
    doneBytes: 0, totalBytes: 0, detail: 'Listing files on the server and this PC…',
  });
  listing();
  let t0 = Date.now(), t1 = Date.now(), rListMs = 0, lListMs = 0;
  const [rlist, llist] = await Promise.all([
    remoteList(client, opts.remoteRoot, opts.pruneNames, opts.pruneDirs, (c) => { rFound = c; listing(); }, opts.signal).then((r) => { rListMs = Date.now() - t0; return r; }),
    localList(opts.localRoot, opts.pruneNames, opts.isIgnored, (c) => { lFound = c; listing(); }, opts.signal).then((r) => { lListMs = Date.now() - t1; return r; }),
  ]);
  if (!rlist) return undefined;
  const rkeep = [...rlist].filter(([rel]) => !opts.isIgnored(rel));
  const rneed = rkeep.filter(([rel, sig]) => opts.deep || cache.remote[rel]?.[0] !== sig);
  const local = new Map<string, string>();
  const newLocal: HashCache = {};
  const todo: [string, { sig: string; abs: string }][] = [];
  for (const [rel, v] of llist) {
    const c = cache.local[rel];
    if (!opts.deep && c && c[0] === v.sig) { local.set(rel, c[1]); newLocal[rel] = c; }
    else todo.push([rel, v]);
  }

  // ---- 2. the real scope: everything listed, plus exactly what has to be hashed
  const listed = rlist.size + llist.size;
  const rBytes = rneed.reduce((t, [, sig]) => t + sizeOf(sig), 0);
  const lBytes = todo.reduce((t, [, v]) => t + sizeOf(v.sig), 0);
  const scopeFiles = rneed.length + todo.length, scopeBytes = rBytes + lBytes;
  total = listed + scopeFiles + (scopeBytes / MB) * PER_MB;
  let doneFiles = 0, doneBytes = 0;
  const hashing = (rel = '') => emit(listed + doneFiles + (doneBytes / MB) * PER_MB, {
    filesText: `${n(doneFiles)} / ${n(scopeFiles)}`, doneBytes, totalBytes: scopeBytes,
    detail: rel || `Checking ${n(scopeFiles)} new or changed file${scopeFiles === 1 ? '' : 's'} (${fmt(scopeBytes)})…`,
  });
  const tick = (files: number, bytes: number, rel: string) => { doneFiles += files; doneBytes += bytes; hashing(rel); };
  if (scopeFiles) hashing();
  else emit(listed, { filesText: `${n(listed)} compared`, doneBytes: 0, totalBytes: 0, detail: 'Nothing changed since the last check' });

  // ---- 3. hash server and PC side at the same time
  const remoteJob = (async () => {
    t0 = Date.now();
    // Batches small enough to show progress, few enough (≤ ~40) that the extra SSH round trips
    // cost little: on a normal VPS each one is a few tens of milliseconds.
    const maxFiles = Math.max(1000, Math.ceil(rneed.length / 40));
    const maxBytes = Math.max(64 * 1048576, Math.ceil(rBytes / 40));
    const batches: { rels: string[]; bytes: number }[] = [];
    for (let i = 0; i < rneed.length;) {
      const b = { rels: [] as string[], bytes: 0 };
      while (i < rneed.length && b.rels.length < maxFiles && (b.rels.length === 0 || b.bytes + sizeOf(rneed[i][1]) <= maxBytes)) {
        b.rels.push(rneed[i][0]); b.bytes += sizeOf(rneed[i][1]); i++;
      }
      batches.push(b);
    }
    // Several batches at once, each on its own SSH channel, so the server uses several CPU cores.
    const hashed = new Map<string, string>();
    let next = 0, unsupported = false;
    const worker = async () => {
      while (next < batches.length && !unsupported) {
        if (opts.signal?.aborted) throw new Error('Stopped');
        const b = batches[next++];
        const got = await remoteHashMany(client, opts.remoteRoot, b.rels, opts.signal);
        if (!got) { unsupported = true; return; } // server can't do it: caller falls back
        for (const [k, v] of got) hashed.set(k, v);
        tick(b.rels.length, b.bytes, b.rels[b.rels.length - 1]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(1, opts.parallel ?? 4), batches.length) }, worker));
    if (unsupported) return undefined;
    return { hashed, ms: Date.now() - t0 };
  })();

  let lhashed = 0;
  const localJob = (async () => {
    t1 = Date.now();
    for (let i = 0; i < todo.length; i += 16) {
      if (opts.signal?.aborted) throw new Error('Stopped');
      await Promise.all(todo.slice(i, i + 16).map(async ([rel, v]) => {
        try {
          const buf = await fs.promises.readFile(v.abs);
          const h = sha256(buf);
          local.set(rel, h); newLocal[rel] = [v.sig, h]; lhashed++;
          tick(1, sizeOf(v.sig), rel);
        } catch { /* vanished */ }
      }));
    }
    return Date.now() - t1;
  })();

  const [r, lHashMs] = await Promise.all([remoteJob, localJob]);
  if (!r) return undefined;

  const remote = new Map<string, string>();
  const remoteSizes = new Map<string, number>();
  const newRemote: HashCache = {};
  for (const [rel, sig] of rkeep) {
    const h = r.hashed.get(rel) ?? (cache.remote[rel]?.[0] === sig ? cache.remote[rel][1] : undefined);
    if (!h) continue; // vanished between list and hash
    remote.set(rel, h);
    remoteSizes.set(rel, sizeOf(sig));
    newRemote[rel] = [sig, h];
  }
  const remoteStats: ScanStats = { files: rkeep.length, hashed: rneed.length, reused: rkeep.length - rneed.length, ms: rListMs + r.ms };
  const localStats: ScanStats = { files: llist.size, hashed: lhashed, reused: llist.size - todo.length, ms: lListMs + lHashMs };
  opts.onProgress?.({ pct: 100, filesText: `${n(rkeep.length + llist.size)} compared`, doneBytes, totalBytes: scopeBytes, detail: 'Comparing…' });

  cache.remote = newRemote;
  cache.local = newLocal;
  if (opts.deep) cache.deepAt = Date.now();
  return { remote, local, remoteSizes, remoteStats, localStats };
}

export function loadCache(file: string): ScanCache {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (c && c.v === 1) return c;
  } catch { /* none yet */ }
  return emptyCache();
}

export function saveCache(file: string, c: ScanCache) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(c));
  fs.renameSync(tmp, file);
}
