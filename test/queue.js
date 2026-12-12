// Per-file transfer queue: same file never overlaps, different files run in parallel.
const assert = require('assert');
const { KeyedQueue } = require('../out/core/queue.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const q = new KeyedQueue();
  const log = [];
  let active = 0, maxActive = 0;
  const task = (name, ms, fail) => async () => {
    active++; maxActive = Math.max(maxActive, active); log.push('start ' + name);
    await sleep(ms);
    active--; log.push('end ' + name);
    if (fail) throw new Error(name + ' failed');
    return name;
  };

  // Same key: strictly one after another, in order, even if one fails.
  const a = q.run('a.php', task('download', 40));
  const b = q.run('a.php', task('save-upload', 5, true));
  const c = q.run('a.php', task('download again', 5));
  assert.ok(q.busy('a.php'));
  assert.strictEqual(await a, 'download');
  await assert.rejects(b, /save-upload failed/);
  assert.strictEqual(await c, 'download again');
  assert.deepStrictEqual(log, ['start download', 'end download', 'start save-upload', 'end save-upload', 'start download again', 'end download again']);
  assert.strictEqual(maxActive, 1, 'same file must never have two transfers at once');
  await sleep(0);
  assert.ok(!q.busy('a.php'), 'queue empties after the last task');

  // Different keys: run at the same time.
  maxActive = 0;
  const t0 = Date.now();
  await Promise.all([q.run('x', task('x', 50)), q.run('y', task('y', 50)), q.run('z', task('z', 50))]);
  assert.strictEqual(maxActive, 3, 'different files run in parallel');
  assert.ok(Date.now() - t0 < 140);

  console.log('All transfer-queue checks passed.');
})().catch((e) => { console.error(e); process.exit(1); });
