// Local backup history: every version that gets replaced (or uploaded) is kept,
// compressed and de-duplicated by content hash, with a size cap and an age cap.
// Layout:  <root>/log.jsonl                 one JSON line per event (readable log)
//          <root>/objects/ab/<sha256>.gz     file contents, stored once per hash
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import * as crypto from 'crypto';

export type BackupAction =
  | 'uploaded'          // what you uploaded
  | 'downloaded'        // what you downloaded from the server
  | 'server-replaced'   // the server's version just before your upload overwrote it
  | 'local-replaced'    // your local version just before a download overwrote it
  | 'restored-over';    // your local version just before restoring a backup over it

export interface BackupEntry {
  id: string;        // unique: time + random
  time: number;      // ms since epoch
  action: BackupAction;
  rel: string;       // path relative to the project (sftp.json context)
  hash: string;      // sha256 of the raw bytes
  size: number;      // uncompressed bytes
  stored: number;    // compressed bytes on disk (0 if de-duplicated)
  user: string;
  machine: string;
  note?: string;
}

export interface Limits { maxBytes: number; maxAgeMs: number; }

export class BackupStore {
  private entries?: BackupEntry[];
  private lastPrune = 0;

  constructor(public readonly root: string, private who: { user: string; machine: string }, private limits: () => Limits) {}

  private get logFile() { return path.join(this.root, 'log.jsonl'); }
  private objPath(hash: string) { return path.join(this.root, 'objects', hash.slice(0, 2), hash + '.gz'); }

  list(): BackupEntry[] {
    if (!this.entries) {
      this.entries = [];
      try {
        for (const line of fs.readFileSync(this.logFile, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try { this.entries.push(JSON.parse(line)); } catch { /* skip a torn line */ }
        }
      } catch { /* no log yet */ }
    }
    return this.entries;
  }

  /** Save a version. Identical content is stored once. Returns the entry. */
  add(action: BackupAction, rel: string, data: Buffer, note?: string): BackupEntry {
    const hash = crypto.createHash('sha256').update(data).digest('hex');
    const obj = this.objPath(hash);
    let stored = 0;
    if (!fs.existsSync(obj)) {
      fs.mkdirSync(path.dirname(obj), { recursive: true });
      const gz = zlib.gzipSync(data);
      const tmp = obj + '.tmp';
      fs.writeFileSync(tmp, gz);
      fs.renameSync(tmp, obj);
      stored = gz.length;
    }
    const time = Date.now();
    const e: BackupEntry = {
      id: `${time.toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      time, action, rel, hash, size: data.length, stored,
      user: this.who.user, machine: this.who.machine, ...(note ? { note } : {}),
    };
    fs.mkdirSync(this.root, { recursive: true });
    fs.appendFileSync(this.logFile, JSON.stringify(e) + '\n');
    this.list().push(e);
    if (Date.now() - this.lastPrune > 60_000) this.prune();
    return e;
  }

  read(e: BackupEntry): Buffer {
    return zlib.gunzipSync(fs.readFileSync(this.objPath(e.hash)));
  }

  /** Bytes used on disk by stored objects. */
  diskUsage(): number {
    let total = 0;
    const dir = path.join(this.root, 'objects');
    let subs: string[] = [];
    try { subs = fs.readdirSync(dir); } catch { return 0; }
    for (const s of subs) {
      for (const f of fs.readdirSync(path.join(dir, s))) {
        try { total += fs.statSync(path.join(dir, s, f)).size; } catch { /* gone */ }
      }
    }
    return total;
  }

  /**
   * Drop entries older than the age limit, then the oldest entries until the
   * objects fit in the size limit. Objects no longer referenced are deleted.
   */
  prune(now = Date.now()): { removedEntries: number; freedBytes: number } {
    this.lastPrune = now;
    const { maxBytes, maxAgeMs } = this.limits();
    let entries = this.list().slice().sort((a, b) => a.time - b.time);
    const before = entries.length;
    if (maxAgeMs > 0) entries = entries.filter((e) => now - e.time <= maxAgeMs);

    // size of each object once, attributed to its newest entry
    const objSize = new Map<string, number>();
    for (const e of entries) {
      if (!objSize.has(e.hash)) {
        try { objSize.set(e.hash, fs.statSync(this.objPath(e.hash)).size); } catch { objSize.set(e.hash, 0); }
      }
    }
    if (maxBytes > 0) {
      let total = [...objSize.values()].reduce((a, b) => a + b, 0);
      const refs = new Map<string, number>();
      for (const e of entries) refs.set(e.hash, (refs.get(e.hash) ?? 0) + 1);
      let i = 0;
      while (total > maxBytes && i < entries.length) {
        const e = entries[i++];
        const left = refs.get(e.hash)! - 1;
        refs.set(e.hash, left);
        if (left === 0) total -= objSize.get(e.hash) ?? 0;
      }
      entries = entries.slice(i);
    }

    const removed = before - entries.length;
    let freed = 0;
    if (removed > 0) {
      const keep = new Set(entries.map((e) => e.hash));
      for (const e of this.list()) {
        if (keep.has(e.hash)) continue;
        const p = this.objPath(e.hash);
        try { freed += fs.statSync(p).size; fs.unlinkSync(p); } catch { /* already gone */ }
        keep.add(e.hash); // don't try twice
      }
      const tmp = this.logFile + '.tmp';
      fs.writeFileSync(tmp, entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
      fs.renameSync(tmp, this.logFile);
      this.entries = entries;
    }
    return { removedEntries: removed, freedBytes: freed };
  }
}

/** Folder-safe name for a project. */
export function projectFolderName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/^\.+/, '').slice(0, 80) || 'project';
}
