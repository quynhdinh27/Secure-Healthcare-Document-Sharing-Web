const { randomUUID } = require('node:crypto');
const express = require('express');
const multer = require('multer');
const { sha256Hex } = require('../verify-document-manifest');
const { createUploadBudget } = require('../../upload-budget');
const { createTransferGate } = require('../../transfer-gate');
const { parseRotationRetry } = require('../../../../shared/kmdm/rotation-retry.mjs');

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isUUID = (value) => typeof value === 'string' && UUID.test(value);
const statusByCode = {
  FORBIDDEN: 403,
  ROTATION_NOT_FOUND: 404,
  ROTATION_ITEM_NOT_FOUND: 404,
  INVALID_SIGNATURE: 422,
  MANIFEST_MISMATCH: 422,
  CIPHERTEXT_HASH_MISMATCH: 422,
  RECIPIENTS_MISMATCH: 422,
};

function sendResult(response, result, success = 200) {
  return response.status(result.code ? statusByCode[result.code] ?? 409 : success).json(result);
}

function createRotationRetryHandler({ repository, verifyReauth, auditService }) {
  return async (request, response) => {
    if (await verifyReauth?.(request) !== true) {
      return response.status(403).json({ code: 'REAUTHENTICATION_REQUIRED' });
    }
    // A non-JSON payload must never silently become a bodyless FAILED retry.
    const unparsed = request.body === undefined && (Number(request.get('content-length')) > 0 || request.get('transfer-encoding'));
    const input = unparsed ? null : parseRotationRetry(request.body);
    if (!input) return response.status(400).json({ code: 'INVALID_ROTATION_REJECTION' });
    const { generation, rejectedItemIds, reason } = input;
    const retry = rejectedItemIds ? repository?.rejectStaged : repository?.retryFailed;
    if (typeof retry !== 'function') {
      return response.status(503).json({ code: 'ROTATION_SERVICE_UNAVAILABLE' });
    }
    const userId = String(request.user.id);
    const { rotationId } = request.params;
    const result = await retry({ userId, rotationId, generation, rejectedItemIds });
    if (!result.code && auditService?.record) {
      // A free-text reason can contain patient information. Bind it to the decision without logging it.
      const details = rejectedItemIds ? {
        action: 'REJECT_STAGED_RESULTS', generation, rejectedItemCount: rejectedItemIds.length,
        rejectionSha256: sha256Hex(JSON.stringify([rotationId, generation, rejectedItemIds, reason])),
      } : null;
      await auditService.record({
        actorId: userId,
        actionType: 'ROTATION_RETRIED',
        targetType: 'ROTATION',
        targetId: rotationId,
        folderId: result.folderId,
        result: 'SUCCESS',
        details,
        ipAddress: request.ip ?? null,
      }).catch((error) => {
        console.error(`Audit write failed (ROTATION_RETRIED): ${error?.message ?? error}`);
      });
    }
    return sendResult(response, result);
  };
}

function createRotationWorkRouter({
  repository,
  objectStorage,
  auditService = null,
  uploadBudget = null,
  transferGate = createTransferGate(),
  maxUploadBytes = 25 * 1024 * 1024,
  maxConcurrentUploadsPerUser = 2,
}) {
  const router = express.Router({ mergeParams: true });
  const budget = uploadBudget ?? createUploadBudget({ maxConcurrentPerUser: maxConcurrentUploadsPerUser });

  async function recordAudit(entry) {
    if (!auditService || typeof auditService.record !== 'function') return;
    await auditService.record(entry).catch((error) => {
      console.error(`Audit write failed (${entry.actionType}): ${error?.message ?? error}`);
    });
  }

  async function guardUploadBudget(request, response, next) {
    // Pre-Multer lease & executor check before buffering ciphertext in RAM.
    // Also inspects active source ciphertext size so legacy objects larger than a
    // lowered MAX_UPLOAD_MB can still be rotated without locking the folder.
    let effectiveMaxBytes = maxUploadBytes;
    if (typeof repository.canStageItem === 'function') {
      const check = await repository.canStageItem(request.rotationInput);
      if (check?.code) return sendResult(response, check);
      const sourceSize = Number(check?.sourceCiphertextSize ?? 0);
      if (Number.isFinite(sourceSize) && sourceSize > 0) {
        effectiveMaxBytes = Math.max(maxUploadBytes, sourceSize + 64);
      }
    }
    request.rotationMaxBytes = effectiveMaxBytes;
    const contentLength = Number(request.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > effectiveMaxBytes + 2 * 1024 * 1024) {
      return response.status(413).json({ code: 'PAYLOAD_TOO_LARGE' });
    }
    const slot = budget.acquire(request.user.id, request, response);
    if (!slot.ok) {
      if (slot.disconnected) return undefined;
      return response.status(429).json({ code: slot.code });
    }
    return next();
  }

  const parseCiphertext = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxUploadBytes, files: 1, fields: 1, parts: 2, fieldSize: 1024 * 1024 },
  }).single('ciphertext');

  function readInput(request, response, next) {
    const { rotationId, itemId } = request.params;
    const { generation } = request.query;
    if (typeof generation !== 'string' || !/^[1-9][0-9]{0,9}$/.test(generation)
        || Number(generation) > 4294967295) {
      return response.status(400).json({ code: 'INVALID_ROTATION_GENERATION' });
    }
    if (itemId !== undefined && !isUUID(itemId)) {
      return response.status(400).json({ code: 'INVALID_ROTATION_ITEM' });
    }
    request.rotationInput = { userId: String(request.user.id), rotationId, itemId, generation: Number(generation) };
    return next();
  }

  function parseMultipart(request, response, next) {
    const effectiveLimit = request.rotationMaxBytes ?? maxUploadBytes;
    const parser = effectiveLimit <= maxUploadBytes
      ? parseCiphertext
      : multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: effectiveLimit, files: 1, fields: 1, parts: 2, fieldSize: 1024 * 1024 },
      }).single('ciphertext');
    parser(request, response, (error) => {
      if (!error) return next();
      if (error.code === 'LIMIT_FILE_SIZE') return response.status(413).json({ code: 'PAYLOAD_TOO_LARGE' });
      return response.status(400).json({ code: 'INVALID_ROTATION_RESULT' });
    });
  }

  router.get('/items', readInput, async (request, response) => {
    const after = request.query.after ?? '';
    if (after !== '' && !isUUID(after)) return response.status(400).json({ code: 'INVALID_ROTATION_CURSOR' });
    const result = await repository.listItems({ ...request.rotationInput, after });
    if (!result.code) {
      response.set('X-Max-Upload-Bytes', String(maxUploadBytes));
    }
    return sendResult(response, result);
  });

  function sendEvidence(staged) {
    return async (request, response) => {
      const result = await repository.readItemEvidence(request.rotationInput, staged);
      if (result.code) return sendResult(response, result);
      const { objectKey, ...evidence } = result;
      if (request.query.content !== '1') return response.json(evidence);
      if (request.query.revisionId !== evidence.revisionId) {
        return response.status(409).json({ code: 'REVISION_CHANGED' });
      }
      const ciphertext = await objectStorage.get(objectKey);
      return response.type('application/octet-stream').send(ciphertext);
    };
  }
  // Evidence without content is a small JSON response and needs no transfer slot.
  const enterForContent = (request, response, next) => (
    request.query.content === '1' ? transferGate.enter(request, response, next) : next());
  router.get('/items/:itemId/source', readInput, enterForContent, transferGate.hold(sendEvidence(false)));
  router.get('/items/:itemId/result', readInput, enterForContent, transferGate.hold(sendEvidence(true)));

  router.put('/items/:itemId/result', readInput, guardUploadBudget, transferGate.enter, parseMultipart, transferGate.hold(async (request, response) => {
    let metadata;
    try {
      metadata = JSON.parse(request.body?.metadata);
    } catch {
      return response.status(400).json({ code: 'INVALID_ROTATION_RESULT' });
    }
    const data = request.file?.buffer;
    if (!data || data.length < 16 || !isUUID(metadata?.manifest?.revisionId)
        || !Array.isArray(metadata.envelopes) || metadata.envelopes.length > 1000
        || typeof metadata.signature !== 'string') {
      return response.status(400).json({ code: 'INVALID_ROTATION_RESULT' });
    }
    const { manifest, signature, envelopes } = metadata;
    const ciphertext = { size: data.length, sha256: sha256Hex(data) };
    if (manifest.ciphertextSha256 !== ciphertext.sha256 || manifest.ciphertextSize !== ciphertext.size) {
      return sendResult(response, { code: 'CIPHERTEXT_HASH_MISMATCH' });
    }
    const objectKey = `${manifest.revisionId}/${randomUUID()}`;
    let reservedObject = false;
    let reservedFolderId = manifest.folderId ?? null;
    if (typeof repository.reserveObjectUpload === 'function') {
      const reservation = await repository.reserveObjectUpload({
        objectKey,
        rotationId: request.rotationInput.rotationId,
        userId: request.rotationInput.userId,
      });
      if (reservation?.code) return sendResult(response, reservation);
      reservedObject = true;
      reservedFolderId = reservation?.folderId ?? reservedFolderId;
    }

    async function discardOrQueueUnstaged() {
      try {
        await objectStorage.delete(objectKey);
        if (reservedObject && typeof repository.acknowledgeObjectDeleted === 'function') {
          await repository.acknowledgeObjectDeleted(objectKey).catch((ackErr) => {
            console.error(`Could not clear reserved staged ciphertext ${objectKey}: ${ackErr?.code ?? ackErr?.message ?? ackErr}`);
          });
        }
        return true;
      } catch (deleteError) {
        console.error(`Could not clean unstaged ciphertext ${objectKey}: ${deleteError.code ?? deleteError.message}`);
        if (typeof repository.enqueuePendingObjectDeletion === 'function') {
          try {
            await repository.enqueuePendingObjectDeletion({
              objectKey,
              folderId: reservedFolderId,
            });
            return true;
          } catch (enqueueError) {
            console.error(`Could not enqueue unstaged ciphertext ${objectKey}: ${enqueueError?.code ?? enqueueError?.message ?? enqueueError}`);
          }
        }
        await recordAudit({
          actorId: String(request.user.id),
          actionType: 'UNSTAGED_OBJECT_CLEANUP_FAILED',
          targetType: 'ROTATION',
          targetId: request.rotationInput.rotationId,
          folderId: reservedFolderId,
          result: 'FAILURE',
          details: { objectKey, itemId: request.rotationInput.itemId },
          ipAddress: request.ip ?? null,
        });
        return false;
      }
    }

    try {
      await objectStorage.put(objectKey, data);
    } catch (putError) {
      if (reservedObject) {
        await discardOrQueueUnstaged();
      }
      throw putError;
    }

    let result;
    try {
      result = await repository.stageItem({
        ...request.rotationInput,
        manifest,
        signature,
        envelopes,
        ciphertext,
        objectKey,
        ...(reservedObject ? { reservedObject: true } : {}),
      });
    } catch (error) {
      // Never delete an object if MySQL COMMIT may have succeeded before a dropped ACK.
      let safeToDiscard = !error?.commitUncertain;
      if (error?.commitUncertain) {
        if (typeof repository.isObjectKeyReferenced === 'function') {
          try {
            safeToDiscard = !(await repository.isObjectKeyReferenced(objectKey));
          } catch (probeError) {
            console.error(`Cannot verify whether staged revision references ${objectKey}; preserving ciphertext: ${probeError?.code ?? probeError?.message ?? probeError}`);
            safeToDiscard = false;
          }
        } else {
          safeToDiscard = false;
        }
      }
      if (safeToDiscard) {
        await discardOrQueueUnstaged();
      } else {
        console.warn(`Preserving staged ciphertext object ${objectKey} after uncertain/committed outcome.`);
      }
      throw error;
    }

    if (result.code) {
      const cleanedOrQueued = await discardOrQueueUnstaged();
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
      actionType: 'ROTATION_ITEM_STAGED',
      targetType: 'ROTATION',
      targetId: request.rotationInput.rotationId,
      folderId: manifest.folderId ?? null,
      documentId: manifest.documentId ?? null,
      versionId: manifest.versionId ?? null,
      result: 'SUCCESS',
      details: { generation: request.rotationInput.generation, itemId: request.rotationInput.itemId },
      ipAddress: request.ip ?? null,
    });
    return sendResult(response, result, 201);
  }));

  router.post('/review/renew', readInput, async (request, response) => {
    if (typeof repository.renewReviewLease !== 'function') {
      return response.status(503).json({ code: 'ROTATION_SERVICE_UNAVAILABLE' });
    }
    // The repository checks current policy, Owner access and complete staging
    // before granting a review window for the requested generation.
    const result = await repository.renewReviewLease(request.rotationInput);
    return sendResult(response, result);
  });

  router.post('/commit', readInput, express.json({ limit: '4kb' }), async (request, response) => {
    const { signature } = request.body ?? {};
    if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
      return response.status(400).json({ code: 'INVALID_ROTATION_COMMIT' });
    }
    const result = await repository.commit({ ...request.rotationInput, signature });
    if (!result.code && !result._audit?.alreadyCompleted) {
      await recordAudit({
        actorId: String(request.user.id),
        actionType: 'ROTATION_COMMITTED',
        targetType: 'ROTATION',
        targetId: request.rotationInput.rotationId,
        folderId: result._audit?.folderId ?? result.folderId ?? null,
        result: 'SUCCESS',
        details: { generation: request.rotationInput.generation },
        ipAddress: request.ip ?? null,
      });
    }
    return sendResult(response, result);
  });
  return router;
}

module.exports = { createRotationRetryHandler, createRotationWorkRouter };
