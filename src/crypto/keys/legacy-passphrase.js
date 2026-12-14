import { base64url, canonicalBytes } from '../encoding.js';

const HKDF_EXTRACT_SALT = new TextEncoder().encode('medcore/key-backup/extract/v1');

export async function deriveSilentBackupPassphrase(userId, password) {
  if (!userId || typeof password !== 'string' || password.length === 0) {
    throw new Error('User ID and password are required to derive key backup material.');
  }
  const encoder = new TextEncoder();
  const ikmBytes = encoder.encode(password);
  const infoBytes = canonicalBytes(['medcore/key-backup/passphrase/v1', String(userId)]);
  try {
    const baseKey = await crypto.subtle.importKey('raw', ikmBytes, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: HKDF_EXTRACT_SALT, info: infoBytes },
      baseKey,
      256,
    );
    const derived = new Uint8Array(bits);
    try {
      return base64url(derived);
    } finally {
      derived.fill(0);
    }
  } finally {
    ikmBytes.fill(0);
  }
}
