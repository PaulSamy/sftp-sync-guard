// End-to-end test of the core logic (config, server hashing, upload/download, state model).
// Usage: node test/run.js   (after `npm run compile`)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { start } = require('./fake-server');
const { parseSftpJson, configForFile, relPath, isIgnored, remotePathFor } = require('../out/core/config');
const { RemoteClient, hashLocalTree, shQuote } = require('../out/core/remote');
const { classify, isBlocking, uploadIsSafe, sha256 } = require('../out/core/state');

const toBash = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());
let passed = 0;
const ok = (name) => { passed++; console.log('  ✓ ' + name); };

(async () => {
  // ---- pure state model
  assert.equal(classify('a', 'a', undefined), 'synced');
  assert.equal(classify('b', 'a', 'a'), 'localAhead');
  assert.equal(classify('a', 'b', 'a'), 'serverNewer');
  assert.equal(classify('c', 'b', 'a'), 'conflict');
  assert.equal(classify('c', 'b', undefined), 'unknown');
  assert.equal(classify('a', null, undefined), 'newLocal');
  assert.equal(classify('a', null, 'a'), 'deletedOnServer');
  assert.ok(isBlocking('serverNewer') && isBlocking('conflict') && isBlocking('unknown') && !isBlocking('localAhead'));
  assert.ok(uploadIsSafe('new', 'base', 'base'));
  assert.ok(!uploadIsSafe('new', 'friend', 'base'));
  assert.ok(!uploadIsSafe('new', 'other', undefined));
  assert.ok(uploadIsSafe('new', null, undefined));
  assert.equal(sha256(Buffer.from('a\r\nb'), true), sha256(Buffer.from('a\nb'), true));
  ok('state model');

  const { isNewer } = require('../out/core/version');
  assert.ok(isNewer('0.2.0', '0.1.9') && isNewer('1.0.10', '1.0.9') && !isNewer('0.1.0', '0.1.0') && !isNewer('0.1.0', '0.2.0'));
  ok('version comparison for updates');

  // ---- sandbox: a "server" folder and two "laptops"
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sftpguard-'));
  const serverDir = path.join(tmp, 'server', 'www');
  const me = path.join(tmp, 'me'), friend = path.join(tmp, 'friend');
  for (const d of [serverDir + '/sub dir', me + '/.vscode', friend + '/.vscode']) fs.mkdirSync(d, { recursive: true });
  const files = { 'index.php': '<?php echo 1;', 'sub dir/it\'s $odd.txt': 'weird name', 'node_modules/x.js': 'skip me', 'cache/a.log': 'ignored' };
  for (const [rel, body] of Object.entries(files)) {
    for (const root of [serverDir, me, friend]) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
  }

  const PORT = 22022;
  const sftpJson = `{
    // comments are allowed, like the SFTP extension
    "name": "prod", "protocol": "sftp", "host": "127.0.0.1", "port": ${PORT},
    "username": "dev", "password": "devpass",
    "remotePath": "${toBash(serverDir)}",
    "uploadOnSave": true,
    "ignore": ["cache/**", ".vscode"],
  }`;
  const [cfg] = parseSftpJson(sftpJson, me);
  const [cfgF] = parseSftpJson(sftpJson, friend);
  assert.equal(cfg.port, PORT); assert.equal(cfg.uploadOnSave, true);
  assert.equal(configForFile([cfg], path.join(me, 'index.php')), cfg);
  assert.equal(configForFile([cfg], path.join(tmp, 'elsewhere.txt')), undefined);
  assert.ok(isIgnored(cfg, 'cache/a.log') && isIgnored(cfg, '.vscode/sftp.json') && !isIgnored(cfg, 'index.php'));
  ok('sftp.json parsing (jsonc, ignore, mapping)');

  // profiles + array form
  const multi = parseSftpJson(`[{"context":"a","host":"h","username":"u","remotePath":"/r","profiles":{"dev":{"remotePath":"/dev"}},"defaultProfile":"dev"},{"context":"b","host":"h2","username":"u"}]`, me);
  assert.equal(multi[0].remotePath, '/dev'); assert.equal(multi[1].host, 'h2'); assert.ok(multi[0].isArray);
  assert.deepEqual(multi[0].profiles, ['dev']); assert.equal(multi[0].profile, 'dev'); assert.deepEqual(multi[1].profiles, []);
  const over = parseSftpJson(`{"host":"h","username":"u","remotePath":"/r","profiles":{"dev":{"remotePath":"/dev"},"prod":{"remotePath":"/prod"}},"defaultProfile":"dev"}`, me, 'prod');
  assert.equal(over[0].remotePath, '/prod'); assert.equal(over[0].profile, 'prod');
  ok('profiles and multi-config arrays');

  // ---- Ignore vs Never Upload vs .gitignore
  const { isProtected, scopeGitignore } = require('../out/core/config');
  const gp = path.join(tmp, 'gitproj'); fs.mkdirSync(path.join(gp, 'app', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(gp, '.gitignore'), '# secrets\n.env\n/config.local.php\n*.log\n!keep.log\n');
  fs.writeFileSync(path.join(gp, 'app', '.gitignore'), 'cache/\nsecret.txt\n/only-here.txt\n');
  const [g] = parseSftpJson('{"host":"h","username":"u","remotePath":"/r"}', gp, undefined, { ignore: ['logs/'], neverUpload: ['config.php', 'private/'], gitignore: true });
  const prot = (rel) => isProtected(g, rel), ign = (rel) => isIgnored(g, rel);
  assert.ok(prot('.env') && prot('sub/.env') && prot('config.local.php') && !prot('sub/config.local.php'));
  assert.ok(prot('error.log') && !prot('keep.log'), 'negation works');
  assert.ok(prot('app/cache/x.php') && prot('app/deep/secret.txt') && prot('app/only-here.txt') && !prot('other/secret.txt') && !prot('app/x/only-here.txt'), 'nested .gitignore scoped to its folder');
  assert.ok(prot('config.php') && prot('private/key.pem') && !prot('index.php'), 'Never Upload list');
  assert.ok(ign('logs/a.txt') && prot('logs/a.txt') && prot('logs/deep/b.txt'), 'Ignore = not checked AND not uploaded');
  assert.ok(prot('logs/') && !prot('logs2/x'), 'folder itself matches, similar names do not');
  assert.ok(ign('.env') && ign('config.php'), 'protected files are not checked either');
  const [g2] = parseSftpJson('{"host":"h","username":"u","remotePath":"/r"}', gp, undefined, { gitignore: false });
  assert.ok(!isProtected(g2, '.env'), 'respectGitignore off');
  assert.deepEqual(scopeGitignore('a\n/b\nc/d\n!e\n#x\n', 'sub'), ['sub/**/a', 'sub/b', 'sub/c/d', '!sub/**/e']);
  ok('Ignore list, old Never Upload list and .gitignore: not checked, not uploaded (nested, negation, scoping)');

  const server = await start({ port: PORT, user: 'dev', password: 'devpass' });
  const logs = [];
  const mine = new RemoteClient(cfg, async () => ({}), (m) => logs.push(m));
  const theirs = new RemoteClient(cfgF, async () => ({}), (m) => logs.push(m));

  // ---- remote hashing matches local hashing
  const t = (c, rel) => ({ rel, remotePath: remotePathFor(c, rel), fsPath: path.join(c.contextAbs, rel) });
  const idx = t(cfg, 'index.php');
  const rh = await mine.hashFile(idx.remotePath, false);
  assert.equal(rh, sha256(fs.readFileSync(idx.fsPath)));
  assert.equal(await mine.hashFile(remotePathFor(cfg, 'nope.txt'), false), null);
  const odd = t(cfg, "sub dir/it's $odd.txt");
  assert.equal(await mine.hashFile(odd.remotePath, false), sha256(Buffer.from('weird name')));
  ok('server-side sha256 of one file (incl. quotes/$/spaces in name, missing file)');

  // ---- whole-tree scan
  const prune = ['.git', 'node_modules'];
  const remoteTree = await mine.hashTree(cfg.remotePath, prune, false);
  const localTree = await hashLocalTree(cfg.contextAbs, prune, (r) => isIgnored(cfg, r), false);
  const remoteFiltered = new Map([...remoteTree].filter(([r]) => !isIgnored(cfg, r)));
  assert.deepEqual([...remoteFiltered.keys()].sort(), [...localTree.keys()].sort());
  for (const [k, v] of localTree) assert.equal(remoteFiltered.get(k), v, k);
  assert.ok(!remoteTree.has('node_modules/x.js'));
  ok(`whole-tree scan: ${localTree.size} files, local and server hashes match`);

  // ---- the scenario: both in sync, friend uploads, I'm blocked
  const bases = new Map(); // what workspaceState holds on my machine
  bases.set('index.php', rh);
  const friendFile = path.join(friend, 'index.php');
  fs.writeFileSync(friendFile, '<?php echo 2; // friend');
  const friendHashBefore = await theirs.hashFile(idx.remotePath, false);
  assert.ok(uploadIsSafe(sha256(fs.readFileSync(friendFile)), friendHashBefore, rh));
  await theirs.writeFile(idx.remotePath, fs.readFileSync(friendFile));
  ok('friend: guarded upload allowed (server unchanged since their sync)');

  let local = sha256(fs.readFileSync(idx.fsPath));
  let remote = await mine.hashFile(idx.remotePath, false);
  assert.equal(classify(local, remote, bases.get('index.php')), 'serverNewer');
  assert.ok(isBlocking('serverNewer'));
  ok('me: opening index.php -> "server newer" -> editing blocked');

  // I edit anyway (bypass) and save: upload must NOT be considered safe
  fs.writeFileSync(idx.fsPath, '<?php echo 3; // me');
  local = sha256(fs.readFileSync(idx.fsPath));
  assert.equal(classify(local, remote, bases.get('index.php')), 'conflict');
  assert.ok(!uploadIsSafe(local, remote, bases.get('index.php')));
  ok('me: saving over friend\'s change -> conflict, upload needs explicit overwrite');

  // Sync from server instead
  const data = await mine.readFile(idx.remotePath);
  fs.writeFileSync(idx.fsPath, data);
  bases.set('index.php', sha256(data));
  assert.equal(classify(sha256(fs.readFileSync(idx.fsPath)), await mine.hashFile(idx.remotePath, false), bases.get('index.php')), 'synced');
  ok('me: "Sync from server" -> synced');

  // Now my edit is safe to upload
  fs.writeFileSync(idx.fsPath, data.toString() + '\n// my change');
  local = sha256(fs.readFileSync(idx.fsPath));
  remote = await mine.hashFile(idx.remotePath, false);
  assert.equal(classify(local, remote, bases.get('index.php')), 'localAhead');
  assert.ok(uploadIsSafe(local, remote, bases.get('index.php')));
  await mine.writeFile(idx.remotePath, fs.readFileSync(idx.fsPath));
  assert.equal(await mine.hashFile(idx.remotePath, false), local);
  ok('me: edit after sync -> "not uploaded" (not blocked) -> upload ok');

  // new file in a new remote folder
  const nf = t(cfg, 'new/deep/file.txt');
  fs.mkdirSync(path.dirname(nf.fsPath), { recursive: true }); fs.writeFileSync(nf.fsPath, 'hi');
  assert.equal(classify(sha256(Buffer.from('hi')), await mine.hashFile(nf.remotePath, false), undefined), 'newLocal');
  await mine.writeFile(nf.remotePath, Buffer.from('hi'));
  assert.equal(fs.readFileSync(path.join(serverDir, 'new/deep/file.txt'), 'utf8'), 'hi');
  ok('upload of new file creates remote folders');

  // ---- line endings option
  fs.writeFileSync(path.join(serverDir, 'crlf.txt'), 'a\nb\n');
  assert.equal(await mine.hashFile(remotePathFor(cfg, 'crlf.txt'), true), sha256(Buffer.from('a\r\nb\r\n'), true));
  const tLE = await mine.hashTree(cfg.remotePath, prune, true);
  assert.equal(tLE.get('crlf.txt'), sha256(Buffer.from('a\r\nb\r\n'), true));
  ok('ignoreLineEndings: CRLF local == LF server (single + tree)');

  // ---- shell quoting
  assert.equal(shQuote("a'b"), `'a'\\''b'`);
  ok('shell quoting');

  // ---- shared changelog file: both people append, both read it back
  const logPath = toBash(path.join(tmp, 'home', '.sftp-guard', 'changelog-test.jsonl'));
  await mine.appendFile(logPath, JSON.stringify({ time: 1, who: 'Paul', rel: 'a.php' }) + '\n');
  await theirs.appendFile(logPath, JSON.stringify({ time: 2, who: 'Ahmed', rel: 'b.php' }) + '\n');
  const tail = await mine.tailFile(logPath, 500);
  assert.deepEqual(tail.trim().split('\n').map((l) => JSON.parse(l).who), ['Paul', 'Ahmed']);
  assert.equal(await mine.tailFile(logPath + '.missing', 5), '');
  ok('shared changelog: both append to one server file, folder created, tail reads it');

  mine.close(); theirs.close(); server.close();

  // ---- SFTP-only account (no shell): falls back to download+hash
  const server2 = await start({ port: PORT + 1, user: 'dev', password: 'devpass', allowExec: false });
  const [cfg2] = parseSftpJson(sftpJson.replace(String(PORT), String(PORT + 1)), me);
  const c2 = new RemoteClient(cfg2, async () => ({}), (m) => logs.push(m));
  assert.equal(await c2.hashFile(idx.remotePath, false), local);
  const tree2 = await c2.hashTree(cfg2.remotePath, prune, false);
  assert.equal(tree2.get('index.php'), local);
  assert.ok(!tree2.has('node_modules/x.js'));
  ok('SFTP-only account: falls back to download+hash');
  c2.close(); server2.close();

  // ---- password prompt path + wrong password surfaces an error
  const [cfg3] = parseSftpJson(sftpJson.replace('"password": "devpass",', ''), me);
  assert.equal(cfg3.password, undefined);
  const c3 = new RemoteClient(cfg3, async () => ({ password: 'wrong' }), () => {});
  const server3 = await start({ port: PORT, user: 'dev', password: 'devpass' });
  await assert.rejects(c3.hashFile(idx.remotePath, false));
  const c4 = new RemoteClient(cfg3, async () => ({ password: 'devpass' }), () => {});
  assert.equal(await c4.hashFile(idx.remotePath, false), local);
  ok('prompted password used; wrong password rejected');
  c4.close(); server3.close();

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nAll ${passed} checks passed.`);
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
