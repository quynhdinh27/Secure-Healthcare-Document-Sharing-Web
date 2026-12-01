import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { openDocument, prepareUpload } from '../crypto';
import { normalizeCategoryValue } from '../utils/constants';
import { loadKeys, loadSigner, recipientFor } from './vault';
import { createTrust } from './trust';
import { openBackendDocument, prepareBackendUpload } from './backend-crypto';
import { saveBlob } from '../utils/format';

function makeAbortError() {
  return typeof DOMException !== 'undefined'
    ? new DOMException('The operation was aborted.', 'AbortError')
    : Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

function assertActive(signal, sessionEpoch) {
  if (signal?.aborted || (sessionEpoch != null && getAuthEpoch() !== sessionEpoch)) {
    throw makeAbortError();
  }
}

function buildMockForm(fields, enc) {
  const f = new FormData();
  Object.entries(fields).forEach(([k, v]) => v != null && f.append(k, v));
  f.append('contextId', enc.contextId);
  f.append('signedManifest', JSON.stringify(enc.signedManifest));
  f.append('envelopes', JSON.stringify(enc.envelopes));
  f.append('ciphertext', new Blob([enc.ciphertext]), 'ciphertext.bin');
  return f;
}

const encryptedMetadata = (file) => ({
  fileName: file.name,
  mimeType: file.type || 'application/octet-stream',
  size: file.size,
});

export async function uploadNewDocument({
  folderId, title, category, file, userId, onStep = () => {}, signal, authEpoch,
}) {
  const sessionEpoch = authEpoch ?? getAuthEpoch();
  const reqOpts = { signal, authEpoch: sessionEpoch };
  assertActive(signal, sessionEpoch);
  const keys = await loadKeys(reqOpts);
  assertActive(signal, sessionEpoch);
  const signer = await loadSigner(userId, keys, reqOpts);
  assertActive(signal, sessionEpoch);
  const selfEnc = keys.find((k) => k.purpose === 'ENC' && k.status === 'ACTIVE');
  const selfEncryptionKey = selfEnc
    ? { userId, keyId: selfEnc.id, fingerprint: selfEnc.fingerprint, publicKey: selfEnc.publicKey }
    : null;
  onStep('Requesting upload permission…');
  const context = await api.createUploadContext(folderId, { purpose: 'NEW_DOCUMENT' }, reqOpts);
  assertActive(signal, sessionEpoch);
  onStep('Encrypting on this device…');

  if (USE_MOCK) {
    const enc = await prepareUpload({ file, metadata: encryptedMetadata(file), context, signer });
    assertActive(signal, sessionEpoch);
    onStep('Uploading encrypted file…');
    return api.uploadDocument(folderId, buildMockForm({ title, category }, enc), reqOpts);
  }

  onStep('Verifying signed folder policy…');
  const policyResponse = await api.getFolderPolicy(folderId, context.policyVersion, reqOpts);
  assertActive(signal, sessionEpoch);
  onStep('Encrypting on this device…');
  const { form } = await prepareBackendUpload({
    file,
    metadata: encryptedMetadata(file),
    documentName: title,
    category: normalizeCategoryValue(category),
    mimeType: file.type || 'application/octet-stream',
    context,
    signer,
    policyResponse,
    selfEncryptionKey,
    ...(context.maxCiphertextBytes ? { maxCiphertextBytes: context.maxCiphertextBytes } : {}),
  });
  assertActive(signal, sessionEpoch);
  onStep('Uploading encrypted file…');
  return api.uploadDocument(folderId, form, reqOpts);
}

export async function uploadNewVersion({
  folderId, documentId, baseVersionId, file, userId, onStep = () => {}, signal, authEpoch,
}) {
  const sessionEpoch = authEpoch ?? getAuthEpoch();
  const reqOpts = { signal, authEpoch: sessionEpoch };
  assertActive(signal, sessionEpoch);
  const keys = await loadKeys(reqOpts);
  assertActive(signal, sessionEpoch);
  const signer = await loadSigner(userId, keys, reqOpts);
  assertActive(signal, sessionEpoch);
  const selfEnc = keys.find((k) => k.purpose === 'ENC' && k.status === 'ACTIVE');
  const selfEncryptionKey = selfEnc
    ? { userId, keyId: selfEnc.id, fingerprint: selfEnc.fingerprint, publicKey: selfEnc.publicKey }
    : null;
  onStep('Requesting upload permission…');
  const context = await api.createUploadContext(
    folderId,
    { purpose: 'NEW_VERSION', documentId, baseVersionId },
    reqOpts,
  );
  assertActive(signal, sessionEpoch);

  if (USE_MOCK) {
    onStep('Encrypting on this device…');
    const enc = await prepareUpload({ file, metadata: encryptedMetadata(file), context, signer });
    assertActive(signal, sessionEpoch);
    onStep('Uploading encrypted version…');
    return api.createDocumentVersion(documentId, buildMockForm({ baseVersionId }, enc), reqOpts);
  }

  onStep('Verifying signed folder policy…');
  const policyResponse = await api.getFolderPolicy(folderId, context.policyVersion, reqOpts);
  assertActive(signal, sessionEpoch);
  onStep('Encrypting on this device…');
  const { form } = await prepareBackendUpload({
    file,
    metadata: encryptedMetadata(file),
    mimeType: file.type || 'application/octet-stream',
    context,
    signer,
    policyResponse,
    selfEncryptionKey,
    ...(context.maxCiphertextBytes ? { maxCiphertextBytes: context.maxCiphertextBytes } : {}),
  });
  assertActive(signal, sessionEpoch);
  onStep('Uploading encrypted version…');
  return api.createDocumentVersion(documentId, form, reqOpts);
}

async function fetchBundle(versionId, retry = true, reqOpts = {}) {
  assertActive(reqOpts.signal, reqOpts.authEpoch);
  const m = await api.getVersionManifest(versionId, reqOpts);
  assertActive(reqOpts.signal, reqOpts.authEpoch);
  if (m.demo) return { demo: true, m };
  const revisionId = USE_MOCK ? m.activeRevision.cryptoRevisionId : m.revisionId;
  try {
    const blob = await api.downloadVersionCiphertext(versionId, revisionId, reqOpts);
    assertActive(reqOpts.signal, reqOpts.authEpoch);
    const ciphertext = new Uint8Array(await blob.arrayBuffer());
    return { m, ciphertext };
  } catch (e) {
    if (e?.name === 'AbortError' || reqOpts.signal?.aborted) throw e;
    if (retry && (e.code === 'REVISION_CONFLICT' || e.code === 'REVISION_CHANGED')) {
      return fetchBundle(versionId, false, reqOpts);
    }
    throw e;
  }
}

export async function openVersion({
  versionId, folderId, documentId, userId, fallbackMimeType, signal, authEpoch,
}) {
  const sessionEpoch = authEpoch ?? getAuthEpoch();
  const reqOpts = { signal, authEpoch: sessionEpoch };
  const { demo, m, ciphertext } = await fetchBundle(versionId, true, reqOpts);
  assertActive(signal, sessionEpoch);
  if (USE_MOCK && demo) return { demo: true };

  if (USE_MOCK) {
    if ((folderId && String(m.folderId) !== String(folderId))
        || (documentId && String(m.documentId) !== String(documentId))) {
      throw new Error('Document version does not belong to the requested treatment folder.');
    }
    const expected = { folderId: folderId ?? m.folderId, documentId: documentId ?? m.documentId, versionId, ...m.activeRevision };
    const recipient = await recipientFor(userId, m.envelope);
    const opened = await openDocument({
      bundle: {
        ciphertext,
        signedManifest: m.signedManifest,
        envelope: m.envelope,
        policyProof: m.policyProof,
        originalManifest: m.originalManifest,
        originalPolicyProof: m.originalPolicyProof,
      },
      expected,
      recipient,
      trust: createTrust(m.folderId),
    });
    assertActive(signal, sessionEpoch);
    return {
      blob: new Blob([opened.file], { type: opened.metadata?.mimeType || fallbackMimeType || 'application/octet-stream' }),
      metadata: opened.metadata,
      authorUserId: opened.authorUserId,
      integrity: {
        ok: true,
        legacy: false,
        partial: false,
        checks: [
          { id: 'signature', label: 'Manifest & Author ECDSA signature', ok: true },
          { id: 'hash', label: 'Ciphertext SHA-256 integrity', ok: true },
          { id: 'policy', label: 'Signed folder policy proof', ok: true },
          { id: 'envelope', label: 'RSA-OAEP-3072 device envelope unwrap', ok: true },
        ],
      },
    };
  }

  const opened = await openBackendDocument({
    evidence: m,
    ciphertext,
    userId,
    expected: { folderId, documentId, versionId },
  });
  assertActive(signal, sessionEpoch);
  const mime = opened.metadata?.mimeType || fallbackMimeType || 'application/octet-stream';
  return {
    blob: new Blob([opened.file], { type: mime }),
    metadata: opened.metadata ?? { mimeType: mime, size: opened.file.byteLength },
    authorUserId: opened.authorUserId,
    integrity: opened.integrity,
  };
}

export function getFileVerification({ integrity, metadata }) {
  return {
    ok: !!integrity?.ok,
    legacy: !!integrity?.legacy,
    partial: !!integrity?.partial,
    metadata,
    checks: integrity?.checks,
  };
}

export async function downloadVersion({
  versionId, folderId, documentId, fallbackName, fallbackMimeType, userId, signal, authEpoch, canSave = () => true,
}) {
  const sessionEpoch = authEpoch ?? getAuthEpoch();
  const out = await openVersion({
    versionId, folderId, documentId, userId, fallbackMimeType, signal, authEpoch: sessionEpoch,
  });
  const isActive = () => !signal?.aborted && getAuthEpoch() === sessionEpoch && canSave();
  if (!isActive()) return { aborted: true };
  if (out.demo) {
    saveBlob(new Blob(['Demo file from mock data.\n'], { type: 'text/plain' }), fallbackName || 'demo.txt');
    return { ok: true, demo: true, checks: [{ id: 'demo', label: 'Mock demo data', ok: true }] };
  }
  const result = getFileVerification(out);
  const save = () => {
    if (!isActive()) return false;
    saveBlob(out.blob, out.metadata?.fileName || fallbackName || 'document');
    return true;
  };
  if (result.partial || result.legacy) return { ...result, confirmSave: save };
  if (result.ok) save();
  return result;
}
