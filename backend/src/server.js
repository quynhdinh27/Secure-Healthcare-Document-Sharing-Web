const express = require('express');
const { createKmdm } = require('./kmdm');
const { createFolderRouter } = require('./folders/folder-router');
const { createMysqlFolderRepository } = require('./folders/mysql-folder-repository');
const { executeFolderDeletion, startFolderDeletionSweeper } = require('./folders/folder-cleanup-worker');
const { createUploadBudget } = require('./upload-budget');
const { createTransferGate } = require('./transfer-gate');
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
const { createDevicesRouter } = require('./devices/devices-router');
const { createMysqlDeviceRepository } = require('./devices/mysql-device-repository');
const { createClinicalRouter } = require('./clinical/clinical-router');
const { createMysqlClinicalRepository } = require('./clinical/mysql-clinical-repository');
const { createInMemoryClinicalRepository } = require('./clinical/in-memory-clinical-repository');
const { createAdminAnalyticsRouter } = require('./admin/admin-analytics-router');

function createApp({
  authenticate,
  mysqlPool,
  folderRepository,
  folderPolicyKeys,
  requireSigningCertificate = Boolean(mysqlPool && !authenticate),
  signingCertificateAuthority,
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
  deviceRepository,
  clinicalRepository,
} = {}) {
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

      if (!mysqlPool && !authService) deviceRepository ??= sessionRepo;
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
    deviceRepository ??= mysqlPool && createMysqlDeviceRepository(mysqlPool);
    if (!authenticate && deviceRepository) {
      app.use('/api/v1/users/me/devices', defaultAuthenticate, defaultRequireCsrf, createDevicesRouter({
        repository: deviceRepository,
        verifyReauth: defaultVerifyFolderDeletionReauth,
        auditService: auditSvc,
        cookieSecure: resolvedCookieSecure,
      }));
    }
    app.use('/api/v1/users', createUsersRouter({
      userService: userSvc,
      authenticate: defaultAuthenticate,
    }));
    app.use('/api/v1/admin/users', createAdminUsersRouter({
      userService: userSvc,
      authenticate: defaultAuthenticate,
      requireAdmin: defaultRequireAdmin,
      requireCsrf: defaultRequireCsrf,
      verifyReauth: defaultVerifyFolderDeletionReauth,
    }));
  }

  const useDefaultAuth = !authenticate && authEnabled !== false;
  const routeAuth = authenticate ?? (useDefaultAuth ? defaultAuthenticate : undefined);
  const routerAuditSvc = (useDefaultAuth || auditService) ? activeAuditSvc : null;
  const folderReauthVerifier = authenticate
    ? verifyFolderDeletionReauth
    : (useDefaultAuth ? defaultVerifyFolderDeletionReauth : verifyFolderDeletionReauth);

  const repository = folderRepository ?? (mysqlPool && createMysqlFolderRepository(mysqlPool));
  const kmdm = createKmdm({
    mysqlPool, keyDirectory, keyEnrollmentRepository, folderPolicyKeys,
    requireSigningCertificate, signingCertificateAuthority,
    verifyInitialFolderPolicy, verifyFolderPolicy, queueFolderRotation, canReadRotationSources,
    useMysqlFolders: Boolean(mysqlPool && !folderRepository),
    useDefaultAuth, requireExplicitStatus: useDefaultAuth && !authService,
    auditService: routerAuditSvc,
  });
  if (useDefaultAuth) {
    kmdm.mountRegistry(app, defaultAuthenticate, defaultRequireCsrf, defaultVerifyFolderDeletionReauth);
  }
  const documents = documentRepository ?? (mysqlPool && keyDirectory
    ? createMysqlDocumentRepository(mysqlPool, { keyDirectory, uploadContextTtlSeconds })
    : undefined);
  const resolvedClinicalRepo = clinicalRepository ?? (mysqlPool
    ? createMysqlClinicalRepository(mysqlPool)
    : createInMemoryClinicalRepository({
      folderRepository: repository,
      documentRepository: documents,
      userService: activeUserSvc,
    }));

  const { activeStaffGuard } = kmdm;
  const uploadBudget = createUploadBudget({ maxConcurrentPerUser: 2 });
  const transferGate = createTransferGate();

  // Mounted before the folders router: its routes (/folders/:id/documents, ...)
  // would otherwise reach the folders router first.
  const documentAuth = useDefaultAuth
    ? [defaultAuthenticate, defaultRequireCsrf, activeStaffGuard]
    : (authenticate ? [authenticate, activeStaffGuard] : activeStaffGuard);
  app.use('/api/v1', createDocumentRouter({
    authenticate: documentAuth,
    documentRepository: documents,
    objectStorage,
    auditService: routerAuditSvc,
    clinicalRepository: resolvedClinicalRepo,
    uploadBudget,
    transferGate,
    maxUploadBytes,
  }));

  app.use('/api/v1', createClinicalRouter({
    authenticate: routeAuth,
    requireCsrf: useDefaultAuth ? defaultRequireCsrf : undefined,
    clinicalRepository: resolvedClinicalRepo,
    auditService: routerAuditSvc ?? activeAuditSvc,
    requireExplicitStaffType: useDefaultAuth,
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
  const folderRouterOptions = {
    folderRepository: repository,
    ...kmdm.folderPolicy,
    verifyFolderDeletionReauth: folderReauthVerifier,
    auditService: routerAuditSvc,
    clinicalRepository: resolvedClinicalRepo,
    onFolderDeletionQueued,
    maxUploadBytes,
  };
  if (useDefaultAuth) {
    app.use(
      '/api/v1/folders',
      defaultAuthenticate,
      defaultRequireCsrf,
      activeStaffGuard,
      createFolderRouter(folderRouterOptions),
    );
  } else {
    app.use(
      '/api/v1/folders',
      ...(authenticate ? [authenticate] : []),
      activeStaffGuard,
      createFolderRouter({
        ...folderRouterOptions,
      }),
    );
  }

  const dashboard = express.Router();
  if (routeAuth) dashboard.use(routeAuth);
  if (useDefaultAuth) dashboard.use(defaultRequireCsrf);
  dashboard.get('/summary', activeStaffGuard, async function getDashboardSummary(request, response) {
    response.set('Cache-Control', 'no-store');
    if (typeof repository?.getDashboardSummary !== 'function') {
      return response.status(503).json({ code: 'FOLDER_SERVICE_UNAVAILABLE' });
    }
    response.json(await repository.getDashboardSummary(request.user.id));
  });
  app.use('/api/v1/dashboard', dashboard);

  kmdm.mountRotations(app, {
    repository, routeAuth, defaultRequireCsrf, defaultRequireAdmin,
    verifyReauth: folderReauthVerifier,
    objectStorage, uploadBudget, transferGate, maxUploadBytes,
  });

  app.use('/api/v1/admin/analytics', createAdminAnalyticsRouter({
    authenticate: routeAuth,
    requireAdmin: useDefaultAuth ? defaultRequireAdmin : undefined,
    mysqlPool,
    userService: activeUserSvc,
    auditService: activeAuditSvc,
    folderRepository: repository,
  }));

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
