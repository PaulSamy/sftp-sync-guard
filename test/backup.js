// Tests for the local backup store. Usage: node test/backup.js (after compile)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { BackupStore, projectFolderName } = require('../out/core/backup');

let passed = 0;
const ok = (n) => { passed++; console.log('  ✓ ' + n); };
const DAY = 86400000;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sftpguard-bk-'));
let limits = { maxBytes: 0, maxAgeMs: 0 };
const who = { user: 'paul', machine: 'pc1' };
let store = new BackupStore(root, who, () => limits);

// round trip + dedupe
const a = store.add('uploaded', 'index.php', Buffer.from('<?php echo 1;'));
const b = store.add('server-replaced', 'index.php', Buffer.from('<?php echo 1;'));
assert.equal(a.hash, b.hash);
assert.ok(a.stored > 0 && b.stored === 0, 'second identical copy is not stored again');
assert.equal(store.read(b).toString(), '<?php echo 1;');
assert.equal(fs.readdirSync(path.join(root, 'objects', a.hash.slice(0, 2))).length, 1);
ok('save, read back, identical content stored once');

// log survives reload, readable JSON lines
store = new BackupStore(root, who, () => limits);
assert.equal(store.list().length, 2);
assert.equal(store.list()[0].user, 'paul');
const lines = fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8').trim().split('\n');
assert.equal(lines.length, 2); JSON.parse(lines[1]);
ok('log.jsonl is readable and reloads');

// compression
const big = Buffer.from('x'.repeat(200000));
const e = store.add('uploaded', 'big.txt', big);
assert.ok(e.stored < 2000, `compressed to ${e.stored} bytes`);
assert.equal(store.read(e).length, 200000);
ok('content is compressed (200 KB of text -> ' + e.stored + ' bytes)');

// age limit
const old = store.list()[0];
old.time = Date.now() - 40 * DAY;            // pretend the first entry is 40 days old
limits = { maxBytes: 0, maxAgeMs: 30 * DAY };
let r = store.prune();
assert.equal(r.removedEntries, 1);
assert.equal(store.list().length, 2);
assert.ok(fs.existsSync(path.join(root, 'objects', a.hash.slice(0, 2), a.hash + '.gz')), 'object still used by the newer entry is kept');
ok('age limit: old entry dropped, content still referenced by a newer entry kept');

// size limit: random (incompressible) data
const rnd = (n) => require('crypto').randomBytes(n);
store = new BackupStore(root, who, () => limits);
for (let i = 0; i < 10; i++) store.add('uploaded', `f${i}.bin`, rnd(100 * 1024));
limits = { maxBytes: 350 * 1024, maxAgeMs: 0 };
r = store.prune();
assert.ok(store.diskUsage() <= 350 * 1024, 'usage ' + store.diskUsage());
assert.ok(r.freedBytes > 0);
const names = store.list().map((x) => x.rel);
assert.ok(names.includes('f9.bin') && !names.includes('f0.bin'), 'oldest removed first: ' + names.join(','));
store = new BackupStore(root, who, () => limits);
assert.deepEqual(store.list().map((x) => x.rel), names);
ok(`size limit: oldest dropped first, now ${(store.diskUsage() / 1024) | 0} KB <= 350 KB, survives reload`);

// a torn last line (crash mid-write) doesn't break loading
fs.appendFileSync(path.join(root, 'log.jsonl'), '{"id":"broken');
store = new BackupStore(root, who, () => limits);
assert.equal(store.list().length, names.length);
ok('half-written log line is ignored');

assert.equal(projectFolderName('My Site: prod/www'), 'My Site_ prod_www');
ok('project folder names are made safe');

// changelog helpers
const { lineStats, parseChangelog, renderChangelog, timeAgo } = require('../out/core/changelog');
assert.deepEqual(lineStats(Buffer.from('a\nb\nc'), Buffer.from('a\nB\nc\nd')), { added: 2, removed: 1 });
assert.deepEqual(lineStats(null, Buffer.from('x\ny')), { added: 2, removed: 0 });
assert.deepEqual(lineStats(Buffer.from('a\r\nb'), Buffer.from('a\nb')), { added: 0, removed: 0 });
assert.deepEqual(lineStats(Buffer.from([0, 1, 2]), Buffer.from([0, 3])), { added: 0, removed: 0 });
const log = [
  { time: Date.now() - 3600e3, who: 'Paul', machine: 'pc1', action: 'uploaded', rel: 'index.php', size: 10, hash: 'a', prevHash: 'z', added: 3, removed: 1 },
  { time: Date.now(), who: 'Ahmed', machine: 'pc2', action: 'overwrote', rel: 'about.php', size: 5, hash: 'b', prevHash: 'y', added: 1, removed: 0 },
].map((e) => JSON.stringify(e)).join('\n') + '\n{"broken';
const parsed = parseChangelog(log);
assert.equal(parsed.length, 2);
const md = renderChangelog(parsed, 'Test');
assert.ok(md.includes('**Ahmed** **overwrote** `about.php` (+1 −0)') && md.includes('**Paul** changed `index.php` (+3 −1)'), md);
assert.ok(md.indexOf('Ahmed') < md.indexOf('Paul'), 'newest first');
assert.equal(timeAgo(Date.now() - 5 * 60e3), '5m ago');
ok('changelog: line counts, parsing, readable day-by-day changelog');

{
  const { groupByDay, dayLabel } = require('../out/core/changelog');
  const now = new Date(2026, 11, 13, 10, 0).getTime();          // 13 Dec 2026, 10:00 local
  const at = (d, h) => new Date(2026, 11, d, h, 0).getTime();
  const items = [
    { time: at(12, 23), rel: 'b' }, { time: at(13, 9), rel: 'a' }, { time: at(13, 0), rel: 'c' },
    { time: at(8, 12), rel: 'd' }, { time: new Date(2025, 5, 1, 12).getTime(), rel: 'e' },
  ];
  const g = groupByDay(items, now);
  assert.deepEqual(g.map((x) => x.label.startsWith('Today') || x.label.startsWith('Yesterday') ? x.label : 'date'), ['Today', 'Yesterday', 'date', 'date']);
  assert.deepEqual(g[0].items.map((x) => x.rel), ['a', 'c'], 'newest first inside a day, midnight counts as that day');
  assert.ok(/2025/.test(g[3].label) && !/2026/.test(g[2].label), 'year only when it is not this year');
  assert.equal(dayLabel(at(13, 23), now), 'Today');
  ok('backups grouped by day: Today, Yesterday, then dates');
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\nAll ${passed} backup checks passed.`);
