// The three-hash model. "base" = the server hash at the moment this machine last
// downloaded or uploaded the file (i.e. the last version both sides agreed on).
import * as crypto from 'crypto';

export type SyncState =
  | 'synced'        // local == server
  | 'localAhead'    // you changed it, server still has what you started from -> safe to upload
  | 'serverNewer'   // server changed since your last sync, you didn't -> sync before editing
  | 'conflict'      // both changed since last sync
  | 'unknown'       // differ and there's no record of the last sync -> can't tell who is newer
  | 'newLocal'      // not on server yet
  | 'deletedOnServer'
  | 'onlyOnServer'; // exists on server, not locally (scan only)

export const MISSING = null;

export function classify(local: string | null, remote: string | null, base: string | undefined): SyncState {
  if (local === null && remote === null) return 'synced';
  if (local === null) return 'onlyOnServer';
  if (remote === null) return base ? 'deletedOnServer' : 'newLocal';
  if (local === remote) return 'synced';
  if (!base) return 'unknown';
  const localChanged = local !== base;
  const remoteChanged = remote !== base;
  if (!remoteChanged) return 'localAhead';
  if (!localChanged) return 'serverNewer';
  return 'conflict';
}

/** States where editing should be blocked until the user syncs or bypasses. */
export function isBlocking(s: SyncState): boolean {
  return s === 'serverNewer' || s === 'conflict' || s === 'unknown';
}

/** Whether uploading `local` would silently overwrite someone else's server change. */
export function uploadIsSafe(local: string, remote: string | null, base: string | undefined): boolean {
  if (remote === null) return !base;          // new file is fine; file deleted on server -> ask
  if (remote === local) return true;          // nothing to overwrite
  return !!base && remote === base;           // server unchanged since our last sync
}

export function sha256(buf: Buffer, ignoreLineEndings = false): string {
  if (ignoreLineEndings) buf = stripCR(buf);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function stripCR(buf: Buffer): Buffer {
  if (!buf.includes(13)) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] !== 13) out[j++] = buf[i];
  return out.subarray(0, j);
}

export const STATE_LABEL: Record<SyncState, string> = {
  synced: 'In sync with server',
  localAhead: 'Your changes, not uploaded yet',
  serverNewer: 'Server has a newer version',
  conflict: 'Changed both locally and on server',
  unknown: 'Differs from server (no sync record)',
  newLocal: 'New file, not on server yet',
  deletedOnServer: 'Deleted on server',
  onlyOnServer: 'Only on server',
};
