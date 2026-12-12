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
