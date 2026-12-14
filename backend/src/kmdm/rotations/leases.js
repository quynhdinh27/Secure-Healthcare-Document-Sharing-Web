const { roleListSql } = require('../access-policy');
const { missingEncryptionKeySql } = require('./mysql-folder-rotation-queue');
const { isFullyStaged, readStagedCounts, stagedKeysAreCurrent } = require('./rotation-progress');

async function lockRotationForUser(connection, userId, rotationId) {
  const [[location]] = await connection.execute(
    'SELECT folder_id AS folderId FROM Folder_Rotation_Job WHERE rotation_id = ?', [rotationId],
  );
  if (!location) return null;

  // Use the same lock order as membership changes and job cancellation.
  await connection.execute('SELECT folder_id FROM Treatment_Folder WHERE folder_id = ? FOR UPDATE', [location.folderId]);
  const [[job]] = await connection.execute(`
    SELECT j.folder_id AS folderId, j.policy_version AS policyVersion, j.status, j.generation, m.role,
           CAST(j.executor_id AS CHAR) AS executorId,
           j.lease_expires_at > UTC_TIMESTAMP(3) AS leaseActive,
           DATE_FORMAT(j.lease_expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS leaseExpiresAt
    FROM Folder_Rotation_Job AS j
    INNER JOIN Folder_Membership AS m ON m.folder_id = j.folder_id
    WHERE j.rotation_id = ? AND m.user_id = ?
      AND m.status = 'ACTIVE' AND m.role IN (${roleListSql('prepareRotation')})
    FOR UPDATE
  `, [rotationId, userId]);
  return job ?? null;
}

async function readRotationLease(connection, rotationId) {
  const [[lease]] = await connection.execute(`
    SELECT generation, DATE_FORMAT(lease_expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS leaseExpiresAt
    FROM Folder_Rotation_Job WHERE rotation_id = ? FOR UPDATE
  `, [rotationId]);
  return { rotationId, ...lease, status: 'IN_PROGRESS' };
}

async function claimRotation(connection, userId, rotationId, canReadRotationSources) {
  const job = await lockRotationForUser(connection, userId, rotationId);
  if (!job) return { code: 'ROTATION_NOT_FOUND' };
  if (job.status === 'WAITING_FOR_KEY') {
    const [[{ missingKey }]] = await connection.execute(`
      SELECT ${missingEncryptionKeySql('?')} AS missingKey
    `, [job.folderId]);
    if (Number(missingKey) === 1) return { code: 'ROTATION_NOT_CLAIMABLE' };
  } else if (!['PENDING', 'WAITING_FOR_CLIENT', 'IN_PROGRESS'].includes(job.status)) {
    return { code: 'ROTATION_NOT_CLAIMABLE' };
  }

  const leaseActive = job.status === 'IN_PROGRESS' && Number(job.leaseActive) === 1;
  if (leaseActive && job.executorId !== String(userId)) return { code: 'ROTATION_ALREADY_CLAIMED' };
  const preparation = { rotationId, ...job };
  const counts = job.status === 'IN_PROGRESS' ? await readStagedCounts(connection, preparation) : null;
  const stagedCurrent = !counts?.done || await stagedKeysAreCurrent(connection, preparation);
  if (counts && isFullyStaged(counts) && stagedCurrent) {
    return { code: 'ROTATION_AWAITING_OWNER' };
  }

  // The source checker performs server-side checks using current reads on this connection.
  if (await canReadRotationSources({ connection, userId, rotationId, folderId: job.folderId, policyVersion: job.policyVersion }) !== true) {
    return { code: 'ROTATION_SOURCE_UNAVAILABLE' };
  }

  if (leaseActive && stagedCurrent) {
    const out = { rotationId, generation: job.generation, leaseExpiresAt: job.leaseExpiresAt, status: 'IN_PROGRESS' };
    Object.defineProperty(out, '_audit', { value: { folderId: job.folderId }, enumerable: false });
    return out;
  }

  await connection.execute(`
    UPDATE Folder_Rotation_Job
    SET status = 'IN_PROGRESS', executor_id = ?, generation = generation + 1,
        lease_expires_at = UTC_TIMESTAMP(3) + INTERVAL 5 MINUTE
    WHERE rotation_id = ?
  `, [userId, rotationId]);
  const out = await readRotationLease(connection, rotationId);
  Object.defineProperty(out, '_audit', { value: { folderId: job.folderId }, enumerable: false });
  return out;
}

async function renewRotationLease(connection, userId, rotationId, generation, canReadRotationSources) {
  const job = await lockRotationForUser(connection, userId, rotationId);
  if (!job) return { code: 'ROTATION_NOT_FOUND' };
  if (job.status !== 'IN_PROGRESS' || job.executorId !== String(userId)
      || job.generation !== generation || Number(job.leaseActive) !== 1) {
    return { code: 'LEASE_EXPIRED' };
  }

  if (await canReadRotationSources({ connection, userId, rotationId, folderId: job.folderId, policyVersion: job.policyVersion }) !== true) {
    return { code: 'ROTATION_SOURCE_UNAVAILABLE' };
  }

  const [result] = await connection.execute(`
    UPDATE Folder_Rotation_Job
    SET lease_expires_at = UTC_TIMESTAMP(3) + INTERVAL 5 MINUTE
    WHERE rotation_id = ? AND lease_expires_at > UTC_TIMESTAMP(3)
  `, [rotationId]);
  if (result.affectedRows !== 1) return { code: 'LEASE_EXPIRED' };
  return readRotationLease(connection, rotationId);
}

module.exports = { lockRotationForUser, claimRotation, renewRotationLease };
