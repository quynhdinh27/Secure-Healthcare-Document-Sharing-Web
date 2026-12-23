import { base64url, bytes, canonicalBytes } from '../encoding.js';
import { encryptAesGcm, generateDek } from '../primitives/aes-gcm.js';
import { signCanonicalPayload, signRecord } from '../primitives/ecdsa.js';
import { sha256Hex } from '../primitives/sha256.js';
import { MAX_CIPHERTEXT_BYTES } from '../../utils/constants.js';
import { packContainer } from './author-record.js';
import { documentAadFor, oaepLabelFor } from './document-bindings.js';
import { verifyRecipientSetAgainstSignedPolicy } from './verify-upload-recipients.js';

const RSA_OAEP = { name: 'RSA-OAEP', hash: 'SHA-256' };

async function signFileAuthorRecord(fileBytes, metadata, context, signer) {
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

// Browser side of the live API. New files, new versions and rotation share
// the same encryption and envelope format. Only the service sends the form.
export async function encryptFileForUpload({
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
    const authorRecord = await signFileAuthorRecord(rawBytes, cleanMeta, context, signer);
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
