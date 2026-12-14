import assert from 'node:assert/strict';
import { resetMock } from '../src/api/mock.js';
import { api } from '../src/api/endpoints.js';
import { clearClientAuthState } from '../src/api/client.js';
import { PASSPHRASE_BACKUP } from '../src/crypto/keys/backup.js';
import { loadLocalKey, saveLocalKey, ROTATION_SOURCE_KEY } from '../src/crypto/keys/storage.js';
import { bootstrapSessionKeys, initializeDocumentAccess, keyOverview, recoverDocumentAccess } from '../src/services/vault.js';

async function legacyStore(action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('medshare-crypto', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('privateKeys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('privateKeys', 'readwrite');
      const request = action(tx.objectStore('privateKeys'));
      tx.oncomplete = () => { db.close(); resolve(request?.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

export async function checkSessionKeys({ login, ok }) {
  // This suite runs only against the disposable fake-indexeddb in run.mjs.
  await resetMock();
  await api.login('riley@hospital.org', 'demo-password');
  const peer = (await api.searchStaff('sam@hospital.org'))[0];
  await api.logout();
  await api.login('sam@hospital.org', 'demo-password');
  const peerKeys = await keyOverview(peer.userId);
  ok(peer.hasKeys && !peerKeys.ENC.onDevice && !peerKeys.SIGN.onDevice
    && (await bootstrapSessionKeys({ userId: peer.userId, password: 'demo-password' })).status === 'READY',
    'A synthetic recipient has recoverable backups without inheriting private handles from another login');

  await login('admin@hospital.org');
  const email = 'anh.session@hospital.org';
  const password = 'My own login password';
  const passphrase = 'Cụm từ riêng dùng cho tài liệu';
  await api.createAdminUser({ email, staffId: 'ST-90902', name: 'Nguyễn Hoài Anh', accountType: 'STAFF', department: 'Cardiology' });
  const { userId } = await login(email, password);
  const setup = { userId, currentPassword: password, passphrase };
  const boot = () => bootstrapSessionKeys({ userId, password });
  const unlock = (secret = passphrase) => recoverDocumentAccess({ userId, currentPassword: password, secret, method: 'passphrase' });
  for (const invalid of [password, '   ', 'a'.repeat(15), 'a'.repeat(257)]) {
    await assert.rejects(initializeDocumentAccess({ ...setup, passphrase: invalid }), /different recovery passphrase/);
  }
  ok((await boot()).status === 'NOT_SET_UP' && !(await api.listMyKeys()).length,
    'First login requires a separate passphrase before creating either key');
  await initializeDocumentAccess(setup);
  const { SIGN, ENC } = await keyOverview(userId);
  const pair = [SIGN, ENC];
  const handles = () => Promise.all(pair.map(k => loadLocalKey(userId, k.id)));
  const [sign, enc] = await handles();
  await assert.rejects(initializeDocumentAccess(setup), /already exist/);
  ok(pair.every(k => k.onDevice && k.backupFormat === PASSPHRASE_BACKUP)
    && !sign.extractable && !enc.extractable && !(await indexedDB.databases()).some(db => db.name === 'medshare-crypto'),
  'New keys have encrypted v2 backups, non-extractable session handles and no private-key database');

  await saveLocalKey(userId, ENC.id, enc, ROTATION_SOURCE_KEY);
  await api.logout();
  ok((await handles()).every(k => !k) && !await loadLocalKey(userId, ENC.id, ROTATION_SOURCE_KEY),
    'Logout invalidates signing, encryption and rotation-source handles');
  // A browser upgrade must not silently trust old handles. Only remove copies
  // belonging to the user and key IDs recovered from verified backups.
  const other = ['other-user', ENC.id];
  await legacyStore(store => {
    store.put(sign, [userId, SIGN.id]);
    store.put(enc, [userId, ENC.id]);
    store.put(enc, [userId, ENC.id, ROTATION_SOURCE_KEY]);
    store.put(enc, other);
  });
  await login(email, password);
  await assert.rejects(unlock('invalid recovery phrase'), /Could not unlock/);
  ok((await boot()).status === 'MISSING_LOCAL' && (await handles()).every(k => !k)
      && (await legacyStore(s => s.count())) === 4,
    'Login password, stale browser handles and a wrong phrase cannot unlock or erase the old pair');
  const readBackup = api.getEncryptedKeyBackup;
  api.getEncryptedKeyBackup = async (...args) => {
    const result = await readBackup(...args);
    if (args[0] === ENC.id) clearClientAuthState();
    return result;
  };
  try {
    await assert.rejects(unlock(), { name: 'AbortError' });
    ok((await handles()).every(k => !k), 'An expired session cannot repopulate the vault during recovery');
  } finally {
    api.getEncryptedKeyBackup = readBackup;
  }
  await unlock();
  assert.deepEqual(await legacyStore(s => s.getAllKeys()), [other]);
  ok((await handles()).every(k => k && !k.extractable),
    'Verified unlock removes only matching legacy handles, including the old rotation scope');
  await login('admin@hospital.org');
  ok((await handles()).every(k => !k), 'Changing accounts leaves no signing or decryption handles behind');
}
