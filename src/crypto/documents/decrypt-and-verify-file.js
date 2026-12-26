import { bytes, canonicalBytes, fromBase64url } from '../encoding.js';
import { decryptAesGcm } from '../primitives/aes-gcm.js';
import { verifyCanonicalSignature } from '../primitives/ecdsa.js';
import { sha256Hex } from '../primitives/sha256.js';
import { loadRecipientKey } from '../keys/storage.js';
import { unpackContainer } from './author-record.js';
import { documentAadFor, oaepLabelFor } from './document-bindings.js';

function tryDetectMedshareContainer(decrypted) {
  if (decrypted.byteLength < 8) return false;
  const headerLen = new DataView(decrypted.buffer, decrypted.byteOffset, decrypted.byteLength).getUint32(0);
  if (headerLen < 20 || headerLen > 1048576 || headerLen > decrypted.byteLength - 4) return false;
  try {
    const preview = new TextDecoder('utf-8', { fatal: true }).decode(decrypted.subarray(4, 4 + headerLen));
    const parsed = JSON.parse(preview);
    return parsed?.format === 'medshare-document/v1';
  } catch {
    return false;
  }
}

export async function decryptAndVerifyFile({ evidence, ciphertext, userId, expected = null, rotationSource = false }) {
  const { manifest, signature, signer, envelope, author } = evidence;
  if (!manifest || !signature || !signer?.publicKeyJwk || !envelope?.keyId || !envelope?.wrappedDek) {
    throw new Error('Incomplete cryptographic evidence from server.');
  }
  if (manifest.folderId !== evidence.folderId || manifest.documentId !== evidence.documentId
      || manifest.versionId !== evidence.versionId || manifest.revisionId !== evidence.revisionId) {
    throw new Error('Manifest resource binding mismatch.');
  }
  if (expected) {
    if ((expected.folderId && String(manifest.folderId) !== String(expected.folderId))
        || (expected.documentId && String(manifest.documentId) !== String(expected.documentId))
        || (expected.versionId && String(manifest.versionId) !== String(expected.versionId))) {
      throw new Error('Manifest does not match the requested folder, document, or version.');
    }
  }
  const sigValid = await verifyCanonicalSignature(signer.publicKeyJwk, manifest, signature);
  if (!sigValid) throw new Error('Manifest digital signature verification failed.');

  const wrappedDekBytes = fromBase64url(envelope.wrappedDek);
  const recipientEntry = Array.isArray(manifest.recipients)
    ? manifest.recipients.find((r) => String(r.userId) === String(userId) && r.keyId === envelope.keyId)
    : null;
  if (!recipientEntry || recipientEntry.wrappedDekSha256 !== await sha256Hex(wrappedDekBytes)) {
    throw new Error('Device key envelope digest does not match the signed manifest.');
  }

  const data = bytes(ciphertext);
  if (data.byteLength !== manifest.ciphertextSize || await sha256Hex(data) !== manifest.ciphertextSha256) {
    throw new Error('Encrypted file integrity hash mismatch.');
  }

  const privateKey = await loadRecipientKey(String(userId), envelope.keyId, { rotationSource });
  if (!privateKey) {
    throw Object.assign(new Error('This document version cannot be opened on this browser yet. Please unlock document access to continue.'), {
      code: 'DEVICE_KEY_UNAVAILABLE',
    });
  }

  const rawDek = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'RSA-OAEP', label: oaepLabelFor(manifest, envelope.keyId) },
    privateKey,
    wrappedDekBytes,
  ));

  let decrypted;
  try {
    const dek = await crypto.subtle.importKey('raw', rawDek, 'AES-GCM', false, ['decrypt']);
    decrypted = new Uint8Array(await decryptAesGcm(
      dek,
      fromBase64url(manifest.aead.nonce),
      documentAadFor(manifest),
      data,
    ));
  } finally {
    rawDek.fill(0);
  }

  const checks = [
    { id: 'signature', label: 'Manifest ECDSA P-256 signature', ok: true },
    { id: 'hash', label: 'Ciphertext SHA-256 integrity', ok: true },
    { id: 'envelope', label: 'Manifest recipient digest & RSA-OAEP-3072 unwrap', ok: true },
  ];

  // CRIT-01 + HIGH #2: Strictly verify medshare-document/v1 container and AuthorRecord digital signature.
  if (tryDetectMedshareContainer(decrypted)) {
    const { file, metadata, authorRecord } = unpackContainer(decrypted);
    const authorHash = await sha256Hex(canonicalBytes(authorRecord));
    if (authorHash !== manifest.authorRecordSha256) {
      throw new Error('Author record hash mismatch.');
    }
    const ar = authorRecord.record;
    if (ar.purpose !== 'author-record/v1'
        || ar.documentId !== manifest.documentId
        || ar.versionId !== manifest.versionId
        || (ar.baseVersionId ?? null) !== (manifest.baseVersionId ?? null)
        || await sha256Hex(file) !== ar.contentSha256
        || await sha256Hex(canonicalBytes(metadata)) !== ar.metadataSha256) {
      throw new Error('Decrypted content or metadata integrity check failed.');
    }

    const isOriginalUpload = manifest.purpose === 'DOCUMENT_VERSION_UPLOAD';
    let authorVerified = false;

    if (isOriginalUpload) {
      if (String(ar.authorUserId) !== String(manifest.actorUserId)
          || ar.authorSigningKeyId !== manifest.signerKeyId) {
        throw new Error('AuthorRecord identity does not match the uploading signer.');
      }
      const arSigOk = await verifyCanonicalSignature(signer.publicKeyJwk, ar, authorRecord.signature);
      if (!arSigOk) throw new Error('Encrypted AuthorRecord digital signature verification failed.');
      authorVerified = true;
    } else if (author?.publicKeyJwk) {
      if (String(ar.authorUserId) !== String(author.userId) || ar.authorSigningKeyId !== author.keyId) {
        throw new Error('AuthorRecord identity does not match the recorded document author key.');
      }
      const arSigOk = await verifyCanonicalSignature(author.publicKeyJwk, ar, authorRecord.signature);
      if (!arSigOk) throw new Error('Rotated document AuthorRecord digital signature verification failed.');
      authorVerified = true;
    } else if (String(ar.authorUserId) === String(manifest.actorUserId) && ar.authorSigningKeyId === manifest.signerKeyId) {
      const arSigOk = await verifyCanonicalSignature(signer.publicKeyJwk, ar, authorRecord.signature);
      if (!arSigOk) throw new Error('Encrypted AuthorRecord digital signature verification failed.');
      authorVerified = true;
    }

    if (authorVerified) {
      checks.push({ id: 'author', label: 'Encrypted AuthorRecord, author ECDSA signature & content hash', ok: true });
      return {
        file: file.slice(),
        rawPayload: decrypted.slice(),
        metadata,
        authorUserId: ar.authorUserId,
        integrity: { ok: true, legacy: false, partial: false, checks },
      };
    }

    checks.push({ id: 'author', label: 'Original author public key unavailable (AuthorRecord signature not verified)', ok: false });
    return {
      file: file.slice(),
      rawPayload: decrypted.slice(),
      metadata,
      authorUserId: ar.authorUserId,
      integrity: { ok: false, legacy: false, partial: true, checks },
    };
  }

  checks.push({ id: 'author', label: 'Legacy dev payload (no encrypted AuthorRecord container)', ok: false });
  return {
    file: decrypted.slice(),
    rawPayload: decrypted.slice(),
    metadata: null,
    authorUserId: manifest.actorUserId,
    integrity: { ok: false, legacy: true, partial: false, checks },
  };
}
