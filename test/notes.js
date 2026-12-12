// Release notes on the update page: a small Markdown subset, with all HTML escaped.
const assert = require('assert');
const Module = require('module');
const load = Module._load;
Module._load = function (r, ...a) { return r === 'vscode' ? {} : load.call(this, r, ...a); };
const { renderNotes } = require('../out/updatePanel.js');
Module._load = load;

const out = renderNotes('## Title\n- **Bold** item with `code`\n- <script>alert(1)</script>\n\nPlain <img src=x onerror=alert(1)> text');
assert.ok(out.includes('<h3>Title</h3>'));
assert.ok(out.includes('<li><b>Bold</b> item with <code>code</code></li>'));
assert.ok(!out.includes('<script>') && out.includes('&lt;script&gt;'), 'script tags must be escaped');
assert.ok(!out.includes('<img') && out.includes('&lt;img'), 'html must be escaped');
assert.strictEqual((out.match(/<ul>/g) || []).length, 1);
assert.ok(renderNotes('').includes('No release notes'));
console.log('All release-notes checks passed.');

// Size labels used on group rows and in the download confirmation.
{
  const Module2 = require('module');
  const load2 = Module2._load;
  Module2._load = function (r, ...a) { return r === 'vscode' ? { EventEmitter: class {}, TreeItem: class {}, ThemeIcon: class {}, ThemeColor: class {}, TreeItemCollapsibleState: {} } : load2.call(this, r, ...a); };
  const { formatSize } = require('../out/view.js');
  Module2._load = load2;
  assert.strictEqual(formatSize(27), '27 B');
  assert.strictEqual(formatSize(1536), '1.5 KB');
  assert.strictEqual(formatSize(300 * 1024 * 1024), '300 MB');
  assert.strictEqual(formatSize(5.5 * 1024 ** 3), '5.5 GB');
  console.log('All size-label checks passed.');
}
