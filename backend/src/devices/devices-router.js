const express = require('express');
const { randomBytes } = require('node:crypto');
const { sha256Hex } = require('../auth/auth-service');
const {
  readDeviceCookie, serializeDeviceCookie, serializeClearSessionCookie,
} = require('../auth/cookies');
const { unauthenticated, notFound, validationError } = require('../auth/auth-errors');

function createDevicesRouter({ repository, verifyReauth, auditService, cookieSecure }) {
  const router = express.Router();
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/', async (request, response) => {
    const { id, sessionId } = request.user;
    response.json(await repository.listDevices(id, sessionId));
  });

  router.post('/', express.json(), async (request, response) => {
    const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
    if (!name || Array.from(name).length > 120) {
      throw validationError('name must be between 1 and 120 characters.');
    }
    const { id, sessionId } = request.user;
    const deviceCookie = readDeviceCookie(request.get('cookie'));
    const sharedToken = deviceCookie.legacy ?? randomBytes(32).toString('base64url');
    const previousToken = deviceCookie.accounts.get(String(id)) ?? deviceCookie.legacy;
    const newToken = sharedToken;
    const { device, reuseToken } = await repository.registerDevice({
      userId: id, sessionId, name,
      previousTokenHash: previousToken ? sha256Hex(previousToken) : null,
      newTokenHash: sha256Hex(newToken),
      record: (deviceId, connection) => auditService.record({
        actorId: id, actionType: 'DEVICE_REGISTERED', targetType: 'USER_DEVICE',
        targetId: deviceId, deviceId, result: 'SUCCESS', ipAddress: request.ip,
      }, connection),
    });
    if (!device) throw unauthenticated();
    response.append('Set-Cookie', serializeDeviceCookie(deviceCookie, id, reuseToken ? previousToken : newToken, { cookieSecure }));
    response.status(201).json(device);
  });

  router.delete('/:deviceId', async (request, response) => {
    if (!await verifyReauth?.(request)) return response.status(403).json({ code: 'REAUTHENTICATION_REQUIRED' });
    const { deviceId } = request.params;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(deviceId)) {
      throw validationError('Invalid deviceId.');
    }
    const { id, sessionId } = request.user;
    const result = await repository.revokeDevice({
      userId: id, sessionId, deviceId,
      record: (connection) => auditService.record({
        actorId: id, actionType: 'DEVICE_REVOKED', targetType: 'USER_DEVICE',
        targetId: deviceId, deviceId, result: 'SUCCESS', ipAddress: request.ip,
      }, connection),
    });
    if (result.code === 'UNAUTHENTICATED') throw unauthenticated();
    if (!result.revoked) throw notFound('DEVICE_NOT_FOUND', 'Device not found.');
    if (result.currentSessionRevoked) {
      response.append('Set-Cookie', serializeClearSessionCookie({ cookieSecure }));
    }
    return response.json(result);
  });

  return router;
}

module.exports = { createDevicesRouter };
