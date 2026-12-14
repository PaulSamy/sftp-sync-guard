// Minimal SSH server for tests: exec runs through bash, SFTP serves the local disk.
// Remote paths are Git-Bash style (/c/Users/...), mapped to C:/Users/... for SFTP.
const fs = require('fs');
const { spawn } = require('child_process');
const { Server, utils: { generateKeyPairSync, parseKey, sftp: { STATUS_CODE, OPEN_MODE } } } = require('ssh2');

const BASH = process.env.TEST_BASH || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' : 'bash');
const toLocal = (p) => p.replace(/^\/([a-zA-Z])\//, '$1:/');

/**
 * stallReads(path): true = never answer reads of that file (to test Stop on a hung transfer).
 * latencyMs: delay every SFTP reply and command start, like a server far away.
 */
function start({ port, user, password, allowExec = true, stallReads, latencyMs = 0 }) {
  // a freshly generated key occasionally fails to parse; make a new one until it does
  let hostKey;
  for (let i = 0; i < 10; i++) {
    hostKey = generateKeyPairSync('ed25519').private;
    if (!(parseKey(hostKey) instanceof Error)) break;
  }
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === user && ctx.password === password) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (accept, reject, info) => {
          if (!allowExec) return reject();
          const stream = accept();
          const run = () => {
            const p = spawn(BASH, ['-c', info.command]);
            stream.pipe(p.stdin).on('error', () => {});
            p.stdout.pipe(stream, { end: false });
            p.stderr.pipe(stream.stderr, { end: false });
            p.on('close', (code) => { stream.exit(code ?? 0); stream.end(); });
          };
          if (latencyMs) setTimeout(run, latencyMs); else run();
        });
        session.on('sftp', (accept) => sftpHandler(accept(), stallReads, latencyMs));
      });
    });
    client.on('error', () => {});
  });
  return new Promise((res) => server.listen(port, '127.0.0.1', () => res(server)));
}

function sftpHandler(s, stallReads, latencyMs) {
  if (latencyMs) {
    for (const m of ['status', 'data', 'handle', 'attrs', 'name']) {
      const orig = s[m].bind(s);
      s[m] = (...a) => { setTimeout(() => orig(...a), latencyMs); return true; };
    }
  }
  const handles = new Map();
  let next = 0;
  const newHandle = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(next); handles.set(next++, v); return b; };
  const get = (h) => handles.get(h.readUInt32BE(0));
  const attrsOf = (st) => ({ mode: st.mode, uid: 0, gid: 0, size: st.size, atime: st.atimeMs / 1000 | 0, mtime: st.mtimeMs / 1000 | 0 });
  const fail = (id, e) => s.status(id, e && e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);

  s.on('OPEN', (id, filename, flags) => {
    let f = 'r';
    if (flags & OPEN_MODE.WRITE) f = flags & OPEN_MODE.APPEND ? 'a' : (flags & OPEN_MODE.TRUNC || flags & OPEN_MODE.CREAT) ? 'w' : 'r+';
    fs.open(toLocal(filename), f, (e, fd) => (e ? fail(id, e) : s.handle(id, newHandle({ fd, stall: !!(stallReads && stallReads(filename)) }))));
  });
  s.on('READ', (id, h, offset, len) => {
    const { fd, stall } = get(h); if (stall) return; // hung transfer
    const buf = Buffer.alloc(len);
    fs.read(fd, buf, 0, len, offset, (e, n) => (e ? fail(id, e) : n === 0 ? s.status(id, STATUS_CODE.EOF) : s.data(id, buf.subarray(0, n))));
  });
  s.on('WRITE', (id, h, offset, data) => {
    fs.write(get(h).fd, data, 0, data.length, offset, (e) => (e ? fail(id, e) : s.status(id, STATUS_CODE.OK)));
  });
  s.on('FSTAT', (id, h) => fs.fstat(get(h).fd, (e, st) => (e ? fail(id, e) : s.attrs(id, attrsOf(st)))));
  s.on('CLOSE', (id, h) => {
    const v = get(h); handles.delete(h.readUInt32BE(0));
    if (v && v.fd !== undefined) fs.close(v.fd, () => s.status(id, STATUS_CODE.OK)); else s.status(id, STATUS_CODE.OK);
  });
  const stat = (id, p) => fs.stat(toLocal(p), (e, st) => (e ? fail(id, e) : s.attrs(id, attrsOf(st))));
  s.on('STAT', stat); s.on('LSTAT', stat);
  s.on('SETSTAT', (id) => s.status(id, STATUS_CODE.OK));
  s.on('FSETSTAT', (id) => s.status(id, STATUS_CODE.OK));
  s.on('MKDIR', (id, p) => fs.mkdir(toLocal(p), (e) => (e ? fail(id, e) : s.status(id, STATUS_CODE.OK))));
  s.on('REALPATH', (id, p) => s.name(id, [{ filename: p, longname: p, attrs: {} }]));
  s.on('OPENDIR', (id, p) => fs.readdir(toLocal(p), (e, names) => (e ? fail(id, e) : s.handle(id, newHandle({ dir: toLocal(p), names, done: false })))));
  s.on('READDIR', (id, h) => {
    const v = get(h);
    if (v.done) return s.status(id, STATUS_CODE.EOF);
    v.done = true;
    s.name(id, v.names.map((n) => { const st = fs.statSync(v.dir + '/' + n); return { filename: n, longname: n, attrs: attrsOf(st) }; }));
  });
}

module.exports = { start };
