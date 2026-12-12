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
export function parseSftpJson(text: string, workspaceRoot: string, profileOverride?: string): SftpConfig[] {
  const errors: jsonc.ParseError[] = [];
  const raw = jsonc.parse(text, errors, { allowTrailingComma: true });
  if (errors.length || raw == null) throw new Error('Could not parse .vscode/sftp.json');
  const list: any[] = Array.isArray(raw) ? raw : [raw];
  return list.map((entry, index) => resolveEntry(entry, index, Array.isArray(raw), workspaceRoot, profileOverride));
}

function resolveEntry(entry: any, index: number, isArray: boolean, root: string, profileOverride?: string): SftpConfig {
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
  if (cfg.ignoreFile) {
    const f = path.resolve(root, expandHome(cfg.ignoreFile)!);
    if (fs.existsSync(f)) ig.add(fs.readFileSync(f, 'utf8'));
  }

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
