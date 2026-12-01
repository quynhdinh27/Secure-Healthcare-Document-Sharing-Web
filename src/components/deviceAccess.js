import { loadLocalKey } from '../crypto';
import { activeKey, loadKeys } from '../services/vault';

export async function getDeviceAccess(userId) {
  try {
    const keys = await loadKeys();
    const active = ['ENC', 'SIGN'].map((purpose) => activeKey(keys, purpose));
    const local = await Promise.all(active.map((key) => key && loadLocalKey(userId, key.id)));
    if (active.some((key, i) => key && !local[i])) return 'MISSING_LOCAL';
    return active.every(Boolean) ? 'READY' : 'NOT_SET_UP';
  } catch {
    return 'UNAVAILABLE';
  }
}

export const SECURITY_ACTION = {
  MISSING_LOCAL: 'Restore access on this device',
  NOT_SET_UP: 'Set up this device',
  UNAVAILABLE: 'Check device status',
};

export function securityReturn(state, fallback = '/folders') {
  const target = state?.returnTo;
  if (target === '/folders') return target;
  if (typeof target !== 'string' || /[\\\\\s]/.test(target)) return fallback;
  const parts = target.split(/[?#]/, 1)[0].split('/');
  const folderRoute = parts.length >= 3 && parts[0] === '' && parts[1] === 'folders' &&
    parts.slice(2).every((part) => /^[\w-]+$/.test(part));
  if (!folderRoute) return fallback;
  if (parts.length === 3 || (parts.length === 4 && ['upload', 'members'].includes(parts[3]))) return target;
  if (parts[3] === 'documents' && (parts.length === 5 || (parts.length === 6 && parts[5] === 'versions'))) return target;
  return fallback;
}
