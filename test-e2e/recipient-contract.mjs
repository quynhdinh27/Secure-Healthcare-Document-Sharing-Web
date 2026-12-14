import assert from 'node:assert/strict';
import { api } from '../src/api/endpoints.js';
import { uploadNewVersion } from '../src/services/documents.js';

// Intercept the actual signed multipart request after the client encrypts it.
// A rejected request must leave the original context/job usable.
export async function checkEnvelopeRejection({ ok, route, execute }) {
  const original = api[route];
  let tested = false;
  api[route] = async (...args) => {
    if (!tested) {
      tested = true;
      const form = args.find((a) => a instanceof FormData);
      const saved = form.get('envelopes');
      const [first, second] = JSON.parse(saved);
      assert.ok(first && second);
      for (const candidate of [
        [first, first], [first], null,
        [{ ...first, recipientEncryptionKeyId: second.recipientEncryptionKeyId }, second],
        [{ ...first, wrappedDek: second.wrappedDek }, second],
        [{ ...first, cryptoRevisionId: crypto.randomUUID() }, second],
      ]) {
        form.set('envelopes', JSON.stringify(candidate));
        await assert.rejects(original(...args), { code: 'RECIPIENTS_MISMATCH', status: 422 });
      }
      form.set('envelopes', saved);
    }
    return original(...args);
  };
  try {
    await execute();
    ok(tested, `${route} rejects duplicate, missing, malformed, wrong key, wrapped DEK and revision before accepting the original`);
  } finally {
    api[route] = original;
  }
}

export async function checkDocumentBinding({ folderId, otherFolder, document, otherDocumentId, userId, ok }) {
  const { documentId, currentVersionId: baseVersionId } = document;
  const request = { purpose: 'NEW_VERSION', documentId, baseVersionId };
  await assert.rejects(api.createUploadContext(otherFolder, request), { status: 404, code: 'DOCUMENT_NOT_FOUND' });
  await assert.rejects(api.createUploadContext(folderId, { purpose: 'NEW_DOCUMENT', documentId }),
    { status: 400, code: 'INVALID_UPLOAD_CONTEXT_INPUT' });
  await assert.rejects(api.createUploadContext(folderId, { ...request, baseVersionId: crypto.randomUUID() }),
    { status: 409, code: 'VERSION_CONFLICT' });
  const publish = api.createDocumentVersion;
  api.createDocumentVersion = async (id, form) => {
    await assert.rejects(publish(otherDocumentId, form), { status: 409, code: 'CONTEXT_NOT_FOUND' });
    await assert.rejects(api.uploadDocument(folderId, form), { status: 409, code: 'CONTEXT_NOT_FOUND' });
    throw new Error('binding checks complete');
  };
  try {
    await assert.rejects(uploadNewVersion({
      folderId, documentId, baseVersionId, userId,
      file: new File(['unchanged'], 'report.pdf', { type: 'application/pdf' }),
    }), /binding checks complete/);
  } finally {
    api.createDocumentVersion = publish;
  }
  ok((await api.getDocument(documentId)).currentVersionId === baseVersionId,
    'Version contexts enforce folder, document, purpose and base version without changing the document');
}
