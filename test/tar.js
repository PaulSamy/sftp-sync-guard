// Streaming tar reader (batched downloads). Archives are made by real GNU tar (Git Bash on
// Windows), fed to the reader in random-sized chunks, and every file must come out exact.
const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { TarReader, TarGzReader } = require('../out/core/tarstream');

const BASH = process.env.TEST_BASH || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' : 'bash');
const toBash = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());
let passed = 0;
const ok = (m) => { passed++; console.log('  ✓ ' + m); };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sftpguard-tar-'));
const src = path.join(root, 'src');
const files = {
  'index.php': Buffer.from('<?php echo "hi";\r\n'),
  'empty.txt': Buffer.alloc(0),
  'exact512.bin': crypto.randomBytes(512),
  'img/logo.png': crypto.randomBytes(70000),
  ['deep/' + 'a'.repeat(60) + '/' + 'b'.repeat(60) + '/' + 'c'.repeat(60) + '/file.txt']: Buffer.from('long path\n'),
  ['deep/' + 'x'.repeat(120) + '.txt']: Buffer.from('long base name\n'),
  'عربي/ملف.txt': Buffer.from('unicode\n'),
  'quote\'s $dollar & space.txt': Buffer.from('odd chars\n'),
  '-dash-first.txt': Buffer.from('dash\n'),
};
for (const [rel, data] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
  fs.writeFileSync(path.join(src, rel), data);
}
const list = Object.keys(files).map((r) => './' + r).join('\0') + '\0';
fs.writeFileSync(path.join(root, 'list'), list);

// the same command shape the extension sends to the server
const make = (format, extra = '') => {
  const out = path.join(root, `a-${format}.tgz`);
  execFileSync(BASH, ['-c', `cd ${JSON.stringify(toBash(src))} && tar -czf - --format=${format} ${extra} --no-recursion --null -T - < ${JSON.stringify(toBash(path.join(root, 'list')))} > ${JSON.stringify(toBash(out))}`], { stdio: 'pipe' });
  return fs.readFileSync(out);
};

const feed = async (gz, chunk) => {
  const got = new Map();
  const r = new TarGzReader(async (f) => { await new Promise((res) => setImmediate(res)); got.set(f.name, f.data); });
  for (let i = 0; i < gz.length;) { const n = chunk(); r.push(gz.subarray(i, i + n)); i += n; }
  const { complete } = await r.end();
  return { got, complete };
};

(async () => {
  try {
    for (const format of ['gnu', 'pax', 'ustar']) {
      let gz;
      try { gz = make(format); } catch (e) { if (format === 'ustar') { ok('ustar can\'t store the longest names (expected), skipped'); continue; } throw e; }
      for (const [label, chunk] of [['1-byte chunks', () => 1], ['random chunks', () => 1 + Math.floor(Math.random() * 3000)], ['one piece', () => gz.length]]) {
        const { got, complete } = await feed(gz, chunk);
        assert.ok(complete, `${format} ${label}: end marker seen`);
        assert.equal(got.size, Object.keys(files).length, `${format} ${label}: file count`);
        for (const [rel, data] of Object.entries(files)) assert.ok(got.get(rel)?.equals(data), `${format} ${label}: ${rel}`);
      }
      ok(`${format} format: every file exact (long and unicode names, empty, 512-byte, binary), in 1-byte, random and whole chunks`);
    }

    // names Windows can't create, as a Linux server would send them
    {
      const gz = make('gnu', "--transform='s,^\\./index\\.php$,./tracks/2a09:bac1::61.txt,'");
      const { got } = await feed(gz, () => 777);
      assert.ok(got.get('tracks/2a09:bac1::61.txt')?.equals(files['index.php']));
      ok('a name with ":" comes through as-is (the extension decides what to do with it)');
    }

    // a cut-off stream (connection dropped): files before the cut are complete, the rest missing, never partial
    {
      const gz = make('gnu');
      const raw = require('zlib').gunzipSync(gz);
      const cut = require('zlib').gzipSync(raw.subarray(0, Math.floor(raw.length / 2)));
      const { got, complete } = await feed(cut, () => 1000);
      assert.ok(!complete, 'reported incomplete');
      for (const [name, data] of got) assert.ok(files[name].equals(data), `partial file returned: ${name}`);
      assert.ok(got.size > 0 && got.size < Object.keys(files).length);
      ok(`a stream cut in the middle gives ${got.size} complete files and no half file`);
    }

    // a damaged header is an error, not garbage files
    {
      const raw = Buffer.alloc(1024, 0x41);
      assert.throws(() => new TarReader(() => {}).push(raw), /checksum/);
      ok('damaged data is refused');
    }

    // ---- downloadBatch against the local SSH test server
    {
      const { start } = require('./fake-server');
      const { RemoteClient } = require('../out/core/remote');
      const server = await start({ port: 22078, user: 'dev', password: 'devpass' });
      const cfg = { host: '127.0.0.1', port: 22078, username: 'dev', password: 'devpass', connectTimeout: 5000 };
      const logs = [];
      const c = new RemoteClient(cfg, async () => ({}), (m) => logs.push(m));
      try {
        const many = {};
        for (let i = 0; i < 600; i++) many[`many/f${i}.php`] = Buffer.from(`<?php // ${i} ${'x'.repeat(i % 300)}\n`);
        const all = { ...files, ...many };
        for (const [rel, data] of Object.entries(many)) { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), data); }
        const rels = Object.keys(all);
        const listing = () => { const out = []; const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isDirectory()) walk(p); else out.push(p + ' ' + fs.statSync(p).size); } }; walk(root); return out.sort().join('\n'); };
        const before = listing();
        const got = new Map();
        const t0 = Date.now();
        const res = await c.downloadBatch(toBash(src), [...rels, 'gone/deleted-before.txt'], (rel, data) => { got.set(rel, data); });
        const ms = Date.now() - t0;
        assert.ok(res, 'server can batch');
        assert.equal(got.size, rels.length, 'every file arrived');
        for (const r of rels) assert.ok(got.get(r).equals(all[r]), r);
        assert.ok(!res.has('gone/deleted-before.txt'), 'a missing file is reported as not received');
        ok(`downloadBatch: ${rels.length} files (odd names included) in one stream, ${ms} ms; a deleted file is left for one-by-one`);
        assert.equal(listing(), before, 'nothing created or changed on the server side');
        ok('nothing is written on the server: no archive, list or temp file left behind');

        // only names that were asked for are handed out, even if the stream has more
        const got2 = new Map();
        await c.downloadBatch(toBash(src), ['index.php'], (rel, d) => got2.set(rel, d));
        assert.deepEqual([...got2.keys()], ['index.php']);
        ok('only requested names are written');

        // Stop in the middle: the call ends, files already handed out are whole, no half file
        const ac = new AbortController();
        const got3 = new Map();
        let first = true;
        const p = c.downloadBatch(toBash(src), rels, async (rel, d) => {
          got3.set(rel, d);
          if (first) { first = false; ac.abort(); }
        }, ac.signal);
        await assert.rejects(p, /Stopped/);
        for (const [r, d] of got3) assert.ok(d.equals(all[r]));
        assert.ok(got3.size < rels.length);
        ok(`Stop mid-stream: ended, ${got3.size} whole file(s) kept, the rest not written`);

        // a server without GNU tar: falls back (undefined), and says so once
        const c2 = new RemoteClient({ ...cfg, port: 22078, username: 'dev' }, async () => ({}), (m) => logs.push(m));
        const origExec = c2.execStream.bind(c2);
        c2.execStream = (cmd, input, onData, signal) => origExec(cmd.replace('tar -czf', 'tar-not-installed -czf'), input, onData, signal);
        const res4 = await c2.downloadBatch(toBash(src), ['index.php'], () => { throw new Error('should not be called'); });
        assert.equal(res4, undefined);
        assert.ok(logs.some((l) => /Batched downloads not available/.test(l)));
        c2.close();
        ok('no tar on the server: returns "not available" so files go one by one');
      } finally {
        c.close();
        server.close();
      }
    }

    console.log(`\nAll ${passed} tar-stream checks passed.`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
