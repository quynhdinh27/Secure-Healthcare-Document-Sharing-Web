const express = require('express');
const { createFolderRouter } = require('./folders/folder-router');
const { createMysqlFolderRepository } = require('./folders/mysql-folder-repository');
const { createFolderPolicyVerifiers } = require('./folders/folder-policy-signatures');
const { queueMysqlFolderRotation } = require('./folders/mysql-folder-rotation-queue');
const { executeFolderDeletion, startFolderDeletionSweeper } = require('./folders/folder-cleanup-worker');
const { createUploadBudget } = require('./upload-budget');
const { canReadRotationSources: mysqlRotationSourceCheck, createMysqlRotationRepository } = require('./rotations/mysql-rotation-repository');
const { createRotationRetryHandler, createRotationWorkRouter } = require('./rotations/rotation-router');
const { createDocumentRouter } = require('./documents/document-router');
const { createMysqlDocumentRepository } = require('./documents/mysql-document-repository');
const { createInMemoryAuditRepository } = require('./audit/in-memory-audit-repository');
const { createMysqlAuditRepository } = require('./audit/mysql-audit-repository');
const { createAuditService } = require('./audit/audit-service');
const { createAuditRouter } = require('./audit/audit-router');
const { createInMemorySessionRepository } = require('./auth/in-memory-session-repository');
const { createMysqlSessionRepository } = require('./auth/mysql-session-repository');
const { createAuthService } = require('./auth/auth-service');
const { createAuthMiddleware } = require('./auth/auth-middleware');
const { createAuthRouter } = require('./auth/auth-router');
const { createInMemoryUserRepository } = require('./users/in-memory-user-repository');
const { createMysqlUserRepository } = require('./users/mysql-user-repository');
const { createUserService } = require('./users/user-service');
const { createUsersRouter } = require('./users/users-router');
const { createAdminUsersRouter } = require('./users/admin-users-router');
const { createKeysRouter } = require('./keys/keys-router');
const { createMysqlKeyEnrollmentRepository } = require('./keys/mysql-key-enrollment-repository');
const { createMysqlKeyDirectory } = require('./keys/mysql-key-directory');

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function adminFolderMutationGuard(request, response, next) {
  if (request.user?.accountType === 'ADMIN' && MUTATING_METHODS.has(request.method)) {
    return response.status(403).json({
      code: 'FORBIDDEN',
      message: 'Hospital Administrators cannot create or modify treatment folders.',
    });
  }
  return next();
}

function createApp({
  authenticate,
  mysqlPool,
  folderRepository,
  folderPolicyKeys,
  verifyInitialFolderPolicy,
  verifyFolderPolicy,
  queueFolderRotation,
  canReadRotationSources,
  verifyFolderDeletionReauth,
  documentRepository,
  objectStorage,
  keyDirectory,
  maxUploadBytes,
  uploadContextTtlSeconds,
  authEnabled,
  authService,
  userService,
  auditService,
  seedUsers,
  seedDepartments,
  cookieSecure = true,
  sessionTtlMs = 8 * 60 * 60 * 1000,
  reauthTtlMs = 5 * 60 * 1000,
  keyEnrollmentRepository,
} = {}) {
  folderPolicyKeys ??= keyDirectory;
  const app = express();
  const resolvedCookieSecure = cookieSecure ?? true;

  app.get('/health/live', (_request, response) => {
    response.status(200).json({ status: 'ok' });
  });
  app.get('/demo', (_request, response) => {
    response.type('html').send(`
      <!doctype html>
      <html lang="vi">
        <meta charset="utf-8">
        <title>Kiểm tra backend</title>
        <h1>Kiểm tra backend</h1>
        <button id="check">Kiểm tra</button>
        <pre id="result"></pre>

        <script>
          const result = document.getElementById('result');

          document.getElementById('check').onclick = async () => {
            result.textContent = 'Đang gọi API...';

            try {
              const response = await fetch('/health/live');
              const data = await response.text();
              result.textContent = 'HTTP ' + response.status + '\\n' + data;
            } catch {
              result.textContent = 'Không kết nối được với backend.';
            }
          };
        </script>
      </html>
    `);
  });

  let defaultAuthenticate;
  let defaultRequireCsrf;
  let defaultRequireAdmin;
  let defaultVerifyFolderDeletionReauth;
  let activeAuditSvc;
  let activeUserSvc;

  if (authEnabled !== false) {
    const auditSvc = auditService ?? createAuditService({
      auditRepository: mysqlPool
        ? createMysqlAuditRepository(mysqlPool)
        : createInMemoryAuditRepository(),
    });
    activeAuditSvc = auditSvc;

    let authSvc = authService;
    let userSvc = userService;

    if (!authSvc || !userSvc) {
      const userRepo = mysqlPool
        ? createMysqlUserRepository(mysqlPool)
        : createInMemoryUserRepository({ seedUsers, seedDepartments });
      const sessionRepo = mysqlPool
        ? createMysqlSessionRepository(mysqlPool)
        : createInMemorySessionRepository({ userRepository: userRepo });

      if (!mysqlPool && typeof userRepo.setRevokeUserSessionsHook === 'function') {
        userRepo.setRevokeUserSessionsHook((userId, reason) => sessionRepo.revokeUserSessions(userId, reason));
      }

      authSvc = authSvc ?? createAuthService({
        userRepository: userRepo,
        sessionRepository: sessionRepo,
        auditService: auditSvc,
        sessionTtlMs,
        reauthTtlMs,
      });
      userSvc = userSvc ?? createUserService({
        userRepository: userRepo,
        sessionRepository: sessionRepo,
        auditService: auditSvc,
      });
    }
    activeUserSvc = userSvc;

    const authMiddleware = createAuthMiddleware({ authService: authSvc });
    defaultAuthenticate = authMiddleware.authenticate;
    defaultRequireCsrf = authMiddleware.requireCsrf;
    defaultRequireAdmin = authMiddleware.requireAdmin;
    defaultVerifyFolderDeletionReauth = authMiddleware.verifyFolderDeletionReauth;

    app.use('/api/v1/auth', createAuthRouter({
      authService: authSvc,
      authenticate: defaultAuthenticate,
      requireCsrf: defaultRequireCsrf,
      cookieSecure: resolvedCookieSecure,
    }));
    app.use('/api/v1/users', createUsersRouter({
      userService: userSvc,
      authenticate: defaultAuthenticate,
    }));
    app.use('/api/v1/admin/users', createAdminUsersRouter({
      userService: userSvc,
      authenticate: defaultAuthenticate,
      requireAdmin: defaultRequireAdmin,
      requireCsrf: defaultRequireCsrf,
    }));
  }

  const useDefaultAuth = !authenticate && authEnabled !== false;
  const routeAuth = authenticate ?? (useDefaultAuth ? defaultAuthenticate : undefined);
  const routerAuditSvc = (useDefaultAuth || auditService) ? activeAuditSvc : null;
  const folderReauthVerifier = authenticate
    ? verifyFolderDeletionReauth
    : (useDefaultAuth ? defaultVerifyFolderDeletionReauth : verifyFolderDeletionReauth);

  const repository = folderRepository ?? (mysqlPool && createMysqlFolderRepository(mysqlPool));
  const enrollmentRepository = keyEnrollmentRepository ?? (mysqlPool && createMysqlKeyEnrollmentRepository(mysqlPool));
  if (useDefaultAuth && enrollmentRepository) {
    app.use('/api/v1/users/me/keys', defaultAuthenticate, defaultRequireCsrf, createKeysRouter({
      repository: enrollmentRepository,
      verifyReauth: defaultVerifyFolderDeletionReauth,
      auditService: routerAuditSvc,
    }));
  }
  folderPolicyKeys ??= mysqlPool && createMysqlKeyDirectory();
  const policyVerifiers = typeof folderPolicyKeys?.lookupActiveSigningKey === 'function'
    && typeof folderPolicyKeys?.canReceiveFolderKeys === 'function'
    ? createFolderPolicyVerifiers(folderPolicyKeys)
    : {};
  const documents = documentRepository ?? (mysqlPool && keyDirectory
    ? createMysqlDocumentRepository(mysqlPool, { keyDirectory, uploadContextTtlSeconds })
    : undefined);

  const uploadBudget = createUploadBudget({ maxConcurrentPerUser: 2 });

  // Mounted before the folders router: its routes (/folders/:id/documents, ...)
  // would otherwise reach the folders router first.
  const documentAuth = useDefaultAuth
    ? [defaultAuthenticate, defaultRequireCsrf, adminFolderMutationGuard]
    : authenticate;
  app.use('/api/v1', createDocumentRouter({
    authenticate: documentAuth,
    documentRepository: documents,
    objectStorage,
    auditService: routerAuditSvc,
    uploadBudget,
    maxUploadBytes,
  }));

  const onFolderDeletionQueued = mysqlPool && objectStorage && !folderRepository
    ? ({ operationId, folderId }) => executeFolderDeletion({
      pool: mysqlPool,
      objectStorage,
      operationId,
      folderId,
      auditService: routerAuditSvc,
    })
    : null;
  if (mysqlPool && objectStorage && (!folderRepository || !documentRepository)) {
    startFolderDeletionSweeper({
      pool: mysqlPool,
      objectStorage,
      auditService: routerAuditSvc,
      sweepFolders: !folderRepository,
      sweepObjects: !documentRepository,
    });
  }
  const activeKeyDir = folderPolicyKeys ?? keyDirectory;
  const listOwnerSigningKeys = mysqlPool && typeof activeKeyDir?.listSigningKeysForUser === 'function'
    ? (ownerId) => activeKeyDir.listSigningKeysForUser(mysqlPool, ownerId)
    : null;
  const folderRouterOptions = {
    folderRepository: repository,
    verifyInitialFolderPolicy: verifyInitialFolderPolicy ?? policyVerifiers.verifyInitialFolderPolicy,
    verifyFolderPolicy: verifyFolderPolicy ?? policyVerifiers.verifyFolderPolicy,
    queueFolderRotation: queueFolderRotation ?? (mysqlPool && !folderRepository ? queueMysqlFolderRotation : undefined),
    verifyFolderDeletionReauth: folderReauthVerifier,
    auditService: routerAuditSvc,
    onFolderDeletionQueued,
    listOwnerSigningKeys,
    maxUploadBytes,
  };
  if (useDefaultAuth) {
    app.use(
      '/api/v1/folders',
      defaultAuthenticate,
      defaultRequireCsrf,
      adminFolderMutationGuard,
      createFolderRouter(folderRouterOptions),
    );
  } else {
    app.use('/api/v1/folders', createFolderRouter({
      authenticate,
      ...folderRouterOptions,
    }));
  }

  const dashboard = express.Router();
  if (routeAuth) dashboard.use(routeAuth);
  if (useDefaultAuth) dashboard.use(defaultRequireCsrf);
  dashboard.get('/summary', async function getDashboardSummary(request, response) {
    if (!request.user?.id) return response.status(401).json({ code: 'UNAUTHENTICATED' });
    if (typeof repository?.getDashboardSummary !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }
    response.json(await repository.getDashboardSummary(request.user.id));
  });
  app.use('/api/v1/dashboard', dashboard);
  const rotationRepository = mysqlPool && !folderRepository
    ? createMysqlRotationRepository(mysqlPool, keyDirectory)
    : undefined;
  const rotationWork = keyDirectory && objectStorage ? rotationRepository : undefined;
  canReadRotationSources ??= rotationWork && mysqlRotationSourceCheck;
  const rotations = express.Router();
  if (routeAuth) rotations.use(routeAuth);
  if (useDefaultAuth) rotations.use(defaultRequireCsrf, adminFolderMutationGuard);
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
    defaultRequireCsrf ?? createAuthMiddleware({}).requireCsrf,
    adminFolderMutationGuard, validateRotationId,
    createRotationRetryHandler({ repository: rotationRepository, auditService: routerAuditSvc }));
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
    if (routerAuditSvc?.record) {
      await routerAuditSvc.record({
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
      repository: rotationWork, objectStorage, auditService: routerAuditSvc, uploadBudget, maxUploadBytes,
    }));
  }
  app.use('/api/v1/key-rotations', rotations);

  const operations = express.Router();
  if (routeAuth) operations.use(routeAuth);
  if (useDefaultAuth) operations.use(defaultRequireCsrf);
  operations.get('/:operationId', async function getOperation(request, response) {
    response.set('Cache-Control', 'no-store');
    if (!request.user?.id) return response.status(401).json({ code: 'UNAUTHENTICATED' });
    if (typeof repository?.findDeletionOperationForUser !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }
    const operation = await repository.findDeletionOperationForUser(request.user.id, request.params.operationId);
    if (!operation) return response.status(404).json({ code: 'OPERATION_NOT_FOUND' });
    response.json(operation);
  });
  app.use('/api/v1/operations', operations);

  if (activeAuditSvc) {
    app.use('/api/v1/audit-events', createAuditRouter({
      auditService: activeAuditSvc,
      folderRepository: repository,
      authenticate: routeAuth,
    }));
  }

  if (activeUserSvc) {
    const departments = express.Router();
    if (routeAuth) departments.use(routeAuth);
    departments.get('/', async function listDepartments(request, response) {
      response.set('Cache-Control', 'no-store');
      if (!request.user?.id) return response.status(401).json({ code: 'UNAUTHENTICATED' });
      response.status(200).json(await activeUserSvc.listDepartments());
    });
    app.use('/api/v1/departments', departments);
  }

  app.get('/health/ready', async (_request, response) => {
    if (!mysqlPool) return response.status(200).json({ status: 'ok', mode: 'in-memory' });
    try {
      await mysqlPool.query('SELECT 1');
      return response.status(200).json({ status: 'ok' });
    } catch {
      return response.status(503).json({ code: 'SERVICE_UNAVAILABLE' });
    }
  });

  app.use((error, _request, response, next) => {
    if (response.headersSent) return next(error);
    if (error?.type === 'entity.parse.failed') {
      return response.status(400).json({ code: 'INVALID_JSON' });
    }
    if (error?.type === 'entity.too.large') {
      return response.status(413).json({ code: 'PAYLOAD_TOO_LARGE' });
    }
    if (Number.isInteger(error?.status) && typeof error?.code === 'string') {
      return response.status(error.status).json({ code: error.code, message: error.message });
    }
    console.error(error);
    response.status(500).json({ code: 'INTERNAL_ERROR' });
  });

  return app;
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  createApp().listen(port, () => {
    console.log(`Backend running at http://localhost:${port}`);
  });
}

module.exports = { createApp };
