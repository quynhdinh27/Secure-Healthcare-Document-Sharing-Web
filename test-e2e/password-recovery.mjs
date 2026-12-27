import assert from 'node:assert/strict';
import { api } from '../src/api/endpoints.js';
import { loadLocalKey, removeLocalKey, signInitialFolderPolicy } from '../src/crypto/index.js';
import { ROTATION_SOURCE_KEY } from '../src/crypto/keys/storage.js';
import { runRotation, commitRotationAsOwner } from '../src/services/rotation.js';
import { openVersion, uploadNewDocument } from '../src/services/documents.js';
import {
  bootstrapSessionKeys, deriveSilentBackupPassphrase, keyOverview, loadSigner, recoverDocumentAccess,
} from '../src/services/vault.js';

// Start with the active pair enrolled by the normal login flow.
export async function checkPasswordRecovery({ user: { userId, email }, originalPassword, login, ok }) {
  const { SIGN, ENC } = await keyOverview(userId);
  const pair = [SIGN, ENC];
  const localKeys = () => Promise.all(pair.map(({ id }) => loadLocalKey(userId, id)));
  const backups = () => Promise.all(pair.map(async ({ id }) =>
    structuredClone((await api.getEncryptedKeyBackup(id)).backup)));
  const original = await backups();
  const folderId = crypto.randomUUID();
  const policy = { policyVersion: '1', members: [{ userId, role: 'OWNER', encryptionKeyId: ENC.id }] };
  const signedInitialPolicy = await signInitialFolderPolicy({ folderId, policy, signer: await loadSigner(userId) });
  await api.createFolder({ folderId, name: 'Recovery test', signedInitialPolicy });
  const contents = 'Document created before both resets';
  const { versionId } = await uploadNewDocument({
    folderId, userId, title: 'Original', category: 'Other',
    file: new File([contents], 'before.pdf', { type: 'application/pdf' }),
  });

  async function resetOnFreshDevice(newPassword) {
    await login('admin@hospital.org');
    await api.adminResetUserPassword(userId, { newPassword });
    await Promise.all(pair.map(({ id }) => removeLocalKey(userId, id)));
    await login(email, newPassword);
    const boot = await bootstrapSessionKeys({ userId, password: newPassword });
    ok(boot.status === 'MISSING_LOCAL' && (await localKeys()).every((key) => !key),
      'Reset allows sign-in but the new login password cannot silently unlock the existing pair');
  }

  async function verifyRecoveredPair() {
    const directory = await keyOverview(userId);
    const handles = await localKeys();
    ok(pair.every(({ id, purpose, fingerprint }, index) => {
      const key = directory[purpose];
      return key?.id === id && key.fingerprint === fingerprint && key.status === 'ACTIVE'
        && handles[index]?.type === 'private' && !handles[index].extractable;
    }), 'Recovery preserves both active key IDs and fingerprints with non-extractable local handles');
    const opened = await openVersion({ versionId, userId });
    ok(opened.integrity.ok && await opened.blob.text() === contents,
      'The recovered keys open the original document version with verified integrity');
  }

  const currentPassword = 'First-Reset!2026-Linh';
  const newPassphrase = 'Cụm từ khôi phục riêng cho Linh';
  await resetOnFreshDevice(currentPassword);
  const input = { userId, currentPassword, secret: originalPassword, newPassphrase };
  for (const invalid of ['x'.repeat(15), 'x'.repeat(257), originalPassword, currentPassword]) {
    await assert.rejects(recoverDocumentAccess({ ...input, newPassphrase: invalid }),
      /different recovery passphrase/);
  }
  await assert.rejects(recoverDocumentAccess({ ...input, currentPassword: 'Wrong-login!2026' }),
    { code: 'INVALID_CREDENTIALS' });
  await assert.rejects(recoverDocumentAccess({ ...input, secret: 'Wrong-original!2026' }),
    /Could not unlock the backup/);
  ok((await localKeys()).every((key) => !key),
    'Recovery rejects incorrect credentials, reused passwords and out-of-range passphrases');

  // Invalidate the session or corrupt the second response after the first backup was read.
  const readBackup = api.getEncryptedKeyBackup;
  for (const mode of ['expired', 'tampered']) {
    let active = true;
    let reads = 0;
    api.getEncryptedKeyBackup = async (...args) => {
      const response = structuredClone(await readBackup(...args));
      if (++reads === 2) {
        if (mode === 'expired') active = false;
        else {
          const { ciphertext } = response.backup;
          response.backup.ciphertext = (ciphertext.startsWith('A') ? 'B' : 'A') + ciphertext.slice(1);
        }
      }
      return response;
    };
    try {
      await assert.rejects(recoverDocumentAccess({ ...input, isActive: () => active }),
        mode === 'expired' ? { name: 'AbortError' } : /Could not unlock the backup/);
    } finally {
      api.getEncryptedKeyBackup = readBackup;
    }
    assert.deepEqual(await backups(), original);
    ok(reads === 2 && (await localKeys()).every((key) => !key),
      `Recovery stops on ${mode} input without a partial local restore or backup replacement`);
  }

  const { reauthenticate, reprotectKeyBackups } = api;
  const derived = await deriveSilentBackupPassphrase(userId, originalPassword);
  const secrets = [originalPassword, derived, newPassphrase];
  let checks = 0;
  let writes = 0;
  api.reauthenticate = (...args) => {
    checks++;
    assert.ok(args[0] === currentPassword && secrets.every((value) => !JSON.stringify(args).includes(value)));
    return reauthenticate(...args);
  };
  api.reprotectKeyBackups = (...args) => {
    writes++;
    const payload = JSON.stringify(args);
    assert.ok([...secrets, currentPassword].every((value) => !payload.includes(value)));
    return reprotectKeyBackups(...args);
  };
  try {
    const result = await recoverDocumentAccess(input);
    ok(result.status === 'READY' && result.reprotected === true && checks === 1 && writes === 1,
      'The original password restores the pair and replaces both backups in one request without secrets');
  } finally {
    api.reauthenticate = reauthenticate;
    api.reprotectKeyBackups = reprotectKeyBackups;
  }
  const protectedPair = await backups();
  ok(protectedPair.every((b, i) => b.format === 'medshare-private-key-backup/v2'
    && b.ciphertext !== original[i].ciphertext), 'Both backups migrate to independent passphrase protection');
  await verifyRecoveredPair();

  const secondPassword = 'Second-Reset!2026-Linh';
  await resetOnFreshDevice(secondPassword);
  await assert.rejects(recoverDocumentAccess({ userId, currentPassword: secondPassword, secret: originalPassword }),
    /separate recovery passphrase/);
  const result = await recoverDocumentAccess({
    userId, currentPassword: secondPassword, method: 'passphrase', secret: newPassphrase,
  });
  assert.deepEqual(await backups(), protectedPair);
  ok(result.status === 'READY' && result.reprotected === false,
    'After a second reset the independent passphrase restores both keys without rewriting backups');
  await verifyRecoveredPair();

  // The user replaces their own password. Keys already open in this tab stay usable.
  const ownPassword = 'Own-Choice!2026-Linh';
  await assert.rejects(api.changePassword({ currentPassword: 'Wrong-login!2026', newPassword: ownPassword }),
    { code: 'INVALID_CREDENTIALS' });
  await assert.rejects(api.changePassword({ currentPassword: secondPassword, newPassword: secondPassword }),
    { code: 'VALIDATION_ERROR' });
  await api.changePassword({ currentPassword: secondPassword, newPassword: ownPassword });
  ok((await api.getCurrentUser()).user.userId === userId && (await localKeys()).every(Boolean),
    'Changing the password keeps this session and its unlocked keys');
  await assert.rejects(login(email, secondPassword), { code: 'INVALID_CREDENTIALS' });
  await login(email, ownPassword);
  assert.deepEqual(await backups(), protectedPair);
  ok(true, 'Only the new password signs in, and the key backups keep their recovery passphrase');

  // An actual compromise is a separate lifecycle event. Only its ENC key changes.
  await api.reportKeyCompromise(ENC.id, { reason: 'USER_REPORTED' });
  await Promise.all(pair.map(({ id }) => removeLocalKey(userId, id)));
  await login(email, ownPassword);
  const restore = { userId, currentPassword: ownPassword, method: 'passphrase', secret: newPassphrase };
  await assert.rejects(recoverDocumentAccess({ ...restore, secret: 'Wrong recovery phrase' }), /Could not unlock/);
  ok(!(await keyOverview(userId)).ENC, 'Wrong recovery credentials cannot trigger a new enrollment after compromise');
  await recoverDocumentAccess(restore);
  const replacement = await keyOverview(userId);
  ok(replacement.SIGN.id === SIGN.id && replacement.ENC.id !== ENC.id
    && replacement.ENC.backupFormat === protectedPair[1].format && replacement.ENC.onDevice,
    'After compromise only the missing ENC key is enrolled, still protected with v2');
  await recoverDocumentAccess({ ...restore, sourceId: ENC.id });
  ok(!(await loadLocalKey(userId, ENC.id)) && !!await loadLocalKey(userId, ENC.id, ROTATION_SOURCE_KEY),
    'Explicitly restored historical keys are only available to rotation');
  const { rotationId } = (await api.listRotations()).find((job) => job.folderId === folderId);
  await runRotation({ rotationId, userId });
  await commitRotationAsOwner({ rotationId, userId });
  const rotated = await openVersion({ versionId, userId });
  ok(rotated.integrity.ok && await rotated.blob.text() === contents
    && !(await loadLocalKey(userId, ENC.id, ROTATION_SOURCE_KEY)),
    'Rotation preserves the existing document and discards the previous source when no longer needed');
}
