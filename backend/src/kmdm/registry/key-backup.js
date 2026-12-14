const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const canonicalize = require('canonicalize');
const { decodeBase64url, verifySigningProof } = require('./key-challenges');

const legacyFormat = 'medshare-private-key-backup/v1';
const independentFormat = 'medshare-private-key-backup/v2';
const backupProfile = {
  algorithm: 'Argon2id', memoryKiB: 65536, iterations: 3,
  parallelism: 4, length: 32, version: 19,
};

function isBackupFormat(value) {
  return value === legacyFormat || value === independentFormat;
}

function validateEncryptedBackup(backup, binding) {
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) return false;
  const { ciphertext, ...header } = backup;
  if (!isBackupFormat(header.format)) return false;
  const expected = {
    format: header.format,
    ...binding,
    kdf: backupProfile,
    salt: header.salt,
    nonce: header.nonce,
  };
  return decodeBase64url(header.salt, 22)?.length === 16
    && decodeBase64url(header.nonce, 16)?.length === 12
    && decodeBase64url(ciphertext, 8192)?.length > 16
    && isDeepStrictEqual(header, expected);
}

function backupDigest(backup) {
  return createHash('sha256').update(canonicalize(backup)).digest('hex');
}

// The caller supplies the current, locked backups. Bind authorization to both
// before and after images so a stale tab cannot overwrite another recovery.
function verifyBackupReplacement(userId, current, input) {
  const { entries, signature } = input ?? {};
  if (!Array.isArray(entries) || entries.length !== 2
    || Object.keys(input).some((key) => !['entries', 'signature'].includes(key))
    || entries.some((entry) => typeof entry?.keyId !== 'string'
      || typeof entry.previousSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.previousSha256)
      || entry.backup?.format !== independentFormat
      || Object.keys(entry).some((key) => !['keyId', 'previousSha256', 'backup'].includes(key)))
    || entries[0].keyId === entries[1].keyId) {
    return { error: 'INVALID_KEY_BACKUP' };
  }
  const signing = current.find(({ binding }) => binding.purpose === 'SIGN');
  if (current.length !== 2 || !signing || !current.some(({ binding }) => binding.purpose === 'ENC')) {
    return { error: 'KEY_BACKUP_CONFLICT' };
  }
  const digests = [];
  for (const { keyId, previousSha256, backup } of entries) {
    const row = current.find(({ binding }) => binding.keyId === keyId);
    if (!row) return { error: 'KEY_BACKUP_CONFLICT' };
    if (!row.backup) return { error: 'KEY_BACKUP_REQUIRED' };
    if (!validateEncryptedBackup(row.backup, row.binding)
      || !validateEncryptedBackup(backup, row.binding)) return { error: 'INVALID_KEY_BACKUP' };
    if (backupDigest(row.backup) !== previousSha256) return { error: 'KEY_BACKUP_CONFLICT' };
    if (backup.ciphertext === row.backup.ciphertext) return { error: 'INVALID_KEY_BACKUP' };
    digests.push({ keyId, previousSha256, nextSha256: backupDigest(backup) });
  }
  digests.sort((a, b) => a.keyId < b.keyId ? -1 : 1);
  const message = canonicalize({ purpose: 'medkey/reprotect-backups/v1', userId, entries: digests });
  if (!verifySigningProof(signing.publicKey, message, signature)) return { error: 'INVALID_KEY_PROOF' };
  return { entries };
}

module.exports = { isBackupFormat, validateEncryptedBackup, verifyBackupReplacement };
