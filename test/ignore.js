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
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
