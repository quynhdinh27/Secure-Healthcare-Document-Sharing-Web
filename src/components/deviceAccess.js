import { PASSPHRASE_BACKUP } from '../crypto/keys/backup';
import { loadLocalKey } from '../crypto';
import { activeKey, loadKeys, purgeRetiredKeys } from '../services/vault';
import { episodePath, readHisHandoff } from './HospitalSuite';

const inflightBootstraps = new Map();

export function registerKeyBootstrap(userId, epoch, promise) {
  if (!userId || promise == null) return promise;
  const key = `${userId}:${epoch ?? 0}`;
  const tracked = Promise.resolve(promise)
    .catch(() => null)
    .finally(() => {
      if (inflightBootstraps.get(key) === tracked) {
        inflightBootstraps.delete(key);
      }
    });
  inflightBootstraps.set(key, tracked);
  return tracked;
}

export function awaitKeyBootstrap(userId, epoch) {
  if (!userId) return Promise.resolve(null);
  return inflightBootstraps.get(`${userId}:${epoch ?? 0}`) ?? Promise.resolve(null);
}

export async function inspectDeviceAccess(userId) {
  try {
    const keys = await loadKeys();
    await purgeRetiredKeys(userId, keys).catch(() => {});
    const active = ['ENC', 'SIGN'].map((purpose) => activeKey(keys, purpose));
    const local = await Promise.all(active.map((key) => key && loadLocalKey(userId, key.id)));
    const setup = !active.some(Boolean);
    return {
      status: setup ? 'NOT_SET_UP' : local.every(Boolean) ? 'READY' : 'MISSING_LOCAL',
      independent: active.some(k => k?.backupFormat === PASSPHRASE_BACKUP),
    };
  } catch {
    return { status: 'UNAVAILABLE' };
  }
}

export async function getDeviceAccess(userId) {
  return (await inspectDeviceAccess(userId)).status;
}

export const SECURITY_ACTION = {
  MISSING_LOCAL: 'Restore document access',
  NOT_SET_UP: 'Finish document access setup',
  UNAVAILABLE: 'Check workstation status',
};

export function securityReturn(state, fallback = '/folders') {
  const target = state?.returnTo;
  if (typeof target !== 'string' || /[\\\s]/.test(target)) return fallback;
  const [pathOnly, queryAndHash = ''] = target.split('?');
  if (pathOnly === '/folders') {
    const handoff = readHisHandoff(new URLSearchParams(queryAndHash.split('#', 1)[0]), state);
    return handoff ? episodePath(handoff) : '/folders';
  }
  const parts = pathOnly.split('#', 1)[0].split('/');
  const folderRoute = parts.length >= 3 && parts[0] === '' && parts[1] === 'folders' &&
    parts.slice(2).every((part) => /^[\w-]+$/.test(part));
  if (!folderRoute) return fallback;
  if (parts.length === 3 || (parts.length === 4 && ['upload', 'members'].includes(parts[3]))) return target;
  if (parts[3] === 'documents' && (parts.length === 5 || (parts.length === 6 && parts[5] === 'versions'))) return target;
  return fallback;
}
