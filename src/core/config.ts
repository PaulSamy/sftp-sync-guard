// Reads .vscode/sftp.json the same way the SFTP extension (liximomo / Natizyskunk / cn-sftp) does.
// No vscode import here so it can be tested with plain node.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as jsonc from 'jsonc-parser';
import ignore, { Ignore } from 'ignore';

export interface SftpConfig {
  /** Stable id for this config (used to key stored base hashes). */
  key: string;
  name?: string;
  /** Absolute local folder that maps to remotePath. */
  contextAbs: string;
  protocol: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string | boolean;
  agent?: string;
  remotePath: string;
  uploadOnSave: boolean;
  connectTimeout: number;
  ignoreMatcher: Ignore;
  /** Folders the user chose to ignore (plain paths), pruned on the server during scans. */
  ignoredDirs: string[];
  /** Only sftp.json's own ignore rules (what the SFTP extension would never upload). */
  sftpIgnoreMatcher: Ignore;
  /** Ignore list + .gitignore: never checked or uploaded by SFTP Guard. */
  protectMatcher: Ignore;
  gitignoreCount: number;
  /** Raw index in the sftp.json array (or 0), for editing the file later. */
  index: number;
  isArray: boolean;
  /** Profile names in sftp.json (empty if none) and the one in use. */
  profiles: string[];
  profile?: string;
}

const DEFAULT_IGNORE = ['.vscode', '.git', '.DS_Store'];

export function expandHome(p: string | undefined): string | undefined {
  if (!p) return p;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(1));
  return p;
}

/** Parse sftp.json text into resolved configs for one workspace folder. */
export interface IgnoreOptions {
  /** Your "Ignore" list: not checked and not uploaded. */
  ignore?: string[];
  /** Older name for the same list (v0.4.0); merged into ignore. */
  neverUpload?: string[];
  /** Treat files matched by .gitignore files the same way. */
  gitignore?: boolean;
}

export function parseSftpJson(text: string, workspaceRoot: string, profileOverride?: string, opts: IgnoreOptions = {}): SftpConfig[] {
  const errors: jsonc.ParseError[] = [];
  const raw = jsonc.parse(text, errors, { allowTrailingComma: true });
  if (errors.length || raw == null) throw new Error('Could not parse .vscode/sftp.json');
  const list: any[] = Array.isArray(raw) ? raw : [raw];
  return list.map((entry, index) => resolveEntry(entry, index, Array.isArray(raw), workspaceRoot, profileOverride, opts));
}

function resolveEntry(entry: any, index: number, isArray: boolean, root: string, profileOverride: string | undefined, opts: IgnoreOptions): SftpConfig {
  let cfg: any = { ...entry };
  const profileName = profileOverride || entry.defaultProfile;
  const usedProfile = entry.profiles && profileName && entry.profiles[profileName] ? profileName as string : undefined;
  if (usedProfile) {
    cfg = { ...cfg, ...entry.profiles[usedProfile] };
  }
  delete cfg.profiles;

  const contextAbs = path.resolve(root, cfg.context || '.');
  const ig = ignore().add(DEFAULT_IGNORE);
  if (Array.isArray(cfg.ignore)) ig.add(cfg.ignore);
  const sftpIg = ignore().add(DEFAULT_IGNORE);
  if (Array.isArray(cfg.ignore)) sftpIg.add(cfg.ignore);
  const clean = (l?: string[]) => (l ?? []).map((p) => p.trim().replace(/\\/g, '/')).filter(Boolean);
  const userIgnore = clean(opts.ignore);
  if (userIgnore.length) ig.add(userIgnore);
  if (cfg.ignoreFile) {
    const f = path.resolve(root, expandHome(cfg.ignoreFile)!);
    if (fs.existsSync(f)) { const t = fs.readFileSync(f, 'utf8'); ig.add(t); sftpIg.add(t); }
  }
  // protected = never uploaded by SFTP Guard (and not checked)
  const protect = ignore();
  const never = [...userIgnore, ...clean(opts.neverUpload)];
  if (never.length) protect.add(never);
  const gitPatterns = opts.gitignore ? loadGitignores(contextAbs) : [];
  if (gitPatterns.length) protect.add(gitPatterns);
  ig.add(never).add(gitPatterns);

  const protocol = (cfg.protocol || 'sftp').toLowerCase();
  const port = Number(cfg.port || (protocol === 'ftp' ? 21 : 22));
  const remotePath = (cfg.remotePath || '/').replace(/\\/g, '/');
  return {
    key: `${cfg.username}@${cfg.host}:${port}${remotePath}`,
    name: cfg.name,
    contextAbs,
    protocol,
    host: cfg.host,
    port,
    username: cfg.username,
    password: cfg.password,
    privateKeyPath: expandHome(cfg.privateKeyPath),
    passphrase: cfg.passphrase,
    agent: cfg.agent,
    remotePath,
    uploadOnSave: !!cfg.uploadOnSave,
    connectTimeout: Number(cfg.connectTimeout || 10000),
    ignoreMatcher: ig,
    sftpIgnoreMatcher: sftpIg,
    protectMatcher: protect,
    gitignoreCount: gitPatterns.length,
    ignoredDirs: never.filter((p) => !/[*?[\]!]/.test(p)).map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean),
    index,
    isArray,
    profiles: entry.profiles ? Object.keys(entry.profiles) : [],
    profile: usedProfile,
  };
}

/** Pick the config whose context contains the file (most specific wins). */
export function configForFile(configs: SftpConfig[], fsPath: string): SftpConfig | undefined {
  let best: SftpConfig | undefined;
  for (const c of configs) {
    const rel = path.relative(c.contextAbs, fsPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      if (!best || c.contextAbs.length > best.contextAbs.length) best = c;
    }
  }
  return best;
}

/** Path relative to the config context, with forward slashes. */
export function relPath(cfg: SftpConfig, fsPath: string): string {
  return path.relative(cfg.contextAbs, fsPath).split(path.sep).join('/');
}

export function isIgnored(cfg: SftpConfig, rel: string): boolean {
  return rel === '' || cfg.ignoreMatcher.ignores(rel);
}

export function remotePathFor(cfg: SftpConfig, rel: string): string {
  return path.posix.join(cfg.remotePath, rel);
}

const BUILT_IN = ignore().add(DEFAULT_IGNORE);

/**
 * Files that are never uploaded, by any command, even "Upload Once": .vscode (sftp.json with
 * the server password), .git, and whatever sftp.json's own ignore lists. Paths outside the
 * project folder are refused too.
 */
export function neverUpload(cfg: SftpConfig, rel: string): boolean {
  if (!rel || rel.startsWith('../') || rel === '..' || path.isAbsolute(rel)) return true;
  return BUILT_IN.ignores(rel) || cfg.sftpIgnoreMatcher.ignores(rel);
}

const WIN_BAD_CHAR = /[<>:"|?*\\\x00-\x1f]/;
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

/**
 * Why a server path can't be saved on Windows (e.g. "2a09:bac1::61.txt" has ':'), or undefined
 * if it can. Linux allows these names; Windows refuses to create them.
 */
export function windowsNameProblem(rel: string): string | undefined {
  for (const part of rel.split('/')) {
    const bad = part.match(WIN_BAD_CHAR);
    if (bad) return bad[0] < ' ' ? 'a control character' : `"${bad[0]}"`;
    if (/[. ]$/.test(part)) return 'a name ending in a dot or space';
    if (WIN_RESERVED.test(part)) return `the reserved name ${part.split('.')[0].toUpperCase()}`;
  }
  return undefined;
}

/** True if SFTP Guard must not check or upload this path (Ignore list or .gitignore). */
export function isProtected(cfg: SftpConfig, rel: string): boolean {
  return rel !== '' && cfg.protectMatcher.ignores(rel);
}

const SKIP_WALK = new Set(['.git', 'node_modules', 'vendor']);

/**
 * Collect patterns from every .gitignore under root (nested ones are scoped to
 * their own folder, like git does), as patterns relative to root.
 */
export function loadGitignores(root: string, maxDirs = 5000): string[] {
  const out: string[] = [];
  const queue: string[] = [''];
  let seen = 0;
  while (queue.length && seen < maxDirs) {
    const rel = queue.shift()!;
    seen++;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    if (ents.some((e) => e.isFile() && e.name === '.gitignore')) {
      try { out.push(...scopeGitignore(fs.readFileSync(path.join(root, rel, '.gitignore'), 'utf8'), rel)); } catch { /* unreadable */ }
    }
    for (const e of ents) if (e.isDirectory() && !SKIP_WALK.has(e.name)) queue.push(rel ? `${rel}/${e.name}` : e.name);
  }
  return out;
}

/** Rewrite one .gitignore's lines so they apply relative to the project root. */
export function scopeGitignore(text: string, dir: string): string[] {
  const out: string[] = [];
  for (let line of text.split(/\r?\n/)) {
    line = line.replace(/\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    let neg = '';
    if (line.startsWith('!')) { neg = '!'; line = line.slice(1); }
    if (!dir) { out.push(neg + line); continue; }
    const body = line.replace(/\/$/, '');
    if (line.startsWith('/')) out.push(`${neg}${dir}${line}`);
    else if (body.includes('/')) out.push(`${neg}${dir}/${line}`);
    else out.push(`${neg}${dir}/**/${line}`);
  }
  return out;
}
