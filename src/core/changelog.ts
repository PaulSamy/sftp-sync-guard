// Shared team changelog: one JSON line per upload, appended to a file on the
// server (in the SSH user's home, never inside the website folder).

export interface ChangeEntry {
  time: number;
  who: string;        // display name of the person who uploaded
  machine: string;
  action: 'uploaded' | 'overwrote';  // overwrote = uploaded over someone else's newer version
  rel: string;
  size: number;
  hash: string;
  prevHash?: string | null;          // server hash before the upload (null = new file)
  added?: number;     // lines added
  removed?: number;   // lines removed
}

export function parseChangelog(text: string): ChangeEntry[] {
  const out: ChangeEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.time === 'number' && typeof e.rel === 'string') out.push(e);
    } catch { /* skip torn or foreign lines */ }
  }
  return out;
}

/** Approximate "+added −removed" line counts (multiset of lines; fast, no full diff). */
export function lineStats(before: Buffer | null, after: Buffer): { added: number; removed: number } {
  const count = (b: Buffer | null) => {
    const m = new Map<string, number>();
    if (!b) return m;
    for (const l of b.toString('utf8').replace(/\r\n/g, '\n').split('\n')) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  if (isBinary(after) || (before && isBinary(before))) return { added: 0, removed: 0 };
  const a = count(before), b = count(after);
  let added = 0, removed = 0;
  for (const [l, n] of b) added += Math.max(0, n - (a.get(l) ?? 0));
  for (const [l, n] of a) removed += Math.max(0, n - (b.get(l) ?? 0));
  return { added, removed };
}

function isBinary(b: Buffer): boolean {
  return b.subarray(0, 8000).includes(0);
}

/** A readable, day-grouped changelog (Markdown). */
export function renderChangelog(entries: ChangeEntry[], project: string): string {
  const sorted = entries.slice().sort((a, b) => b.time - a.time);
  const lines = [`# Changelog: ${project}`, '', `${sorted.length} upload(s), newest first.`, ''];
  let day = '';
  for (const e of sorted) {
    const d = new Date(e.time);
    const dayStr = d.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    if (dayStr !== day) { day = dayStr; lines.push(`## ${dayStr}`, ''); }
    const t = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    const stats = e.added !== undefined ? ` (+${e.added} −${e.removed})` : '';
    const what = e.prevHash === null ? 'added' : e.action === 'overwrote' ? '**overwrote**' : 'changed';
    lines.push(`- ${t} · **${e.who}** ${what} \`${e.rel}\`${stats}`);
  }
  return lines.join('\n') + '\n';
}

export function timeAgo(t: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString();
}

/** Local calendar day of a timestamp, as "YYYY-MM-DD" (for grouping). */
export function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** "Today", "Yesterday", or e.g. "Mon, 8 Dec" (with the year when it isn't this year). */
export function dayLabel(t: number, now = Date.now()): string {
  const k = dayKey(t);
  if (k === dayKey(now)) return 'Today';
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (k === dayKey(y.getTime())) return 'Yesterday';
  const d = new Date(t);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** Group items (newest first) by local day, keeping their order. */
export function groupByDay<T extends { time: number }>(items: T[], now = Date.now()): { key: string; label: string; items: T[] }[] {
  const out: { key: string; label: string; items: T[] }[] = [];
  for (const it of [...items].sort((a, b) => b.time - a.time)) {
    const key = dayKey(it.time);
    const last = out[out.length - 1];
    if (last && last.key === key) last.items.push(it);
    else out.push({ key, label: dayLabel(it.time, now), items: [it] });
  }
  return out;
}
