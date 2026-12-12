// Fast whole-project check.
//
// A plain check reads every byte of every file on both sides each time. This one:
//   1. lists files with size + modified time + change time (no file contents read:
//      one `find -printf` on the server, fs.stat locally) - milliseconds;
//   2. reuses the hash from the previous scan for every file whose signature is
//      unchanged ("change time" can't be faked by upload tools, so edits always show);
//   3. hashes only new/changed files, in one batch command.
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
export async function remoteList(c: RemoteClient, root: string, names: string[], dirs: string[]): Promise<Map<string, string> | undefined> {
  const cmd = `cd ${shQuote(root)} 2>/dev/null || exit 0; find . ${pruneExpr(names, dirs)} -type f -printf '%P\\0%s %T@ %C@\\0'`;
  const r = await c.exec(cmd);
  if (!r) return undefined;
  if (r.code !== 0 && !r.stdout) return undefined; // e.g. find without -printf
  const parts = r.stdout.split('\0');
  const map = new Map<string, string>();
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) map.set(parts[i], parts[i + 1]);
  return map;
}

/** sha256 of many remote files in one command. Paths relative to root. */
export async function remoteHashMany(c: RemoteClient, root: string, rels: string[]): Promise<Map<string, string> | undefined> {
  const out = new Map<string, string>();
  if (!rels.length) return out;
  const input = Buffer.from(rels.join('\0') + '\0', 'utf8');
  const r = await c.execInput(`cd ${shQuote(root)} && xargs -0 -r sha256sum -z --`, input);
  if (!r) return undefined;
  for (const rec of r.stdout.split('\0')) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/s.exec(rec);
    if (m) out.set(m[2], m[1]);
  }
  if (!out.size && rels.length) return undefined; // no -z support etc.
  return out;
}

/** List local files: rel -> { sig, abs }. */
export async function localList(root: string, names: string[], isIgnored: (rel: string) => boolean): Promise<Map<string, { sig: string; abs: string }>> {
  const map = new Map<string, { sig: string; abs: string }>();
  const walk = async (rel: string) => {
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
export async function fastScan(opts: {
  client: RemoteClient; remoteRoot: string; localRoot: string;
  pruneNames: string[]; pruneDirs: string[]; isIgnored: (rel: string) => boolean;
  cache: ScanCache; deep: boolean;
  onPhase?: (text: string) => void;
  onLocalHashed?: (rel: string, bytes: number, done: number, total: number) => void;
}): Promise<{ remote: Map<string, string>; local: Map<string, string>; remoteStats: ScanStats; localStats: ScanStats } | undefined> {
  const { client, cache } = opts;

  // ---- server
  let t0 = Date.now();
  opts.onPhase?.('Listing files on the server…');
  const rlist = await remoteList(client, opts.remoteRoot, opts.pruneNames, opts.pruneDirs);
  if (!rlist) return undefined;
  const rkeep = [...rlist].filter(([rel]) => !opts.isIgnored(rel));
  const rneed = rkeep.filter(([rel, sig]) => opts.deep || cache.remote[rel]?.[0] !== sig).map(([rel]) => rel);
  opts.onPhase?.(rneed.length ? `Hashing ${rneed.length} new or changed file${rneed.length === 1 ? '' : 's'} on the server…` : `Server: ${rkeep.length} files, nothing changed`);
  const rhashed = await remoteHashMany(client, opts.remoteRoot, rneed);
  if (!rhashed) return undefined;
  const remote = new Map<string, string>();
  const newRemote: HashCache = {};
  for (const [rel, sig] of rkeep) {
    const h = rhashed.get(rel) ?? (cache.remote[rel]?.[0] === sig ? cache.remote[rel][1] : undefined);
    if (!h) continue; // vanished between list and hash
    remote.set(rel, h);
    newRemote[rel] = [sig, h];
  }
  const remoteStats: ScanStats = { files: rkeep.length, hashed: rneed.length, reused: rkeep.length - rneed.length, ms: Date.now() - t0 };

  // ---- local
  t0 = Date.now();
  opts.onPhase?.('Listing files on this PC…');
  const llist = await localList(opts.localRoot, opts.pruneNames, opts.isIgnored);
  const local = new Map<string, string>();
  const newLocal: HashCache = {};
  let lhashed = 0;
  const todo: [string, { sig: string; abs: string }][] = [];
  for (const [rel, v] of llist) {
    const c = cache.local[rel];
    if (!opts.deep && c && c[0] === v.sig) { local.set(rel, c[1]); newLocal[rel] = c; }
    else todo.push([rel, v]);
  }
  // hash changed local files, a few at a time
  for (let i = 0; i < todo.length; i += 16) {
    await Promise.all(todo.slice(i, i + 16).map(async ([rel, v]) => {
      try {
        const buf = await fs.promises.readFile(v.abs);
        const h = sha256(buf);
        local.set(rel, h); newLocal[rel] = [v.sig, h]; lhashed++;
        opts.onLocalHashed?.(rel, buf.length, lhashed, todo.length);
      } catch { /* vanished */ }
    }));
  }
  const localStats: ScanStats = { files: llist.size, hashed: lhashed, reused: llist.size - todo.length, ms: Date.now() - t0 };

  cache.remote = newRemote;
  cache.local = newLocal;
  if (opts.deep) cache.deepAt = Date.now();
  return { remote, local, remoteStats, localStats };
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
