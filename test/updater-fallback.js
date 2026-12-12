// Update check fallback: if api.github.com fails, the latest release is found via github.com.
// Needs network; run with: node test/updater-fallback.js
const assert = require('assert');
const Module = require('module');
const load = Module._load;
Module._load = function (r, ...a) { return r === 'vscode' ? { workspace: { getConfiguration: () => ({ get: () => undefined }) } } : load.call(this, r, ...a); };
const { Updater } = require('../out/updater.js');
const http = require('../out/core/http.js');

(async () => {
  const logs = [];
  const ctx = { extension: { packageJSON: { name: 'sftp-sync-guard', version: '0.0.1', repository: { url: 'https://github.com/PaulSamy/sftp-sync-guard' } } },
    secrets: { get: async () => undefined }, globalState: { get: () => 0, update: async () => {} } };
  const u = new Updater(ctx, (m) => logs.push(m));
  // Make every API call fail like a dropped connection.
  const realGet = u.get.bind(u);
  let apiCalls = 0;
  u.get = (url, ...rest) => { if (url.includes('api.github.com')) { apiCalls++; return Promise.reject(new Error('timeout')); } return realGet(url, ...rest); };

  const rel = await u.latestRelease('PaulSamy/sftp-sync-guard');
  assert.strictEqual(apiCalls, 3, 'API is retried 3 times first');
  assert.match(rel.tag_name, /^v\d+\.\d+\.\d+$/);
  const v = rel.tag_name.slice(1);
  assert.strictEqual(rel.assets[0].name, `sftp-sync-guard-${v}.vsix`);
  assert.ok(rel.body.length > 20, 'release notes come from the tag\'s CHANGELOG.md');
  const vsix = await http.fetchFollow(rel.assets[0].browser_download_url, 'application/octet-stream', undefined, 5, { timeout: 60000 });
  assert.ok(vsix.length > 100000 && vsix.slice(0, 2).toString() === 'PK', 'the .vsix downloads from github.com');
  assert.ok(logs.some((l) => /GitHub API unreachable/.test(l)));
  console.log(`Fallback found ${rel.tag_name}, notes ${rel.body.length} chars, .vsix ${vsix.length} bytes.`);

  // Retry helper: retries network errors, not 404s.
  let n = 0;
  assert.strictEqual(await http.withRetry(async () => { if (++n < 3) throw new Error('timeout'); return 'ok'; }, 3, 1), 'ok');
  n = 0;
  await assert.rejects(http.withRetry(async () => { n++; throw new Error('HTTP 404'); }, 3, 1), /404/);
  assert.strictEqual(n, 1, '404 is not retried');
  assert.strictEqual(http.changelogSection('# C\n\n## 0.5.3\n\n- a\n- b\n\n## 0.5.2\n\n- c', '0.5.3'), '- a\n- b');
  console.log('All update-fallback checks passed.');
})().catch((e) => { console.error(e); process.exit(1); });
