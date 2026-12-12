import * as https from 'https';

/** GET with redirects; the token is only ever sent to api.github.com. */
export function fetchFollow(url: string, accept: string, token: string | undefined, redirects: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers: Record<string, string> = { 'User-Agent': 'sftp-sync-guard', Accept: accept };
    // Only send the token to GitHub itself, never to the storage host it redirects to.
    if (token && u.hostname === 'api.github.com') headers.Authorization = `Bearer ${token}`;
    https.get(u, { headers, timeout: 20000 }, (res) => {
      const code = res.statusCode ?? 0;
      if (code >= 300 && code < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(fetchFollow(new URL(res.headers.location, u).toString(), accept, token, redirects - 1));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => (code >= 200 && code < 300 ? resolve(Buffer.concat(chunks)) : reject(new Error(`HTTP ${code}`))));
    }).on('error', reject).on('timeout', function (this: any) { this.destroy(new Error('timeout')); });
  });
}
