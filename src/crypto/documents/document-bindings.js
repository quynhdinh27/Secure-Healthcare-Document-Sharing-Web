import { canonicalBytes } from '../encoding.js';

// The upload and download paths must use identical AES AAD and RSA-OAEP labels.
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
