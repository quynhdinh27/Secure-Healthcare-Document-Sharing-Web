const { createSigningCertificateAuthority } = require('./certificates/signing-certificates');
const { createMysqlSigningCertificates } = require('./certificates/mysql-signing-certificates');
const { createKeysRouter } = require('./keys/keys-router');
const { createMysqlKeyDirectory } = require('./keys/mysql-key-directory');
const { createMysqlKeyEnrollmentRepository } = require('./keys/mysql-key-enrollment-repository');
const { createFolderPolicyVerifiers } = require('./policy/folder-policy-signatures');
const { mountRotationRoutes } = require('./rotations/mount-rotation-routes');
const { queueMysqlFolderRotation } = require('./rotations/mysql-folder-rotation-queue');
const { createMysqlRotationRepository } = require('./rotations/mysql-rotation-repository');

module.exports = {
  createFolderPolicyVerifiers,
  createKeysRouter,
  createMysqlKeyDirectory,
  createMysqlSigningCertificates,
  createSigningCertificateAuthority,
  createMysqlKeyEnrollmentRepository,
  createMysqlRotationRepository,
  mountRotationRoutes,
  queueMysqlFolderRotation,
};
