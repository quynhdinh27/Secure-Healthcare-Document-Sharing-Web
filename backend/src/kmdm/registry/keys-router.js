const express = require('express');

const errorStatus = {
  FORBIDDEN: 403,
  REAUTHENTICATION_REQUIRED: 403,
  UNAUTHENTICATED: 401,
  INVALID_PUBLIC_KEY: 400,
  INVALID_KEY_BACKUP: 400,
  INVALID_KEY_PROOF: 400,
  KEY_NOT_FOUND: 404,
  KEY_BACKUP_NOT_FOUND: 404,
  KEY_ALREADY_REGISTERED: 409,
  KEY_ALREADY_ACTIVE: 409,
  KEY_NOT_PENDING: 409,
  KEY_BACKUP_REQUIRED: 409,
  KEY_BACKUP_CONFLICT: 409,
};

function sendResult(response, result, status = 200) {
  if (result.error) return response.status(errorStatus[result.error]).json({ code: result.error });
  return response.status(status).json(result);
}

function createKeysRouter({ repository, verifyReauth, auditService = null }) {
  const router = express.Router();
  const json = express.json({ limit: '12kb' });
  async function recordAudit(entry) {
    if (!auditService || typeof auditService.record !== 'function') return;
    await auditService.record(entry).catch((error) => {
      console.error(`Audit write failed (${entry.actionType}): ${error?.message ?? error}`);
    });
  }
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });

  async function requireReauth(request, response, next) {
    if (!await verifyReauth?.(request)) return response.status(403).json({ code: 'REAUTHENTICATION_REQUIRED' });
    return next();
  }

  router.param('keyId', (_request, response, next, keyId) => {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(keyId)) {
      return response.status(400).json({ code: 'INVALID_KEY_ID' });
    }
    return next();
  });

  router.get('/', async (request, response) => {
    response.json(await repository.list(String(request.user.id)));
  });
  router.post('/', requireReauth, json, async (request, response) => {
    const { purpose, publicKey, publicKeyFingerprint } = request.body ?? {};
    const result = await repository.register(String(request.user.id), {
      purpose, publicKey, publicKeyFingerprint,
    });
    if (!result.error) {
      await recordAudit({
        actorId: String(request.user.id),
        actionType: 'KEY_REGISTERED',
        targetType: 'USER_KEY',
        targetId: result.keyId ?? null,
        result: 'SUCCESS',
        details: { purpose },
        ipAddress: request.ip ?? null,
      });
    }
    return sendResult(response, result, 201);
  });
  router.post('/reprotect-backups', requireReauth, express.json({ limit: '24kb' }), async (request, response) => {
    if (request.user.accountType !== 'STAFF' || request.user.accountStatus !== 'ACTIVE') {
      return response.status(403).json({ code: 'FORBIDDEN' });
    }
    const userId = String(request.user.id);
    const result = await repository.reprotectBackups(userId, request.body, {
      sessionId: request.user.sessionId,
      verifyReauth: (reauthenticatedAt) => verifyReauth({ user: { ...request.user, reauthenticatedAt } }),
      recordAudit: (keyIds, connection) => auditService.record({
        actorId: userId,
        actionType: 'KEY_BACKUPS_REPROTECTED',
        targetType: 'USER',
        targetId: userId,
        result: 'SUCCESS',
        details: { keyIds },
        ipAddress: request.ip,
        deviceId: request.user.deviceId,
      }, connection),
    });
    return sendResult(response, result);
  });
  router.put('/:keyId/backup', requireReauth, json, async (request, response) => {
    const result = await repository.saveBackup(String(request.user.id), request.params.keyId, request.body?.backup);
    if (!result.error) {
      await recordAudit({
        actorId: String(request.user.id),
        actionType: 'KEY_BACKUP_SAVED',
        targetType: 'USER_KEY',
        targetId: request.params.keyId,
        result: 'SUCCESS',
        ipAddress: request.ip ?? null,
      });
    }
    return sendResult(response, result);
  });
  router.get('/:keyId/backup', requireReauth, async (request, response) => {
    const result = await repository.getBackup(String(request.user.id), request.params.keyId);
    if (!result.error) {
      await recordAudit({
        actorId: String(request.user.id),
        actionType: 'KEY_BACKUP_FETCHED',
        targetType: 'USER_KEY',
        targetId: request.params.keyId,
        result: 'SUCCESS',
        ipAddress: request.ip ?? null,
      });
    }
    return sendResult(response, result);
  });
  router.post('/:keyId/compromise', requireReauth, async (request, response) => {
    const userId = String(request.user.id);
    const { keyId } = request.params;
    const result = await repository.compromise(userId, keyId, {
      sessionId: request.user.sessionId,
      recordAudit: async (rotationIds, connection) => auditService?.record({
        actorId: userId,
        actionType: 'KEY_COMPROMISE_REPORTED',
        targetType: 'USER_KEY',
        targetId: keyId,
        result: 'SUCCESS',
        details: { rotationIds },
        ipAddress: request.ip,
      }, connection),
    });
    return sendResult(response, result);
  });

  router.post('/:keyId/activate', requireReauth, json, async (request, response) => {
    const result = await repository.activate(String(request.user.id), request.params.keyId, request.body?.response);
    if (!result.error) {
      await recordAudit({
        actorId: String(request.user.id),
        actionType: 'KEY_ACTIVATED',
        targetType: 'USER_KEY',
        targetId: request.params.keyId,
        result: 'SUCCESS',
        ipAddress: request.ip ?? null,
      });
    }
    return sendResult(response, result);
  });
  return router;
}

module.exports = { createKeysRouter };
