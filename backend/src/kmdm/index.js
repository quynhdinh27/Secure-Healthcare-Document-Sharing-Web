const { createSigningCertificateAuthority } = require('./certificates/signing-certificates');
const { createMysqlSigningCertificates } = require('./certificates/mysql-signing-certificates');
const { createMysqlRotationRepository } = require('./rotations/mysql-rotation-repository');
const { createActiveStaffGuard } = require('./folder-access');
const { createFolderPolicyVerifiers } = require('./verify-folder-policy');
const { createKeysRouter } = require('./registry/keys-router');
const { createMysqlKeyDirectory } = require('./registry/mysql-key-directory');
const { createMysqlKeyEnrollmentRepository } = require('./registry/mysql-key-enrollment-repository');
const { queueMysqlFolderRotation } = require('./rotations/mysql-folder-rotation-queue');
const { mountRotationRoutes } = require('./rotations/mount-rotation-routes');

// Compose the server-side Key Management & Distribution Module once per app.
// Folder/document writes call KMDM on their own transaction connection.
function createKmdm({
  mysqlPool, keyDirectory, keyEnrollmentRepository, folderPolicyKeys,
  requireSigningCertificate, signingCertificateAuthority,
  verifyInitialFolderPolicy, verifyFolderPolicy, queueFolderRotation, canReadRotationSources,
  useMysqlFolders, useDefaultAuth, requireExplicitStatus, auditService,
}) {
  const directory = folderPolicyKeys ?? keyDirectory ?? (mysqlPool && createMysqlKeyDirectory());
  const enrollment = keyEnrollmentRepository ?? (mysqlPool && createMysqlKeyEnrollmentRepository(mysqlPool));
  const verifiers = typeof directory?.lookupActiveSigningKey === 'function'
    && typeof directory?.canReceiveFolderKeys === 'function'
    ? createFolderPolicyVerifiers(directory, { requireSigningCertificate, signingCertificateAuthority })
    : {};
  const activeStaffGuard = createActiveStaffGuard({ requireExplicitType: useDefaultAuth, requireExplicitStatus });

  return {
    activeStaffGuard,
    folderPolicy: {
      verifyInitialFolderPolicy: verifyInitialFolderPolicy ?? verifiers.verifyInitialFolderPolicy,
      verifyFolderPolicy: verifyFolderPolicy ?? verifiers.verifyFolderPolicy,
      queueFolderRotation: queueFolderRotation ?? (useMysqlFolders ? queueMysqlFolderRotation : undefined),
      listOwnerSigningKeys: mysqlPool && typeof directory?.listSigningKeysForUser === 'function'
        ? (ownerId) => directory.listSigningKeysForUser(mysqlPool, ownerId)
        : null,
    },
    mountRegistry(app, authenticate, requireCsrf, verifyReauth) {
      if (!enrollment) return;
      app.use('/api/v1/users/me/keys', authenticate, requireCsrf, createKeysRouter({
        repository: enrollment, verifyReauth, auditService,
      }));
    },
    mountRotations(app, options) {
      mountRotationRoutes(app, {
        ...options, mysqlPool, useMysqlFolders, keyDirectory, canReadRotationSources,
        useDefaultAuth, activeStaffGuard, auditService,
      });
    },
  };
}

module.exports = {
  createKmdm, createFolderPolicyVerifiers, createKeysRouter, createMysqlKeyDirectory,
  createMysqlSigningCertificates, createSigningCertificateAuthority, createMysqlKeyEnrollmentRepository,
  createMysqlRotationRepository, mountRotationRoutes, queueMysqlFolderRotation,
};
