// Live backend WebCrypto adapter matching backend/src/kmdm/policy-signatures.js,
// backend/src/kmdm/manifest.js, and backend/src/kmdm/rotations/rotation-router.js.
import { base64url, bytes, canonicalBytes, fromBase64url } from '../crypto/encoding.js';
import { decryptAesGcm, encryptAesGcm, generateDek } from '../crypto/primitives/aes-gcm.js';
import { signRecord } from '../crypto/primitives/ecdsa.js';
import { sha256 } from '../crypto/primitives/sha256.js';
import { packContainer, unpackContainer } from '../crypto/documents/author-record.js';
import { loadRecipientKey } from '../crypto/keys/storage.js';
import { MAX_CIPHERTEXT_BYTES } from '../utils/constants.js';

const RSA_OAEP = { name: 'RSA-OAEP', hash: 'SHA-256' };
const ECDSA_P256 = { name: 'ECDSA', namedCurve: 'P-256' };

export async function sha256Hex(data) {
  const digest = new Uint8Array(await sha256(data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function documentAadFor({ folderId, documentId, versionId, revisionId }) {
  return canonicalBytes({
    purpose: 'DOCUMENT_VERSION_UPLOAD',
    folderId,
    documentId,
    versionId,
    revisionId,
  });
}

export function oaepLabelFor({ folderId, documentId, versionId, revisionId }, recipientKeyId) {
  return canonicalBytes({
    purpose: 'DEK_ENVELOPE',
    folderId,
    documentId,
    versionId,
    revisionId,
    recipientKeyId,
  });
}

export async function signCanonicalPayload(payload, privateKey) {
  const { signature } = await signRecord(payload, privateKey);
  return signature;
}

export async function verifyCanonicalSignature(publicJwk, payload, signature) {
  if (publicJwk?.kty !== 'EC' || publicJwk.crv !== 'P-256' || publicJwk.d !== undefined || typeof signature !== 'string') {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey('jwk', publicJwk, ECDSA_P256, false, ['verify']);
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      fromBase64url(signature),
      canonicalBytes(payload),
    );
  } catch {
    return false;
  }
}

export async function signBackendInitialFolderPolicy({ folder, ownerId, signer }) {
  const payload = {
    purpose: 'INITIAL_FOLDER_POLICY',
    folder: {
      folderId: folder.folderId,
      name: folder.name,
      patientRef: folder.patientRef,
      treatmentReference: folder.treatmentReference,
    },
    ownerId: String(ownerId),
    policyVersion: 1,
    members: [{ userId: String(ownerId), role: 'OWNER' }],
  };
  const signature = await signCanonicalPayload(payload, signer.privateKey);
  return { payload, signature };
}

export async function signBackendPolicyContext({ context, signer, signingKeyId }) {
  const payload = { purpose: 'FOLDER_MEMBERSHIP_CHANGE', context, ...(signingKeyId ? { signingKeyId } : {}) };
  return signCanonicalPayload(payload, signer.privateKey);
}

async function createBackendAuthorRecord(fileBytes, metadata, context, signer) {
  const record = {
    purpose: 'author-record/v1',
    documentId: context.documentId,
    versionId: context.versionId,
    baseVersionId: context.baseVersionId ?? null,
    authorUserId: String(signer.userId),
    authorSigningKeyId: signer.keyId,
    policyVersion: Number(context.policyVersion),
    contentSha256: await sha256Hex(fileBytes),
    metadataSha256: await sha256Hex(canonicalBytes(metadata)),
  };
  return signRecord(record, signer.privateKey);
}

export async function canonicalRsaJwkFingerprint(jwk) {
  if (!jwk || jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string' || jwk.d !== undefined) {
    throw new Error('Recipient public key is not a valid RSA public JWK.');
  }
  const modulusBytes = fromBase64url(jwk.n);
  // Enforce exact 3072-bit RSA modulus (384 bytes with MSB set) and public exponent 65537 ('AQAB').
  if (modulusBytes.byteLength !== 384 || (modulusBytes[0] & 0x80) === 0) {
    throw new Error(`Recipient RSA key modulus (${modulusBytes.byteLength * 8} bits) does not match the required 3072-bit profile.`);
  }
  if (jwk.e !== 'AQAB') {
    throw new Error('Recipient RSA public exponent must be 65537 (AQAB).');
  }
  return sha256Hex(canonicalBytes({ e: jwk.e, kty: 'RSA', n: jwk.n }));
}

export async function canonicalRsaJwkSpki(jwk) {
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RSA-OAEP-256', ext: true },
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    true,
    ['encrypt'],
  );
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', key));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', spki));
  return {
    spkiBase64Url: base64url(spki),
    spkiSha256Base64Url: base64url(digest),
  };
}

// Match the recipient list to the owner-signed policy, excluding accounts the
// hospital account directory has disabled. Verify each recipient RSA key.
//
// Trust boundary (per docs/superpowers/specs/2026-11-23-document-management-design.md):
// - Folder_Policy binds { userId, role } under the Owner's ECDSA P-256 signature.
// - Recipient RSA keys are authenticated by Proof-of-Possession enrollment in the hospital
//   key directory. If a policy member explicitly pins encryptionKeyId / encryptionKeyFingerprint,
//   or if the caller supplies selfEncryptionKey from their device key store, those bindings are
//   strictly enforced here as well.
export async function verifyRecipientSetAgainstSignedPolicy({
  recipients, policyResponse, folderId, policyVersion, selfEncryptionKey = null,
}) {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new Error('Cannot encrypt document without verified folder recipients.');
  }
  if (!policyResponse) {
    throw new Error('Signed folder policy is required before wrapping document encryption keys.');
  }
  if (folderId && String(policyResponse.folderId) !== String(folderId)) {
    throw new Error('Signed folder policy belongs to a different folder.');
  }
  if (policyVersion != null && Number(policyResponse.policyVersion) !== Number(policyVersion)) {
    throw new Error('Signed folder policy version does not match the upload context.');
  }

  const sp = typeof policyResponse.signedPolicy === 'string'
    ? JSON.parse(policyResponse.signedPolicy)
    : (policyResponse.signedPolicy ?? policyResponse);

  let policyMembers = null;
  let signedObject = null;
  let signature = null;
  let signingKeyId;
  let expectedOwnerId = null;

  if (sp?.payload?.purpose === 'INITIAL_FOLDER_POLICY' && Array.isArray(sp.payload.members)) {
    if (folderId && String(sp.payload.folder?.folderId) !== String(folderId)) {
      throw new Error('Initial signed policy folder mismatch.');
    }
    if (Number(sp.payload.policyVersion) !== 1 || (policyVersion != null && Number(policyVersion) !== 1)) {
      throw new Error('Initial signed policy version mismatch.');
    }
    policyMembers = sp.payload.members;
    signedObject = sp.payload;
    signature = sp.signature;
    expectedOwnerId = String(sp.payload.ownerId);
  } else if (sp?.context && Array.isArray(sp.context?.proposedPolicy?.members)) {
    if (folderId && String(sp.context.folderId) !== String(folderId)) {
      throw new Error('Membership signed policy folder mismatch.');
    }
    if (policyVersion != null && Number(sp.context.proposedPolicy.policyVersion) !== Number(policyVersion)) {
      throw new Error('Membership signed policy version mismatch.');
    }
    policyMembers = sp.context.proposedPolicy.members;
    signingKeyId = sp.signingKeyId;
    signedObject = { purpose: 'FOLDER_MEMBERSHIP_CHANGE', context: sp.context, ...(signingKeyId ? { signingKeyId } : {}) };
    signature = sp.ownerSignature;
    expectedOwnerId = String(sp.context.ownerId);
  } else {
    throw new Error('Signed folder policy payload has an unrecognized format.');
  }

  // Cryptographically verify the Owner's ECDSA P-256 signature over the canonical policy payload.
  const ownerKeys = Array.isArray(policyResponse.ownerSigningKeys)
    ? policyResponse.ownerSigningKeys
    : (policyResponse.ownerSigningKey ? [policyResponse.ownerSigningKey] : []);
  const matchingOwnerKeys = ownerKeys.filter((k) => String(k?.userId) === expectedOwnerId && k?.publicKeyJwk
    && (!signingKeyId || k.keyId === signingKeyId));
  if (matchingOwnerKeys.length === 0) {
    throw new Error('Cannot verify folder policy signature: owner signing public key was not provided.');
  }
  let policySigValid = false;
  for (const key of matchingOwnerKeys) {
    if (await verifyCanonicalSignature(key.publicKeyJwk, signedObject, signature)) {
      policySigValid = true;
      break;
    }
  }
  if (!policySigValid) {
    throw new Error('Folder policy ECDSA digital signature verification failed.');
  }

  const policyMembersById = new Map(policyMembers.map((m) => [String(m.userId), m]));
  const disabledUserIds = policyResponse.disabledRecipientUserIds ?? [];
  if (!Array.isArray(disabledUserIds)) throw new Error('Invalid disabled recipient list.');
  const disabled = new Set(disabledUserIds.map(String));
  if (selfEncryptionKey && disabled.has(String(selfEncryptionKey.userId))) {
    throw new Error('Your account was marked disabled in the folder recipient list.');
  }
  const expectedUsers = [...policyMembersById.keys()].filter((uid) => !disabled.has(uid));
  const seenUsers = new Set();
  for (const r of recipients) {
    const uid = String(r.userId ?? '');
    if (!uid || !r.keyId) throw new Error('Recipient entry is missing userId or keyId.');
    if (seenUsers.has(uid)) throw new Error(`Duplicate recipient userId ${uid} in encryption context.`);
    seenUsers.add(uid);
    const computedFp = await canonicalRsaJwkFingerprint(r.publicKeyJwk);
    const declaredFp = r.publicKeyFingerprint ?? r.fingerprint;
    if (!declaredFp) {
      throw new Error(`Recipient ${uid} is missing required public key fingerprint.`);
    }
    if (String(declaredFp).toLowerCase() !== computedFp) {
      throw new Error(`Recipient ${uid} public key fingerprint does not match its JWK.`);
    }
    const member = policyMembersById.get(uid);
    if (member?.encryptionKeyId && String(member.encryptionKeyId) !== String(r.keyId)) {
      throw new Error(`Recipient ${uid} keyId does not match the signed folder policy.`);
    }
    if (member?.encryptionKeyFingerprint && String(member.encryptionKeyFingerprint).toLowerCase() !== computedFp) {
      throw new Error(`Recipient ${uid} key fingerprint does not match the signed folder policy.`);
    }
    if (selfEncryptionKey && String(selfEncryptionKey.userId) === uid) {
      if (selfEncryptionKey.keyId && String(selfEncryptionKey.keyId) !== String(r.keyId)) {
        throw new Error('Server recipient keyId for your own account does not match your active encryption key.');
      }
      const needsSpki = Boolean(selfEncryptionKey.publicKey)
        || (Boolean(selfEncryptionKey.fingerprint) && !/^[0-9a-f]{64}$/i.test(String(selfEncryptionKey.fingerprint)));
      const spkiInfo = needsSpki ? await canonicalRsaJwkSpki(r.publicKeyJwk) : null;
      if (selfEncryptionKey.publicKey && String(selfEncryptionKey.publicKey) !== spkiInfo.spkiBase64Url) {
        throw new Error('Server recipient public key for your own account does not match your active encryption key.');
      }
      if (selfEncryptionKey.fingerprint) {
        const expected = String(selfEncryptionKey.fingerprint);
        const matches = /^[0-9a-f]{64}$/i.test(expected)
          ? expected.toLowerCase() === computedFp
          : expected === spkiInfo.spkiSha256Base64Url;
        if (!matches) {
          throw new Error('Server recipient key fingerprint for your own account does not match your active encryption key.');
        }
      }
    }
  }

  if (expectedUsers.length !== seenUsers.size) {
    throw new Error('Server recipient set count does not match the signed folder policy.');
  }
  if (expectedUsers.some((uid) => !seenUsers.has(uid))) {
    throw new Error('Server recipients do not match the eligible members in the signed folder policy.');
  }
}

export async function prepareBackendUpload({
  file,
  plaintextBytes,
  metadata = {},
  documentName,
  category,
  mimeType,
  context,
  signer,
  policyResponse,
  selfEncryptionKey = null,
  maxCiphertextBytes = MAX_CIPHERTEXT_BYTES,
  sourceManifest = null,
}) {
  await verifyRecipientSetAgainstSignedPolicy({
    recipients: context?.recipients,
    policyResponse,
    folderId: context?.folderId,
    policyVersion: context?.policyVersion,
    selfEncryptionKey,
  });

  const rawBytes = plaintextBytes
    ? bytes(plaintextBytes).slice()
    : (file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : bytes(file).slice());

  let payloadBytes;
  let authorRecordSha256;
  if (sourceManifest) {
    // Re-encryption during rotation preserves the exact inner container / plaintext and authorRecordSha256.
    payloadBytes = rawBytes;
    authorRecordSha256 = sourceManifest.authorRecordSha256;
  } else {
    const cleanMeta = {
      fileName: metadata.fileName ?? documentName ?? 'document',
      mimeType: (metadata.mimeType ?? mimeType ?? 'application/octet-stream').toLowerCase(),
      size: Number(metadata.size ?? rawBytes.byteLength),
    };
    const authorRecord = await createBackendAuthorRecord(rawBytes, cleanMeta, context, signer);
    payloadBytes = packContainer(rawBytes, cleanMeta, authorRecord);
    authorRecordSha256 = await sha256Hex(canonicalBytes(authorRecord));
  }

  let rawDek;
  try {
    const dek = await generateDek();
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = new Uint8Array(await encryptAesGcm(dek, nonce, documentAadFor(context), payloadBytes));
    const limit = Number(context?.maxCiphertextBytes || maxCiphertextBytes || MAX_CIPHERTEXT_BYTES);
    if (ciphertext.byteLength > limit) {
      throw new Error(`Encrypted ciphertext (${ciphertext.byteLength} bytes) exceeds the server upload limit (${limit} bytes).`);
    }
    rawDek = new Uint8Array(await crypto.subtle.exportKey('raw', dek));

    const envelopes = [];
    const manifestRecipients = [];
    for (const recipient of context.recipients) {
      const pubKey = await crypto.subtle.importKey('jwk', recipient.publicKeyJwk, RSA_OAEP, false, ['encrypt']);
      const wrapped = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'RSA-OAEP', label: oaepLabelFor(context, recipient.keyId) },
        pubKey,
        rawDek,
      ));
      const wrappedB64 = base64url(wrapped);
      envelopes.push({ userId: String(recipient.userId), keyId: recipient.keyId, wrappedDek: wrappedB64 });
      manifestRecipients.push({
        userId: String(recipient.userId),
        keyId: recipient.keyId,
        wrappedDekSha256: await sha256Hex(wrapped),
      });
    }

    const manifest = {
      purpose: sourceManifest ? 'DOCUMENT_ROTATION_RESULT' : 'DOCUMENT_VERSION_UPLOAD',
      contextId: context.contextId,
      folderId: context.folderId,
      documentId: context.documentId,
      versionId: context.versionId,
      revisionId: context.revisionId,
      versionNumber: Number(context.versionNumber),
      baseVersionId: context.baseVersionId ?? null,
      policyVersion: Number(context.policyVersion),
      actorUserId: String(signer.userId),
      signerKeyId: context.signerKeyId ?? signer.keyId,
      aead: { alg: 'AES-256-GCM', nonce: base64url(nonce) },
      ciphertextSha256: await sha256Hex(ciphertext),
      ciphertextSize: ciphertext.byteLength,
      authorRecordSha256,
      recipients: manifestRecipients,
    };

    if (sourceManifest) {
      manifest.generation = Number(context.generation);
      manifest.sourceRevisionId = sourceManifest.revisionId;
      manifest.sourceManifestSha256 = await sha256Hex(canonicalBytes(sourceManifest));
    }

    const signature = await signCanonicalPayload(manifest, signer.privateKey);
    const metaPayload = sourceManifest
      ? { manifest, signature, envelopes }
      : {
        contextId: context.contextId,
        ...(documentName !== undefined ? { documentName } : {}),
        ...(category !== undefined ? { category } : {}),
        mimeType: (mimeType || file?.type || 'application/octet-stream').toLowerCase(),
        manifest,
        signature,
        envelopes,
      };

    const form = new FormData();
    form.append('metadata', JSON.stringify(metaPayload));
    form.append('ciphertext', new Blob([ciphertext]), 'ciphertext.bin');
    return { form, ciphertext, manifest, signature, envelopes };
  } finally {
    rawDek?.fill(0);
    if (!sourceManifest) payloadBytes?.fill(0);
    rawBytes.fill(0);
  }
}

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

export async function openBackendDocument({ evidence, ciphertext, userId, expected = null, rotationSource = false }) {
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

export async function signBackendRotationCommit({
  rotationId, generation, folderId, policyVersion, actorUserId, signerKeyId, results, privateKey,
}) {
  const record = {
    purpose: 'DOCUMENT_ROTATION_COMMIT',
    rotationId,
    generation: Number(generation),
    folderId,
    policyVersion: Number(policyVersion),
    actorUserId: String(actorUserId),
    signerKeyId,
    results,
  };
  return signCanonicalPayload(record, privateKey);
}
