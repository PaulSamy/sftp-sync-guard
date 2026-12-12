// Fast-check tests + benchmark against the local test SSH server.
// Usage: node test/fastscan.js  (after compile)
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert/strict');
const { execFileSync } = require('child_process');
const { start } = require('./fake-server');
const { RemoteClient, hashLocalTree } = require('../out/core/remote');
const { fastScan, emptyCache, pruneExpr } = require('../out/core/fastscan');

const toBash = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());
const BASH = process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' : 'bash';
let passed = 0;
const ok = (n) => { passed++; console.log('  ✓ ' + n); };
const N = Number(process.env.FILES || 3000), IMAGES = Number(process.env.IMAGES || 30);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sftpguard-fast-'));
  const srv = path.join(tmp, 'server'), loc = path.join(tmp, 'local');
  for (let i = 0; i < N; i++) {
    const rel = `app/mod${i % 50}/file${i}.php`;
    const body = `<?php // file ${i}\n` + 'echo "x";\n'.repeat(40);
    for (const root of [srv, loc]) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
  }
  for (let i = 0; i < IMAGES; i++) {
    const img = crypto.randomBytes(3 * 1024 * 1024);
    for (const root of [srv, loc]) { fs.mkdirSync(path.join(root, 'gallery'), { recursive: true }); fs.writeFileSync(path.join(root, 'gallery', `img${i}.jpg`), img); }
  }
  const totalMB = Math.round((N * 450 + IMAGES * 3 * 1048576) / 1048576);
  console.log(`  dataset: ${N} code files + ${IMAGES} images (~${totalMB} MB per side)`);

  const server = await start({ port: 22077, user: 'dev', password: 'devpass' });
  const cfg = { host: '127.0.0.1', port: 22077, username: 'dev', password: 'devpass', connectTimeout: 5000 };
  const c = new RemoteClient(cfg, async () => ({}), () => {});
  const R = toBash(srv);
  const none = () => false;
  await c.hashFile(R + '/nope', false); // warm up connection

  // old method
  let t = Date.now();
  const oldRemote = await c.hashTree(R, ['.git', 'node_modules'], false);
  const oldLocal = await hashLocalTree(loc, ['.git', 'node_modules'], none, false);
  const tOld = Date.now() - t;

  // fast: first run (empty cache) and second run (nothing changed)
  const cache = emptyCache();
  const args = { client: c, remoteRoot: R, localRoot: loc, pruneNames: ['.git', 'node_modules'], pruneDirs: [], isIgnored: none, cache, deep: false };
  t = Date.now(); const first = await fastScan(args); const tFirst = Date.now() - t;
  t = Date.now(); const second = await fastScan(args); const tSecond = Date.now() - t;

  assert.ok(first && second, 'fast scan supported');
  assert.equal(first.remote.size, oldRemote.size);
  for (const [k, v] of oldRemote) assert.equal(first.remote.get(k), v, k);
  for (const [k, v] of oldLocal) assert.equal(first.local.get(k), v, k);
  assert.equal(second.remoteStats.hashed, 0); assert.equal(second.localStats.hashed, 0);
  ok('same hashes as the full method; repeat run hashes 0 files');

  console.log(`\n  BENCHMARK (both sides)
    old full check ............ ${tOld} ms
    new, first run ............ ${tFirst} ms   (hashes everything once)
    new, nothing changed ...... ${tSecond} ms   (${(tOld / Math.max(1, tSecond)).toFixed(0)}x faster)\n`);

  // edits are picked up: server edit, local edit, new file, deleted file
  fs.writeFileSync(path.join(srv, 'app/mod1/file1.php'), 'teammate edit');
  fs.writeFileSync(path.join(loc, 'app/mod2/file2.php'), 'my edit');
  fs.writeFileSync(path.join(srv, 'app/new.php'), 'new on server');
  fs.unlinkSync(path.join(loc, 'app/mod3/file3.php'));
  t = Date.now(); const third = await fastScan(args); const tThird = Date.now() - t;
  assert.equal(third.remoteStats.hashed, 2); assert.equal(third.localStats.hashed, 1);
  assert.equal(third.remote.get('app/mod1/file1.php'), crypto.createHash('sha256').update('teammate edit').digest('hex'));
  assert.equal(third.local.get('app/mod2/file2.php'), crypto.createHash('sha256').update('my edit').digest('hex'));
  assert.ok(third.remote.has('app/new.php') && !third.local.has('app/mod3/file3.php'));
  ok(`edits, new and deleted files detected; only 3 files hashed (${tThird} ms)`);

  // same size + timestamp forced back (what some upload tools do): change time still catches it
  const f = path.join(srv, 'app/mod4/file4.php');
  const orig = fs.readFileSync(f);
  const same = Buffer.from(orig); same[10] = same[10] === 65 ? 66 : 65;
  await new Promise((r) => setTimeout(r, 1100));
  execFileSync(BASH, ['-c', `stat -c %y "${toBash(f)}" > /tmp/sg_m; cat > "${toBash(f)}"; touch -d "$(cat /tmp/sg_m)" "${toBash(f)}"`], { input: same });
  const fourth = await fastScan(args);
  assert.equal(fourth.remote.get('app/mod4/file4.php'), crypto.createHash('sha256').update(same).digest('hex'));
  ok('same-size edit with the modified time put back is still caught (change time)');

  // ignored folder is skipped on the server before any work
  const pr = await fastScan({ ...args, cache: emptyCache(), pruneDirs: ['gallery'], isIgnored: (r) => r.startsWith('gallery/') });
  assert.ok(![...pr.remote.keys()].some((k) => k.startsWith('gallery/')) && ![...pr.local.keys()].some((k) => k.startsWith('gallery/')));
  ok('ignored folders (e.g. gallery/) are skipped on both sides');

  // deep check re-hashes everything
  const deep = await fastScan({ ...args, deep: true });
  assert.equal(deep.remoteStats.hashed, deep.remoteStats.files);
  ok('deep check re-hashes every file');

  // progress: one percentage for the whole check (listing + hashing), never backwards, ends at 100%
  {
    const seen = [];
    const warm = emptyCache();
    await fastScan({ ...args, cache: warm });               // previous check gives the expected file counts
    const pg = await fastScan({ ...args, cache: warm, deep: true, onProgress: (p) => seen.push(p) });
    const pcts = seen.map((p) => p.pct).filter((x) => x !== undefined);
    assert.ok(pcts.length > 5, 'reports progress many times');
    for (let i = 1; i < pcts.length; i++) assert.ok(pcts[i] >= pcts[i - 1], 'never goes backwards');
    assert.equal(pcts[pcts.length - 1], 100, 'ends at 100%');
    assert.ok(seen.some((p) => /^Listing files/.test(p.detail) && p.pct > 0), 'listing itself moves the ring');
    assert.ok(seen.some((p) => p.totalBytes > 0 && p.doneBytes === p.totalBytes), 'bytes reach the total');
    assert.match(seen[seen.length - 1].filesText, /compared$/);
    // first check ever: no expected counts yet, so a live count instead of a made-up percentage
    const cold = [];
    await fastScan({ ...args, cache: emptyCache(), onProgress: (p) => cold.push(p) });
    assert.ok(cold.some((p) => p.pct === undefined && /found$/.test(p.filesText)), 'first check shows "N found"');
    ok(`progress: ${pcts.length} updates, listing counted, never backwards, ends at 100%`);
  }

  // parallel server hashing gives exactly the same result as one batch at a time
  {
    const one = await fastScan({ ...args, cache: emptyCache(), deep: true, parallel: 1 });
    const four = await fastScan({ ...args, cache: emptyCache(), deep: true, parallel: 4 });
    assert.equal(four.remote.size, one.remote.size);
    for (const [k, v] of one.remote) assert.equal(four.remote.get(k), v, k);
    ok(`parallel hashing (4 at once) matches one-at-a-time on ${one.remote.size} files`);
  }

  // Stop: a running check ends quickly with "Stopped"
  {
    const ac = new AbortController();
    const t0 = Date.now();
    const run = fastScan({ ...args, cache: emptyCache(), deep: true, signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(run, /Stopped/);
    ok(`Stop ends a running check (${Date.now() - t0} ms)`);
  }

  // odd names
  fs.writeFileSync(path.join(srv, "app/it's $weird & name.txt"), 'w');
  const odd = await fastScan(args);
  assert.equal(odd.remote.get("app/it's $weird & name.txt"), crypto.createHash('sha256').update('w').digest('hex'));
  assert.equal(pruneExpr(['.git'], ["a'b"]), `\\( -name '.git' -o -path './a'\\''b' \\) -prune -o`);
  ok('file names with quotes, $ and spaces');

  c.close(); server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nAll ${passed} fast-check tests passed.`);
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
