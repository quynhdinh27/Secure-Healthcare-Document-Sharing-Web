// Quản lý khóa phía client, nối module crypto với API khóa.
// Khóa riêng chỉ tồn tại trong bộ nhớ của tab. Tài khoản mới dùng bản sao v2 với cụm từ riêng.
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { nKey } from '../api/normalize';
import {
  answerKeyChallenge, beginKeyEnrollment, finalizeLocalKey, loadLocalKey, removeLocalKey, restorePrivateKey, saveLocalKey,
} from '../crypto';
import { deriveArgon2id } from '../crypto/argon2';
import { canonicalBytes } from '../crypto/encoding';
import { deriveSilentBackupPassphrase } from '../crypto/keys/legacy-passphrase';
import { sha256Hex } from '../crypto/primitives/sha256.js';
import { signCanonicalPayload } from '../crypto/primitives/ecdsa.js';
import { PASSPHRASE_BACKUP } from '../crypto/keys/backup';
import { reprotectPrivateKey } from '../crypto/keys/enrollment';
import { discardLegacyHandles, loadRecipientKey, ROTATION_SOURCE_KEY, saveRecoveredKeys } from '../crypto/keys/storage';

export { deriveSilentBackupPassphrase };

const WORKSTATION_UNAVAILABLE_MSG = 'Unlock your document keys in Account & workstations to continue.';
export const loadKeys = async (opts) => (await api.listMyKeys(opts)).map(nKey);
export const activeKey = (keys, purpose) => keys.find((k) => k.purpose === purpose && k.status === 'ACTIVE');
export const hasActivePair = (keys) => !!activeKey(keys, 'ENC') && !!activeKey(keys, 'SIGN');
const previousKey = (key) => ['REVOKED', 'RETIRED', 'COMPROMISED'].includes(key.status);

/** Trạng thái cho trang Security & keys: key đang dùng + lịch sử (đã thay/thu hồi) + có private key trên máy này không. */
export async function keyOverview(userId) {
  const keys = await loadKeys();
  await purgeRetiredKeys(userId, keys);
  const withLocal = await Promise.all(keys.map(async (k) => ({
    ...k, onDevice: Boolean(await loadRecipientKey(userId, k.id, { rotationSource: k.neededForRotation })),
  })));
  const current = (p) => withLocal.find((k) => k.purpose === p && k.status === 'ACTIVE') ?? withLocal.find((k) => k.purpose === p && k.status === 'PENDING_VERIFICATION');
  return {
    ENC: current('ENC'), SIGN: current('SIGN'),
    history: withLocal.filter((k) => !['ACTIVE', 'PENDING_VERIFICATION'].includes(k.status)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
  };
}

/** Người ký: khóa SIGN đang active + private key trên máy này. */
export async function loadSigner(userId, keys, opts) {
  const key = activeKey(keys ?? (await loadKeys(opts)), 'SIGN');
  if (!key) throw new Error(WORKSTATION_UNAVAILABLE_MSG);
  const privateKey = await loadLocalKey(userId, key.id);
  if (!privateKey) throw new Error(WORKSTATION_UNAVAILABLE_MSG);
  return { userId, keyId: key.id, privateKey };
}

/** Người nhận: dùng key ENC mà envelope được cấp cho (có thể là key cũ đã retired khi làm nguồn rotation). */
export async function recipientFor(userId, envelope, options) {
  const privateKey = await loadRecipientKey(userId, envelope.recipientEncryptionKeyId, options);
  if (!privateKey) throw new Error(WORKSTATION_UNAVAILABLE_MSG);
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
export function notifyKeysChanged() {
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

async function setupKeysLocked(userId, passphrase, onStep = () => {}, isActive = () => true, format) {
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
          if (backup.backup.format === PASSPHRASE_BACKUP && format !== PASSPHRASE_BACKUP) {
            throw new Error('Enter your recovery passphrase to finish setup.');
          }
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
    const { privateKey, backup } = await finalizeLocalKey(enrollment, { keyId: reg.keyId, passphrase, deriveArgon2id, format });
    if (!isActive()) return;
    const response = await answerKeyChallenge(enrollment, { keyId: reg.keyId, challenge: reg.challenge });
    if (!isActive()) return;
    await api.saveEncryptedKeyBackup(reg.keyId, { backup }, { isActive });
    if (!isActive()) return;
    existing = await loadKeys({ isActive });
    if (!(await verifyAgainstActiveKeys(existing, false))) return;
    if (activeKey(existing, purpose)) continue;
    await api.activatePublicKey(reg.keyId, { response }, { isActive });
    if (!isActive()) return;
    await saveLocalKey(userId, reg.keyId, privateKey);
  }
  notifyKeysChanged();
}

/** Sinh cặp khóa mới trên máy (hỗ trợ tiếp tục nếu 1 purpose đã kích hoạt trước đó), lưu backup Argon2id và kích hoạt. */
export async function setupKeys(userId, passphrase, onStep = () => {}, isActive = () => true, format = PASSPHRASE_BACKUP) {
  const epoch = getAuthEpoch();
  return withSetupLock(userId, () => setupKeysLocked(userId, passphrase, onStep,
    () => getAuthEpoch() === epoch && isActive(), format));
}

function backupInput(userId, key, passphrase, { backup, binding, publicKey }) {
  const expected = { userId: String(userId), keyId: key.id, purpose: key.purpose, publicKeyFingerprint: key.fingerprint };
  if (binding && (
    String(binding.userId) !== expected.userId
    || binding.keyId !== expected.keyId
    || binding.purpose !== expected.purpose
    || binding.publicKeyFingerprint !== expected.publicKeyFingerprint
  )) {
    throw new Error('Backup binding does not match requested key directory entry.');
  }
  if (publicKey && key.publicKey && publicKey !== key.publicKey) {
    throw new Error('Backup public key does not match requested key directory entry.');
  }
  return { backup, binding: expected, publicKey: key.publicKey ?? publicKey, passphrase, deriveArgon2id };
}

function decryptKeyBackup(userId, key, passphrase, record) {
  return restorePrivateKey(backupInput(userId, key, passphrase, record));
}

function validNewPhrase(phrase, password) {
  return typeof phrase === 'string' && phrase.trim().length >= 16 && phrase.length <= 256 && phrase !== password;
}

// Do not derive the secret for a new account from its sign-in password.
// Re-read the directory inside the same lock as enrollment and recovery.
export async function initializeDocumentAccess({ userId, currentPassword, passphrase, isActive = () => true }) {
  if (!userId || !currentPassword || !validNewPhrase(passphrase, currentPassword)) {
    throw new Error('Choose a different recovery passphrase of 16–256 characters.');
  }
  const epoch = getAuthEpoch();
  const active = () => isActive() && epoch === getAuthEpoch();
  const check = () => {
    if (!active()) throw new DOMException('Setup cancelled', 'AbortError');
  };
  const opts = { isActive: active, authEpoch: epoch };
  return withSetupLock(userId, async () => {
    check();
    await api.reauthenticate(currentPassword, opts);
    check();
    const directory = await loadKeys(opts);
    check();
    if (directory.some(k => k.status === 'ACTIVE')) {
      throw new Error('Keys already exist. Restore document access to continue setup.');
    }
    await setupKeysLocked(userId, passphrase, undefined, active, PASSPHRASE_BACKUP);
    check();
    return { status: 'READY' };
  });
}

// Compatibility only. A legacy backup can still unlock during sign-in.
// A fresh directory and v2 backups require an explicit passphrase in the UI.
export async function bootstrapSessionKeys({ userId, password, isActive: stillSignedIn = () => true }) {
  const epoch = getAuthEpoch();
  const isActive = () => getAuthEpoch() === epoch && stillSignedIn();
  if (!userId || !password) return { status: 'UNAVAILABLE', fastPath: false };
  return withSetupLock(userId, async () => {
    if (!isActive()) return { status: 'ABORTED', fastPath: false };
    let keys = await loadKeys({ isActive });
    if (!isActive()) return { status: 'ABORTED', fastPath: false };
    await purgeRetiredKeys(userId, keys).catch(() => {});

    const checkInventory = async (dir) => {
      const sign = activeKey(dir, 'SIGN');
      const enc = activeKey(dir, 'ENC');
      const [signLocal, encLocal] = await Promise.all([
        sign ? loadLocalKey(userId, sign.id) : null,
        enc ? loadLocalKey(userId, enc.id) : null,
      ]);
      const rotationSources = dir.filter((k) => previousKey(k) && k.purpose === 'ENC' && k.neededForRotation);
      const missingSources = [];
      for (const src of rotationSources) {
        const present = await loadRecipientKey(userId, src.id, { rotationSource: true });
        if (!present) missingSources.push(src);
      }
      return {
        sign,
        enc,
        signOnDevice: Boolean(signLocal),
        encOnDevice: Boolean(encLocal),
        missingSources,
      };
    };

    let inv = await checkInventory(keys);
    if (!isActive()) return { status: 'ABORTED', fastPath: false };

    if (!inv.sign && !inv.enc) return { status: 'NOT_SET_UP', fastPath: false };
    const pairReady = inv.sign && inv.enc && inv.signOnDevice && inv.encOnDevice;
    if (pairReady && inv.missingSources.length === 0) {
      return { status: 'READY', fastPath: true };
    }

    // A separate recovery passphrase has to be entered explicitly on this device.
    const registered = [inv.sign, inv.enc].filter(Boolean);
    if (registered.length && [...registered, ...inv.missingSources].every((k) => k.backupFormat === PASSPHRASE_BACKUP)) {
      return { status: pairReady ? 'READY' : 'MISSING_LOCAL', fastPath: false };
    }

    const passphrase = await deriveSilentBackupPassphrase(userId, password);
    if (!isActive()) return { status: 'ABORTED', fastPath: false };

    if (!USE_MOCK) {
      await api.reauthenticate(password, { isActive });
      if (!isActive()) return { status: 'ABORTED', fastPath: false };
    }

    let changed = false;
    const missingActive = [
      inv.sign && !inv.signOnDevice ? inv.sign : null,
      inv.enc && !inv.encOnDevice ? inv.enc : null,
    ].filter(Boolean);

    const recovered = [];
    for (const key of missingActive) {
      if (!isActive()) return { status: 'ABORTED', fastPath: false };
      try {
        const backup = await api.getEncryptedKeyBackup(key.id, { isActive });
        if (!isActive()) return { status: 'ABORTED', fastPath: false };
        if (backup.backup.format === PASSPHRASE_BACKUP) break;
        const privateKey = await decryptKeyBackup(userId, key, passphrase, backup);
        recovered.push({ keyId: key.id, privateKey });
      } catch {
        // The account page offers explicit recovery if automatic unlock failed.
        break;
      }
    }
    if (!isActive()) return { status: 'ABORTED', fastPath: false };
    if (recovered.length && recovered.length === missingActive.length) {
      await saveRecoveredKeys(userId, recovered, isActive);
      await discardLegacyHandles(userId, recovered.map(k => k.keyId));
      changed = true;
    }

    keys = await loadKeys({ isActive });
    if (!isActive()) return { status: 'ABORTED', fastPath: false };
    inv = await checkInventory(keys);

    const needsEnrollment = !inv.sign || !inv.enc;
    const existingActivePresentLocally = (!inv.sign || inv.signOnDevice) && (!inv.enc || inv.encOnDevice);
    if (needsEnrollment && existingActivePresentLocally) {
      try {
        await setupKeysLocked(userId, passphrase, () => {}, isActive);
        changed = false; // setupKeysLocked already dispatches notifyKeysChanged()
        keys = await loadKeys({ isActive });
        inv = await checkInventory(keys);
      } catch {
        // Non-fatal: e.g. partial setup under a previous password or transient conflict.
      }
    }

    for (const src of inv.missingSources) {
      if (!isActive()) return { status: 'ABORTED', fastPath: false };
      try {
        const backup = await api.getEncryptedKeyBackup(src.id, { isActive });
        if (!isActive()) return { status: 'ABORTED', fastPath: false };
        if (backup.backup.format === PASSPHRASE_BACKUP) continue;
        const privateKey = await decryptKeyBackup(userId, src, passphrase, backup);
        if (!isActive()) return { status: 'ABORTED', fastPath: false };
        await saveLocalKey(userId, src.id, privateKey, ROTATION_SOURCE_KEY);
        await discardLegacyHandles(userId, [src.id]);
        changed = true;
      } catch {
        // Non-fatal: affects only historical rotation recovery for that retired key.
      }
    }

    if (changed) notifyKeysChanged();
    const ready = Boolean(inv.sign && inv.enc && inv.signOnDevice && inv.encOnDevice);
    return {
      status: ready ? 'READY' : (inv.sign || inv.enc ? 'MISSING_LOCAL' : 'NOT_SET_UP'),
      fastPath: false,
    };
  });
}

/** Khôi phục private key từ backup (thiết bị mới / mất key trên máy). */
export async function restoreKey(userId, key, passphrase, stillSignedIn = () => true) {
  const epoch = getAuthEpoch();
  const isActive = () => getAuthEpoch() === epoch && stillSignedIn();
  const current = (await loadKeys({ isActive })).find((item) => item.id === key.id);
  if (!isActive()) return;
  const sourceOnly = current && previousKey(current) && current.purpose === 'ENC' && current.neededForRotation;
  if (current?.status !== 'ACTIVE' && !sourceOnly) throw new Error('This key is no longer required for device access or rotation.');
  const backup = await api.getEncryptedKeyBackup(key.id, { isActive });
  if (!isActive()) return;
  const privateKey = await decryptKeyBackup(userId, current, passphrase, backup);
  if (!isActive()) return;
  await saveLocalKey(userId, key.id, privateKey, sourceOnly ? ROTATION_SOURCE_KEY : undefined);
  await discardLegacyHandles(userId, [key.id]);
  notifyKeysChanged();
}

/** Xoá private key của các khóa đã bị thu hồi/thay thế khỏi máy này (sau khi rotation xong). */
export async function purgeRetiredKeys(userId, keys) {
  for (const key of (keys ?? await loadKeys()).filter(previousKey)) {
    if (!key.neededForRotation && key.hasActiveEnvelope !== undefined) {
      await removeLocalKey(userId, key.id, ROTATION_SOURCE_KEY);
    }
    if (key.hasActiveEnvelope === false) await removeLocalKey(userId, key.id);
  }
}

async function signBackupReplacement(userId, entries, signingKey) {
  const digests = await Promise.all(entries.map(async ({ keyId, previousSha256, backup }) => ({
    keyId, previousSha256, nextSha256: await sha256Hex(canonicalBytes(backup)),
  })));
  digests.sort((a, b) => a.keyId < b.keyId ? -1 : 1);
  return signCanonicalPayload({ purpose: 'medkey/reprotect-backups/v1', userId, entries: digests }, signingKey);
}

function recoveryTargets(keys, sourceId) {
  if (sourceId) {
    const source = keys.find((k) => k.id === sourceId && previousKey(k) && k.purpose === 'ENC' && k.neededForRotation);
    if (!source) throw new Error('This previous key is no longer required for rotation.');
    return [source];
  }
  const active = ['SIGN', 'ENC'].map((purpose) => activeKey(keys, purpose)).filter(Boolean);
  if (!active.length) throw new Error('No active keys to restore. Sign in again to finish setup.');
  return active;
}

/**
 * Current credentials reauthenticate the session. The original password or recovery
 * passphrase unlocks backups only inside this browser. Never replace an active key.
 */
export async function recoverDocumentAccess({
  userId, currentPassword, secret, method = 'password', newPassphrase, sourceId, isActive = () => true,
}) {
  if (!userId || !currentPassword || !secret || !['password', 'passphrase'].includes(method)) {
    throw new Error('Enter your current password and the credential used for the backup.');
  }
  const reprotected = newPassphrase !== undefined;
  if (reprotected && (sourceId || !validNewPhrase(newPassphrase, currentPassword) || newPassphrase === secret)) {
    throw new Error('Choose a different recovery passphrase of 16–256 characters.');
  }
  const epoch = getAuthEpoch();
  const active = () => isActive() && getAuthEpoch() === epoch;
  const check = () => {
    if (!active()) throw new DOMException('Recovery cancelled', 'AbortError');
  };
  const opts = { isActive: active, authEpoch: epoch };
  return withSetupLock(userId, async () => {
    check();
    await api.reauthenticate(currentPassword, opts);
    check();
    const targets = recoveryTargets(await loadKeys(opts), sourceId);
    if (reprotected && targets.length !== 2) throw new Error('Finish restoring access before setting a passphrase.');
    const passphrase = method === 'password' ? await deriveSilentBackupPassphrase(userId, secret) : secret;
    const recovered = [];
    const entries = [];
    let format;
    for (const key of targets) {
      check();
      const record = await api.getEncryptedKeyBackup(key.id, opts);
      check();
      format = record.backup.format;
      if (format === PASSPHRASE_BACKUP && method !== 'passphrase') {
        throw new Error('This backup requires your separate recovery passphrase.');
      }
      const input = backupInput(userId, key, passphrase, record);
      try {
        const result = reprotected
          ? await reprotectPrivateKey(input, newPassphrase)
          : { privateKey: await restorePrivateKey(input) };
        recovered.push({ keyId: key.id, privateKey: result.privateKey });
        if (reprotected) {
          const previousSha256 = await sha256Hex(canonicalBytes(record.backup));
          entries.push({ keyId: key.id, previousSha256, backup: result.backup });
        }
      } catch (error) {
        if (error.name !== 'OperationError') throw error;
        throw new Error('Could not unlock the backup. Check your original password or recovery passphrase.');
      }
    }

    check();
    if (reprotected) {
      // recoveryTargets returns SIGN first for an active pair.
      const signature = await signBackupReplacement(String(userId), entries, recovered[0].privateKey);
      check();
      await api.reprotectKeyBackups({ entries, signature }, opts);
    } else {
      // Recheck the session and directory after expensive local work.
      const current = recoveryTargets(await loadKeys(opts), sourceId);
      if (current.length !== targets.length || current.some((k, i) =>
        k.id !== targets[i].id || k.fingerprint !== targets[i].fingerprint)) {
        throw new Error('Your registered keys changed. Refresh the page and try again.');
      }
    }
    check();
    if (sourceId) {
      await saveLocalKey(userId, sourceId, recovered[0].privateKey, ROTATION_SOURCE_KEY);
      await discardLegacyHandles(userId, [sourceId]);
      notifyKeysChanged();
      return { status: 'SOURCE_RESTORED', reprotected: false };
    }
    await saveRecoveredKeys(userId, recovered, active);
    await discardLegacyHandles(userId, recovered.map(k => k.keyId));
    check();
    if (targets.length === 1) {
      // Interrupted enrollment or replacement after compromise. Only the missing purpose is new.
      await setupKeysLocked(userId, passphrase, () => {}, active, format);
      check();
    } else {
      notifyKeysChanged();
    }
    return { status: 'READY', reprotected };
  });
}
