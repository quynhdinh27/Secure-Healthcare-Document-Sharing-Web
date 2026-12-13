const express = require('express');
const { canReadRotationSources: mysqlRotationSourceCheck } = require('./mysql-rotation-repository');
const { createRotationRetryHandler, createRotationWorkRouter } = require('./rotation-router');

function mountRotationRoutes(app, {
  routeAuth, requireCsrf, requireRetryCsrf, adminFolderMutationGuard, repository,
  rotationRepository, rotationWork, canReadRotationSources, objectStorage, auditService, uploadBudget, maxUploadBytes,
}) {
  canReadRotationSources ??= rotationWork && mysqlRotationSourceCheck;
  const rotations = express.Router();
  if (routeAuth) rotations.use(routeAuth);
  if (requireCsrf) rotations.use(requireCsrf, adminFolderMutationGuard);
  function requireRotationUser(request, response, next) {
    response.set('Cache-Control', 'no-store');
    if (!request.user?.id) return response.status(401).json({ code: 'UNAUTHENTICATED' });
    return next();
  }
  rotations.use(requireRotationUser);
  rotations.get('/', async function listRotations(request, response) {
    const page = request.query.page ?? '1';
    if (typeof page !== 'string' || !/^[1-9][0-9]{0,8}$/.test(page)) {
      return response.status(400).json({ code: 'INVALID_ROTATION_PAGE' });
    }
    if (typeof repository?.listRotationsForUser !== 'function') {
      return response.status(503).json({ code: 'ROTATION_SERVICE_UNAVAILABLE' });
    }
    const { rotations: jobs, nextPage } = await repository.listRotationsForUser(request.user.id, Number(page));
    response.json({
      rotations: typeof canReadRotationSources === 'function' ? jobs : jobs.map((job) => ({ ...job, canClaim: false })),
      nextPage,
    });
  });
  function validateRotationId(request, response, next) {
    const { rotationId } = request.params;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(rotationId)) {
      return response.status(400).json({ code: 'INVALID_ROTATION_ID' });
    }
    return next();
  }
  rotations.use('/:rotationId', validateRotationId);
  app.post('/api/v1/rotations/:rotationId/retry',
    ...(routeAuth ? [routeAuth] : []), requireRotationUser,
    requireRetryCsrf,
    adminFolderMutationGuard, validateRotationId,
    createRotationRetryHandler({ repository: rotationRepository, auditService: auditService }));
  rotations.get('/:rotationId', async function getRotation(request, response) {
    if (typeof repository?.findRotationForUser !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }
    const rotation = await repository.findRotationForUser(
      request.user.id, request.params.rotationId, { includeProgress: Boolean(rotationWork) },
    );
    if (!rotation) return response.status(404).json({ code: 'ROTATION_NOT_FOUND' });
    if (!rotationWork) return response.json(rotation);
    if (rotation.status !== 'IN_PROGRESS') return response.json(rotation);
    const progress = await rotationWork.readProgress({
      rotationId: rotation.rotationId, generation: rotation.generation, userId: String(request.user.id),
    });
    if (progress.code) return response.json(rotation);
    return response.json({
      ...rotation,
      ...progress,
      status: progress.awaitingOwner ? 'WAITING_FOR_OWNER' : rotation.status,
      canClaim: rotation.canClaim && !progress.awaitingOwner,
    });
  });
  rotations.post('/:rotationId/claim', async function claimRotation(request, response) {
    if (typeof canReadRotationSources !== 'function' || typeof repository?.claimRotationForUser !== 'function') {
      return response.status(503).json({ code: 'ROTATION_SERVICE_UNAVAILABLE' });
    }
    const result = await repository.claimRotationForUser(request.user.id, request.params.rotationId, canReadRotationSources);
    if (result.code === 'ROTATION_NOT_FOUND') return response.status(404).json(result);
    if (result.code) return response.status(409).json(result);
    if (auditService?.record) {
      await auditService.record({
        actorId: String(request.user.id),
        actionType: 'ROTATION_CLAIMED',
        targetType: 'ROTATION',
        targetId: request.params.rotationId,
        folderId: result._audit?.folderId ?? result.folderId ?? null,
        result: 'SUCCESS',
        details: { generation: result.generation ?? null },
        ipAddress: request.ip ?? null,
      }).catch(() => {});
    }
    response.json(result);
  });
  rotations.post('/:rotationId/lease/renew', express.json(), async function renewRotationLease(request, response) {
    const { generation } = request.body ?? {};
    if (!Number.isInteger(generation) || generation < 1 || generation > 4294967295) {
      return response.status(400).json({ code: 'INVALID_ROTATION_GENERATION' });
    }
    if (typeof canReadRotationSources !== 'function' || typeof repository?.renewRotationLeaseForUser !== 'function') {
      return response.status(503).json({ code: 'ROTATION_SERVICE_UNAVAILABLE' });
    }
    const result = await repository.renewRotationLeaseForUser(
      request.user.id, request.params.rotationId, generation, canReadRotationSources,
    );
    if (result.code === 'ROTATION_NOT_FOUND') return response.status(404).json(result);
    if (result.code) return response.status(409).json(result);
    response.json(result);
  });
  if (rotationWork) {
    rotations.use('/:rotationId', createRotationWorkRouter({
      repository: rotationWork, objectStorage, auditService: auditService, uploadBudget, maxUploadBytes,
    }));
  }
  app.use('/api/v1/key-rotations', rotations);
}

module.exports = { mountRotationRoutes };
