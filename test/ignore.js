// File-type ignore patterns (*.sql, *.md): not checked and not uploaded, in any folder.
const assert = require('assert');
const os = require('os'), path = require('path'), fs = require('fs');
const c = require('../out/core/config.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sftpguard-ignore-'));
try {
  const [cfg] = c.parseSftpJson(JSON.stringify({ host: 'h', username: 'u', remotePath: '/var/www' }), root, undefined, { ignore: ['*.sql', '*.md'] });
  for (const r of ['database/schema.sql', 'README.md', 'docs/a/b/notes.MD']) {
    assert.ok(c.isIgnored(cfg, r), `${r} should be ignored`);
    assert.ok(c.isProtected(cfg, r), `${r} should never be uploaded`);
  }
  for (const r of ['index.php', 'app.sql.php', 'sql/index.php']) {
    assert.ok(!c.isIgnored(cfg, r), `${r} should be checked`);
    assert.ok(!c.isProtected(cfg, r), `${r} should upload`);
  }
  console.log('All file-type ignore checks passed.');

  // Server names Windows can't store
  const w = c.windowsNameProblem;
  assert.strictEqual(w('coldroom/tracks/old/2a09:bac1:2780:cc0::46b:61.txt'), '":"');
  assert.strictEqual(w('a/what?.txt'), '"?"');
  assert.strictEqual(w('a/back\\slash.txt'), '"\\"');
  assert.strictEqual(w('a/tab\there'), 'a control character');
  assert.strictEqual(w('dir./file.txt'), 'a name ending in a dot or space');
  assert.strictEqual(w('a/file.txt '), 'a name ending in a dot or space');
  assert.strictEqual(w('logs/con.txt'), 'the reserved name CON');
  assert.strictEqual(w('NUL'), 'the reserved name NUL');
  assert.strictEqual(w('lpt1.log'), 'the reserved name LPT1');
  for (const ok of ['index.php', 'assets/.htaccess', 'console.log', 'a/b/c-d_e (1).txt', 'nullable.php', 'com10.txt', 'ملف.txt']) {
    assert.strictEqual(w(ok), undefined, `${ok} should be allowed`);
  }
  console.log('All Windows file-name checks passed.');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// Never uploaded, by any command
{
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sftpguard-never-'));
  try {
    const [cfg] = c.parseSftpJson(JSON.stringify({ host: 'h', username: 'u', remotePath: '/var/www', ignore: ['secrets/', '!.vscode'] }), root2);
    for (const r of ['.vscode/sftp.json', '.vscode/settings.json', 'sub/.vscode/sftp.json', '.git/config', 'secrets/key.pem', '../outside.php', '']) {
      assert.ok(c.neverUpload(cfg, r), `${r} must never be uploaded`);
    }
    for (const r of ['index.php', 'vscode/readme.md', 'my.vscode.txt']) assert.ok(!c.neverUpload(cfg, r), `${r} may be uploaded`);
    console.log('All never-upload checks passed.');
  } finally {
    fs.rmSync(root2, { recursive: true, force: true });
  }
}
