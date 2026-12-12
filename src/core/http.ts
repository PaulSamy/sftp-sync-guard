import * as https from 'https';

export interface FetchOptions {
  /** Milliseconds without any data before giving up. */
  timeout?: number;
  /** Follow redirects (default) or return the redirect target instead. */
  follow?: boolean;
}

/** GET with redirects; the token is only ever sent to api.github.com. */
export function fetchFollow(url: string, accept: string, token: string | undefined, redirects: number, opts: FetchOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers: Record<string, string> = { 'User-Agent': 'sftp-sync-guard', Accept: accept };
    // Only send the token to GitHub itself, never to the storage host it redirects to.
    if (token && u.hostname === 'api.github.com') headers.Authorization = `Bearer ${token}`;
    https.get(u, { headers, timeout: opts.timeout ?? 20000 }, (res) => {
      const code = res.statusCode ?? 0;
      if (code >= 300 && code < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(fetchFollow(new URL(res.headers.location, u).toString(), accept, token, redirects - 1, opts));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => (code >= 200 && code < 300 ? resolve(Buffer.concat(chunks)) : reject(new Error(`HTTP ${code}`))));
    }).on('error', reject).on('timeout', function (this: any) { this.destroy(new Error('timeout')); });
  });
}

/** Where `url` redirects to, without following it (null if it doesn't redirect). */
export function redirectTarget(url: string, timeout = 10000): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    https.get(u, { headers: { 'User-Agent': 'sftp-sync-guard' }, timeout }, (res) => {
      res.resume();
      const loc = res.headers.location;
      resolve((res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400 && loc ? new URL(loc, u).toString() : null);
    }).on('error', reject).on('timeout', function (this: any) { this.destroy(new Error('timeout')); });
  });
}

/** Run `fn` up to `tries` times, waiting a little longer after each failure. Retries only network errors. */
export async function withRetry<T>(fn: () => Promise<T>, tries = 3, waitMs = 1500): Promise<T> {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e: any) {
      last = e;
      if (/^HTTP 4\d\d$/.test(e?.message ?? '')) throw e; // 404/403 won't fix itself
      if (i < tries - 1) await new Promise((r) => setTimeout(r, waitMs * (i + 1)));
    }
  }
  throw last;
}

/** The changelog section for one version, e.g. from "## 0.5.3" up to the next "## ". */
export function changelogSection(md: string, version: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => new RegExp(`^##\\s+v?${version.replace(/\./g, '\\.')}\\b`).test(l));
  if (start < 0) return '';
  let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}
