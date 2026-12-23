import { base64url, canonicalBytes, fromBase64url } from '../encoding.js';
import { verifyCanonicalSignature } from '../primitives/ecdsa.js';
import { sha256Hex } from '../primitives/sha256.js';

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
