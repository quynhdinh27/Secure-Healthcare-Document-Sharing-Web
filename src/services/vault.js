// Quản lý khóa phía client, nối module crypto với API khóa.
// Private key là non-extractable, lưu IndexedDB theo (userId, keyId). Backup tạo MỘT LẦN lúc enrollment.
import { api } from '../api/endpoints';
import { nKey } from '../api/normalize';
import {
  answerKeyChallenge, beginKeyEnrollment, finalizeLocalKey, loadLocalKey, removeLocalKey, restorePrivateKey, saveLocalKey,
} from '../crypto';
import { deriveArgon2id } from '../crypto/argon2';

export const loadKeys = async (opts) => (await api.listMyKeys(opts)).map(nKey);
export const activeKey = (keys, purpose) => keys.find((k) => k.purpose === purpose && k.status === 'ACTIVE');
export const hasActivePair = (keys) => !!activeKey(keys, 'ENC') && !!activeKey(keys, 'SIGN');

/** Trạng thái cho trang Security & keys: key đang dùng + lịch sử (đã thay/thu hồi) + có private key trên máy này không. */
export async function keyOverview(userId) {
  const keys = await loadKeys();
  const withLocal = await Promise.all(keys.map(async (k) => ({ ...k, onDevice: !!(await loadLocalKey(userId, k.id)) })));
  const current = (p) => withLocal.find((k) => k.purpose === p && k.status === 'ACTIVE') ?? withLocal.find((k) => k.purpose === p && k.status === 'PENDING_VERIFICATION');
  return {
    ENC: current('ENC'), SIGN: current('SIGN'),
    history: withLocal.filter((k) => !['ACTIVE', 'PENDING_VERIFICATION'].includes(k.status)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
  };
}

/** Người ký: khóa SIGN đang active + private key trên máy này. */
export async function loadSigner(userId, keys, opts) {
  const key = activeKey(keys ?? (await loadKeys(opts)), 'SIGN');
  if (!key) throw new Error('You don’t have an active signing key. Set up keys in Security & keys.');
  const privateKey = await loadLocalKey(userId, key.id);
  if (!privateKey) throw new Error('Your signing key isn’t on this device. Restore it from backup in Security & keys.');
  return { userId, keyId: key.id, privateKey };
}

/** Người nhận: dùng key ENC mà envelope được cấp cho (có thể là key cũ đã retired khi làm nguồn rotation). */
export async function recipientFor(userId, envelope) {
  const privateKey = await loadLocalKey(userId, envelope.recipientEncryptionKeyId);
  if (!privateKey) throw new Error('This version is encrypted for a key that isn’t on this device. Restore your key from backup in Security & keys.');
  return { membershipId: envelope.membershipId, recipientEncryptionKeyId: envelope.recipientEncryptionKeyId, privateKey };
}

export async function deviceKeyReadiness(userId) {
  try {
    const keys = await loadKeys();
    const enc = activeKey(keys, 'ENC');
    const sign = activeKey(keys, 'SIGN');
    if (!enc || !sign) {
      return { status: 'NOT_SET_UP', encRegistered: !!enc, signRegistered: !!sign, encOnDevice: false, signOnDevice: false };
    }
    const [encLocal, signLocal] = await Promise.all([
      loadLocalKey(userId, enc.id),
      loadLocalKey(userId, sign.id),
    ]);
    const encOnDevice = !!encLocal;
    const signOnDevice = !!signLocal;
    return {
      status: encOnDevice && signOnDevice ? 'READY' : 'MISSING_LOCAL',
      encRegistered: true,
      signRegistered: true,
      encOnDevice,
      signOnDevice,
    };
  } catch {
    return { status: 'UNAVAILABLE', encRegistered: false, signRegistered: false, encOnDevice: false, signOnDevice: false };
  }
}

export const KEYS_CHANGED_EVENT = 'medshare:keys-changed';
function notifyKeysChanged() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
  }
}

const setupLocks = new Map();

function withSetupLock(userId, fn) {
  const runInProcess = async () => {
    const prevLock = setupLocks.get(userId) ?? Promise.resolve();
    let releaseLock;
    const currentLock = new Promise((resolve) => { releaseLock = resolve; });
    const chained = prevLock.then(() => currentLock);
    setupLocks.set(userId, chained);
    await prevLock;
    try {
      return await fn();
    } finally {
      releaseLock();
      if (setupLocks.get(userId) === chained) setupLocks.delete(userId);
    }
  };
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request(`medshare:key-setup:${userId}`, () => runInProcess());
  }
  return runInProcess();
}

/** Sinh cặp khóa mới trên máy (hỗ trợ tiếp tục nếu 1 purpose đã kích hoạt trước đó), lưu backup Argon2id và kích hoạt. */
export async function setupKeys(userId, passphrase, onStep = () => {}, isActive = () => true) {
  return withSetupLock(userId, async () => {
    if (!isActive()) return;
    const purposes = ['SIGN', 'ENC'];
    const verifyAgainstActiveKeys = async (keys, showStep) => {
      const activeKeys = purposes.map((purpose) => activeKey(keys, purpose)).filter(Boolean);
      for (const active of activeKeys) {
        if (!isActive()) return null;
        if (!(await loadLocalKey(userId, active.id))) {
          throw new Error(
            `An active ${active.purpose === 'ENC' ? 'encryption' : 'signing'} key is already registered on the server, but its private key is missing on this device. Restore it from backup first.`,
          );
        }
      }
      if (activeKeys.length >= 1) {
        if (showStep) onStep('Checking the existing key backup…');
        for (const key of activeKeys) {
          if (!isActive()) return null;
          const backup = await api.getEncryptedKeyBackup(key.id, { isActive });
          if (!isActive()) return null;
          try {
            await decryptKeyBackup(userId, key, passphrase, backup);
          } catch (error) {
            if (error.name !== 'OperationError') throw error;
            throw new Error('Enter the recovery passphrase you chose for your first key to finish setup.');
          }
        }
      }
      return activeKeys;
    };

    let existing = await loadKeys({ isActive });
    if (!(await verifyAgainstActiveKeys(existing, true))) return;

    for (const purpose of purposes) {
      if (!isActive()) return;
      existing = await loadKeys({ isActive });
      if (!(await verifyAgainstActiveKeys(existing, false))) return;
      if (activeKey(existing, purpose)) continue;

      onStep(purpose === 'ENC' ? 'Creating encryption key…' : 'Creating signing key…');
      const enrollment = await beginKeyEnrollment({ userId, purpose });
      if (!isActive()) return;
      const { registration } = enrollment;
      // CONTRACT: body đăng ký + dạng challenge (userId, keyId, purpose, nonce, expiresAt, ciphertext cho ENC)
      const reg = await api.registerPublicKey(
        { purpose, publicKey: registration.publicKey, publicKeyFingerprint: registration.publicKeyFingerprint },
        { isActive },
      );
      const { privateKey, backup } = await finalizeLocalKey(enrollment, { keyId: reg.keyId, passphrase, deriveArgon2id });
      if (!isActive()) return;
      await saveLocalKey(userId, reg.keyId, privateKey);
      const response = await answerKeyChallenge(enrollment, { keyId: reg.keyId, challenge: reg.challenge });
      if (!isActive()) return;
      await api.saveEncryptedKeyBackup(reg.keyId, { backup }, { isActive });
      if (!isActive()) return;
      existing = await loadKeys({ isActive });
      if (!(await verifyAgainstActiveKeys(existing, false))) return;
      if (activeKey(existing, purpose)) continue;
      await api.activatePublicKey(reg.keyId, { response }, { isActive });
    }
    notifyKeysChanged();
  });
}

function decryptKeyBackup(userId, key, passphrase, { backup, binding, publicKey }) {
  const expected = { userId, keyId: key.id, purpose: key.purpose, publicKeyFingerprint: key.fingerprint };
  return restorePrivateKey({ backup, binding: binding ?? expected, publicKey: publicKey ?? key.publicKey, passphrase, deriveArgon2id });
}

/** Khôi phục private key từ backup (thiết bị mới / mất key trên máy). */
export async function restoreKey(userId, key, passphrase, isActive = () => true) {
  const backup = await api.getEncryptedKeyBackup(key.id, { isActive });
  if (!isActive()) return;
  const privateKey = await decryptKeyBackup(userId, key, passphrase, backup);
  if (!isActive()) return;
  await saveLocalKey(userId, key.id, privateKey);
  notifyKeysChanged();
}

/** Xoá private key của các khóa đã bị thu hồi/thay thế khỏi máy này (sau khi rotation xong). */
export async function purgeRetiredKeys(userId) {
  const keys = await loadKeys();
  for (const k of keys.filter((x) => ['REVOKED', 'RETIRED'].includes(x.status))) await removeLocalKey(userId, k.id);
  notifyKeysChanged();
}
