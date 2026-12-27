const { createHash, randomUUID } = require('node:crypto');
const express = require('express');
const multer = require('multer');
const { createUploadBudget } = require('../upload-budget');
const { createTransferGate } = require('../transfer-gate');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CATEGORIES = new Set(['MEDICAL_REPORT', 'LABORATORY_RESULT', 'PRESCRIPTION', 'MEDICAL_IMAGE', 'OTHER']);
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/i;
const GCM_TAG_BYTES = 16;
const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const statusByCode = {
  FORBIDDEN: 403,
  DOCUMENT_NOT_FOUND: 404,
  VERSION_NOT_FOUND: 404,
  FOLDER_NOT_READY: 409,
  CONTEXT_NOT_FOUND: 409,
  CONTEXT_USED: 409,
  CONTEXT_EXPIRED: 409,
  CONTEXT_STALE: 409,
  VERSION_CONFLICT: 409,
  SIGNING_KEY_MISSING: 409,
  RECIPIENT_KEY_MISSING: 409,
  ENVELOPE_NOT_AVAILABLE: 409,
  REVISION_CHANGED: 409,
  INVALID_SIGNATURE: 422,
  MANIFEST_MISMATCH: 422,
  CIPHERTEXT_HASH_MISMATCH: 422,
  RECIPIENTS_MISMATCH: 422,
};

function isUuid(value) {
  return typeof value === 'string' && UUID.test(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && Array.from(name).length <= 255 ? name : null;
}

function sendResult(response, result, successStatus = 200) {
  if (result.code) {
    const status = statusByCode[result.code];
    if (!status) throw new Error(`Unmapped document result code: ${result.code}`);
    return response.status(status).json(result);
  }
  return response.status(successStatus).json(result);
}

function parseUploadMetadata(raw, purpose) {
  if (typeof raw !== 'string') return null;
  let metadata;
  try {
    metadata = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(metadata) || !isUuid(metadata.contextId) || !isPlainObject(metadata.manifest)
      || typeof metadata.signature !== 'string' || !Array.isArray(metadata.envelopes)
      || metadata.envelopes.length > 1000 || typeof metadata.mimeType !== 'string'
      || metadata.mimeType.length > 127 || !MIME_TYPE.test(metadata.mimeType)) {
    return null;
  }
  const upload = {
    contextId: metadata.contextId,
    manifest: metadata.manifest,
    signature: metadata.signature,
    envelopes: metadata.envelopes,
    mimeType: metadata.mimeType.toLowerCase(),
  };
  if (purpose === 'NEW_VERSION') return upload;
  const documentName = cleanName(metadata.documentName);
  if (!documentName || !CATEGORIES.has(metadata.category)) return null;
  return { ...upload, documentName, category: metadata.category };
}

function createDocumentRouter({
  authenticate,
  documentRepository,
  objectStorage,
  auditService = null,
  clinicalRepository = null,
  uploadBudget = null,
  transferGate = createTransferGate(),
  maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
  maxConcurrentUploadsPerUser = 2,
} = {}) {
  const router = express.Router();
  const budget = uploadBudget ?? createUploadBudget({ maxConcurrentPerUser: maxConcurrentUploadsPerUser });

  async function recordAudit(entry) {
    if (!auditService || typeof auditService.record !== 'function') return;
    await auditService.record(entry).catch((error) => {
      console.error(`Audit write failed (${entry.actionType}): ${error?.message ?? error}`);
    });
  }

  // Guards run per route, so requests for other /api/v1 modules pass through untouched.
  function requireService(request, response, next) {
    response.set('Cache-Control', 'no-store');
    if (!request.user?.id) return response.status(401).json({ code: 'UNAUTHENTICATED' });
    if (!documentRepository || !objectStorage) {
      return response.status(503).json({ code: 'DOCUMENT_SERVICE_UNAVAILABLE' });
    }
    next();
  }
  const guard = authenticate ? [authenticate, requireService] : [requireService];
  const checkFolderId = (request, response, next) => (
    isUuid(request.params.folderId) ? next() : response.status(403).json({ code: 'FORBIDDEN' }));
  const checkDocumentId = (request, response, next) => (
    isUuid(request.params.documentId) ? next() : response.status(400).json({ code: 'INVALID_DOCUMENT_ID' }));
  const checkVersionId = (request, response, next) => (
    isUuid(request.params.versionId) ? next() : response.status(400).json({ code: 'INVALID_VERSION_ID' }));
  const smallJson = express.json({ limit: '16kb' });

  function guardUploadBudget(purpose) {
    return async (request, response, next) => {
      const contentLength = Number(request.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > maxUploadBytes + 2 * 1024 * 1024) {
        return response.status(413).json({ code: 'PAYLOAD_TOO_LARGE' });
      }
      if (purpose === 'NEW_DOCUMENT' && typeof documentRepository.canUploadToFolder === 'function') {
        const allowed = await documentRepository.canUploadToFolder(request.user.id, request.params.folderId);
        if (!allowed) return response.status(403).json({ code: 'FORBIDDEN' });
      } else if (purpose === 'NEW_VERSION' && typeof documentRepository.canUploadVersionForDocument === 'function') {
        const check = await documentRepository.canUploadVersionForDocument(request.user.id, request.params.documentId);
        if (check?.code) return sendResult(response, check);
      }

      const slot = budget.acquire(request.user.id, request, response);
      if (!slot.ok) {
        if (slot.disconnected) return undefined;
        return response.status(429).json({ code: slot.code });
      }
      return next();
    };
  }

  const parseCiphertext = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxUploadBytes, files: 1, fields: 1, parts: 2, fieldSize: 1024 * 1024 },
  }).single('ciphertext');
  function parseMultipart(request, response, next) {
    parseCiphertext(request, response, (error) => {
      if (!error) return next();
      if (error.code === 'LIMIT_FILE_SIZE') return response.status(413).json({ code: 'PAYLOAD_TOO_LARGE' });
      return response.status(400).json({ code: 'INVALID_DOCUMENT_INPUT' });
    });
  }

  async function discardObject(objectKey) {
    try {
      await objectStorage.delete(objectKey);
      return true;
    } catch (error) {
      console.error(`Could not delete unpublished object ${objectKey}: ${error.code ?? error.message}`);
      return false;
    }
  }

  async function discardOrQueueUnpublishedObject(
    objectKey,
    { folderId = null, actorId = null, ipAddress = null, reservedObject = false } = {},
  ) {
    if (await discardObject(objectKey)) {
      if (reservedObject && typeof documentRepository.acknowledgeObjectDeleted === 'function') {
        await documentRepository.acknowledgeObjectDeleted(objectKey).catch((error) => {
          console.error(`Could not clear reserved object ${objectKey}: ${error?.code ?? error?.message ?? error}`);
        });
      }
      return true;
    }
    if (typeof documentRepository.enqueuePendingObjectDeletion === 'function') {
      try {
        await documentRepository.enqueuePendingObjectDeletion({
          objectKey,
          folderId,
          documentId: null,
        });
        return true;
      } catch (enqueueError) {
        console.error(`Could not enqueue unpublished object ${objectKey} for retry: ${enqueueError?.code ?? enqueueError?.message ?? enqueueError}`);
      }
    }
    await recordAudit({
      actorId: actorId == null ? null : String(actorId),
      actionType: 'UNPUBLISHED_OBJECT_CLEANUP_FAILED',
      targetType: 'DOCUMENT',
      targetId: objectKey,
      folderId,
      result: 'FAILURE',
      details: { objectKey },
      ipAddress,
    });
    return false;
  }

  function publish(purpose) {
    return async (request, response) => {
      const upload = parseUploadMetadata(request.body?.metadata, purpose);
      const ciphertext = request.file?.buffer;
      if (!upload || !ciphertext || ciphertext.length < GCM_TAG_BYTES) {
        return response.status(400).json({ code: 'INVALID_DOCUMENT_INPUT' });
      }
      const ciphertextSha256 = createHash('sha256').update(ciphertext).digest('hex');
      if (upload.manifest.ciphertextSha256 !== ciphertextSha256 || upload.manifest.ciphertextSize !== ciphertext.length) {
        return response.status(422).json({ code: 'CIPHERTEXT_HASH_MISMATCH' });
      }
      if (!isUuid(upload.manifest.revisionId)) return response.status(422).json({ code: 'MANIFEST_MISMATCH' });
      // A fresh suffix per request: a repeated or concurrent submission never
      // overwrites or deletes another request's object.
      const objectKey = `${upload.manifest.revisionId}/${randomUUID()}`;
      const scope = purpose === 'NEW_DOCUMENT'
        ? { folderId: request.params.folderId }
        : { documentId: request.params.documentId };
      let reservedObject = false;
      let reservedFolderId = scope.folderId ?? upload.manifest.folderId ?? null;
      if (typeof documentRepository.reserveObjectUpload === 'function') {
        const reservation = await documentRepository.reserveObjectUpload({ objectKey, ...scope });
        if (reservation?.code) return sendResult(response, reservation);
        reservedObject = true;
        reservedFolderId = reservation?.folderId ?? reservedFolderId;
      }
      try {
        await objectStorage.put(objectKey, ciphertext);
      } catch (putError) {
        if (reservedObject) {
          await discardOrQueueUnpublishedObject(objectKey, {
            folderId: reservedFolderId,
            actorId: request.user.id,
            ipAddress: request.ip ?? null,
            reservedObject: true,
          });
        }
        throw putError;
      }
      let result;
      try {
        result = await documentRepository.publishUpload({
          ...upload, ...scope, purpose, userId: request.user.id,
          objectKey, ciphertextSize: ciphertext.length, ciphertextSha256,
          ...(reservedObject ? { reservedObject: true } : {}),
        });
      } catch (error) {
        // Never delete an object if MySQL COMMIT may have succeeded before a dropped ACK.
        let safeToDiscard = !error?.commitUncertain;
        if (error?.commitUncertain) {
          if (typeof documentRepository.isObjectKeyReferenced === 'function') {
            try {
              safeToDiscard = !(await documentRepository.isObjectKeyReferenced(objectKey));
            } catch (probeError) {
              console.error(`Cannot verify whether committed revision references ${objectKey}; preserving ciphertext: ${probeError?.code ?? probeError?.message ?? probeError}`);
              safeToDiscard = false;
            }
          } else {
            safeToDiscard = false;
          }
        }
        if (safeToDiscard) {
          await discardOrQueueUnpublishedObject(objectKey, {
            folderId: reservedFolderId,
            actorId: request.user.id,
            ipAddress: request.ip ?? null,
            reservedObject,
          });
        } else {
          console.warn(`Preserving ciphertext object ${objectKey} after uncertain/committed publish outcome.`);
        }
        throw error;
      }
      if (result.code) {
        const cleanedOrQueued = await discardOrQueueUnpublishedObject(objectKey, {
          folderId: reservedFolderId,
          actorId: request.user.id,
          ipAddress: request.ip ?? null,
          reservedObject,
        });
        if (!cleanedOrQueued) {
          return response.status(503).json({
            code: 'OBJECT_CLEANUP_FAILED',
            originalCode: result.code,
          });
        }
        return sendResult(response, result);
      }
      await recordAudit({
        actorId: String(request.user.id),
        actionType: purpose === 'NEW_DOCUMENT' ? 'DOCUMENT_UPLOADED' : 'DOCUMENT_VERSION_ADDED',
        targetType: 'DOCUMENT',
        targetId: result.documentId,
        folderId: result.folderId ?? request.params.folderId ?? upload.manifest.folderId ?? null,
        documentId: result.documentId,
        versionId: result.versionId ?? result.currentVersionId ?? upload.manifest.versionId ?? null,
        result: 'SUCCESS',
        details: { versionNumber: result.versionNumber ?? result.currentVersionNumber ?? null },
        ipAddress: request.ip ?? null,
      });
      if (typeof clinicalRepository?.notifyFolderMembers === 'function') {
        const targetFolderId = result.folderId ?? request.params.folderId ?? upload.manifest.folderId ?? null;
        const actor = request.user.fullName || 'A colleague';
        const docName = result.documentName || upload.documentName || 'Clinical document';
        const versionNum = result.versionNumber ?? result.currentVersionNumber;
        if (targetFolderId) {
          clinicalRepository.notifyFolderMembers({
            folderId: targetFolderId,
            excludeUserId: request.user.id,
            actorUserId: request.user.id,
            actorName: actor,
            eventType: purpose === 'NEW_DOCUMENT' ? 'DOCUMENT_UPLOADED' : 'DOCUMENT_VERSION_ADDED',
            title: purpose === 'NEW_DOCUMENT'
              ? `New document uploaded: ${docName}`
              : `New version uploaded: ${docName}`,
            detail: purpose === 'NEW_DOCUMENT'
              ? `${actor} uploaded a clinical record.`
              : `${actor} uploaded version ${versionNum ?? ''}.`.trim(),
            documentId: result.documentId,
          }).catch(() => {});
        }
      }
      response.location('/api/v1/documents/' + result.documentId);
      return sendResult(response, result, 201);
    };
  }
  const uploadDocument = transferGate.hold(publish('NEW_DOCUMENT'));
  const createDocumentVersion = transferGate.hold(publish('NEW_VERSION'));

  router.get('/folders/:folderId/documents', guard, checkFolderId, async function listFolderDocuments(request, response) {
    const { query = '', category, page = '1' } = request.query;
    if (typeof page !== 'string' || !/^[1-9][0-9]{0,8}$/.test(page)) {
      return response.status(400).json({ code: 'INVALID_DOCUMENT_PAGE' });
    }
    if (typeof query !== 'string' || Array.from(query).length > 100
        || (category !== undefined && !CATEGORIES.has(category))) {
      return response.status(400).json({ code: 'INVALID_DOCUMENT_INPUT' });
    }
    const result = await documentRepository.listDocumentsForUser(request.user.id, request.params.folderId, {
      query: query.trim(), category, page: Number(page),
    });
    return sendResult(response, result);
  });

  router.post('/folders/:folderId/upload-contexts', guard, checkFolderId, smallJson, async function createUploadContext(request, response) {
    const body = request.body;
    const keys = isPlainObject(body) ? Object.keys(body) : [];
    const valid = isPlainObject(body) && (
      (body.purpose === 'NEW_DOCUMENT' && keys.length === 1)
      || (body.purpose === 'NEW_VERSION' && keys.length === 3 && isUuid(body.documentId) && isUuid(body.baseVersionId)));
    if (!valid) return response.status(400).json({ code: 'INVALID_UPLOAD_CONTEXT_INPUT' });
    const contextRequest = body.purpose === 'NEW_DOCUMENT'
      ? { purpose: 'NEW_DOCUMENT' }
      : { purpose: 'NEW_VERSION', documentId: body.documentId, baseVersionId: body.baseVersionId };
    const result = await documentRepository.createUploadContext(request.user.id, request.params.folderId, contextRequest);
    if (!result.code) {
      response.set('X-Max-Upload-Bytes', String(maxUploadBytes));
    }
    return sendResult(response, result, 201);
  });

  router.post('/folders/:folderId/documents', guard, checkFolderId, guardUploadBudget('NEW_DOCUMENT'), transferGate.enter, parseMultipart, uploadDocument);

  router.get('/documents/:documentId', guard, checkDocumentId, async function getDocument(request, response) {
    const document = await documentRepository.findDocumentForUser(request.user.id, request.params.documentId);
    if (!document) return response.status(404).json({ code: 'DOCUMENT_NOT_FOUND' });
    return response.json(document);
  });

  router.patch('/documents/:documentId', guard, checkDocumentId, smallJson, async function updateDocumentMetadata(request, response) {
    const body = request.body;
    const keys = isPlainObject(body) ? Object.keys(body) : [];
    const changes = {};
    let valid = keys.length > 0 && keys.every((key) => key === 'documentName' || key === 'category');
    if (valid && Object.hasOwn(body, 'documentName')) {
      changes.documentName = cleanName(body.documentName);
      valid = Boolean(changes.documentName);
    }
    if (valid && Object.hasOwn(body, 'category')) {
      changes.category = body.category;
      valid = CATEGORIES.has(body.category);
    }
    if (!valid) return response.status(400).json({ code: 'INVALID_DOCUMENT_INPUT' });
    const result = await documentRepository.updateDocumentMetadata(request.user.id, request.params.documentId, changes);
    if (!result.code) {
      await recordAudit({
        actorId: String(request.user.id),
        actionType: 'DOCUMENT_METADATA_UPDATED',
        targetType: 'DOCUMENT',
        targetId: request.params.documentId,
        folderId: result.folderId ?? null,
        documentId: request.params.documentId,
        result: 'SUCCESS',
        details: { updatedFields: Object.keys(changes) },
        ipAddress: request.ip ?? null,
      });
    }
    return sendResult(response, result);
  });

  router.delete('/documents/:documentId', guard, checkDocumentId, async function deleteDocument(request, response) {
    const result = await documentRepository.deleteDocument(request.user.id, request.params.documentId);
    if (result.code) return sendResult(response, result);
    // Object keys were durably queued in Pending_Object_Deletion inside the deletion
    // transaction. Remove each ciphertext object and clear its outbox row only after
    // storage confirms deletion; any failed key stays persisted for the background sweeper.
    let removedObjectCount = 0;
    let failedObjectCount = 0;
    for (const objectKey of result.objectKeys) {
      if (await discardObject(objectKey)) {
        removedObjectCount += 1;
        if (typeof documentRepository.acknowledgeObjectDeleted === 'function') {
          await documentRepository.acknowledgeObjectDeleted(objectKey).catch((error) => {
            console.error(`Could not acknowledge deleted object ${objectKey}: ${error?.code ?? error?.message ?? error}`);
          });
        }
      } else {
        failedObjectCount += 1;
      }
    }
    const auditFolderId = result._audit?.folderId ?? result.folderId ?? null;
    if (failedObjectCount > 0) {
      await recordAudit({
        actorId: String(request.user.id),
        actionType: 'DOCUMENT_OBJECT_CLEANUP_PENDING',
        targetType: 'DOCUMENT',
        targetId: request.params.documentId,
        folderId: auditFolderId,
        documentId: request.params.documentId,
        result: 'FAILURE',
        details: { removedObjectCount, failedObjectCount, queuedForRetry: true },
        ipAddress: request.ip ?? null,
      });
      return response.status(202).json({
        status: 'CLEANUP_PENDING',
        code: 'DOCUMENT_CLEANUP_PENDING',
        documentId: request.params.documentId,
        removedObjectCount,
        failedObjectCount,
      });
    }
    await recordAudit({
      actorId: String(request.user.id),
      actionType: 'DOCUMENT_DELETED',
      targetType: 'DOCUMENT',
      targetId: request.params.documentId,
      folderId: auditFolderId,
      documentId: request.params.documentId,
      result: 'SUCCESS',
      details: { removedObjectCount, failedObjectCount: 0 },
      ipAddress: request.ip ?? null,
    });
    return response.status(204).end();
  });

  router.get('/documents/:documentId/versions', guard, checkDocumentId, async function listDocumentVersions(request, response) {
    const result = await documentRepository.listVersionsForUser(request.user.id, request.params.documentId);
    if (!result) return response.status(404).json({ code: 'DOCUMENT_NOT_FOUND' });
    return response.json(result);
  });

  router.post('/documents/:documentId/versions', guard, checkDocumentId, guardUploadBudget('NEW_VERSION'), transferGate.enter, parseMultipart, createDocumentVersion);

  router.get('/versions/:versionId/manifest', guard, checkVersionId, async function getVersionManifest(request, response) {
    const result = await documentRepository.getVersionManifestForUser(request.user.id, request.params.versionId);
    return sendResult(response, result);
  });

  router.get('/versions/:versionId/content', guard, checkVersionId, transferGate.enter, transferGate.hold(async function downloadVersionCiphertext(request, response) {
    const { revisionId } = request.query;
    if (revisionId !== undefined && !isUuid(revisionId)) {
      return response.status(400).json({ code: 'INVALID_DOCUMENT_INPUT' });
    }
    const result = await documentRepository.getVersionContentForUser(request.user.id, request.params.versionId, revisionId);
    if (result.code) return sendResult(response, result);
    const ciphertext = await objectStorage.get(result.objectKey);
    await recordAudit({
      actorId: String(request.user.id),
      actionType: 'CIPHERTEXT_SERVED',
      targetType: 'DOCUMENT_VERSION',
      targetId: request.params.versionId,
      folderId: result._audit?.folderId ?? result.folderId ?? null,
      documentId: result._audit?.documentId ?? result.documentId ?? null,
      versionId: request.params.versionId,
      result: 'SUCCESS',
      details: { revisionId: result.revisionId },
      ipAddress: request.ip ?? null,
    });
    response.set({ 'Content-Type': 'application/octet-stream', 'X-Crypto-Revision-Id': result.revisionId });
    return response.send(ciphertext);
  }));

  return router;
}

module.exports = { createDocumentRouter };
