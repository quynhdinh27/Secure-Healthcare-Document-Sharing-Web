const { roleListSql } = require('../access-policy');
const { effectiveRotationStatusSql } = require('./mysql-folder-rotation-queue');
const { isLatestRotationSql, rotationAwaitingOwnerSql } = require('./rotation-progress');
const { claimRotation, renewRotationLease } = require('./leases');

const rotationJobColumns = `
  j.rotation_id AS rotationId, j.folder_id AS folderId,
  j.policy_version AS policyVersion, j.action, ${effectiveRotationStatusSql} AS status,
  j.created_at AS createdAt, j.finished_at AS finishedAt
`;

const rotationJobMembership = `
  FROM Folder_Rotation_Job AS j
  INNER JOIN Folder_Membership AS m ON m.folder_id = j.folder_id
`;

const isCurrentRotationSql = `
  j.policy_version = (SELECT MAX(p.policy_version) FROM Folder_Policy AS p WHERE p.folder_id = j.folder_id)
  AND ${isLatestRotationSql}
  AND NOT EXISTS (SELECT 1 FROM Folder_Deletion_Operation AS op WHERE op.folder_id = j.folder_id)
`;
const rotationCanRetrySql = `CASE WHEN j.status = 'FAILED' AND m.role IN (${roleListSql('retryRotation')}) THEN
  ${isCurrentRotationSql}
ELSE 0 END`;

function createRotationJobs(pool, runFolderTransaction) {
  return {
    async findRotationForUser(userId, rotationId, { includeProgress = false } = {}) {
      const [[job]] = await pool.execute(`
        SELECT ${rotationJobColumns}, j.generation,
               ${rotationCanRetrySql} AS canRetry, (${isCurrentRotationSql}) AS isCurrent,
               j.executor_id = m.user_id AS isExecutor,
               j.lease_expires_at > UTC_TIMESTAMP(3) AS leaseActive
        ${rotationJobMembership}
        WHERE j.rotation_id = ? AND m.user_id = ?
          AND m.status = 'ACTIVE' AND m.role IN (${roleListSql('prepareRotation')})
      `, [rotationId, userId]);
      if (!job) return null;
      const { isExecutor, leaseActive, generation, canRetry, isCurrent, ...details } = job;
      if (details.status === 'FAILED') details.canRetry = Number(canRetry) === 1;
      if (!includeProgress) return details;
      const canClaim = Number(isCurrent) === 1 && (['PENDING', 'WAITING_FOR_CLIENT'].includes(details.status)
        || (details.status === 'IN_PROGRESS' && (!Number(leaseActive) || Number(isExecutor) === 1)));
      return { ...details, generation, canClaim };
    },

    async listRotationsForUser(userId, page) {
      const pageSize = 50;
      const [jobs] = await pool.query(`
        SELECT ${rotationJobColumns},
               ${rotationAwaitingOwnerSql} AS awaitingOwner,
               ${rotationCanRetrySql} AS canRetry,
               CASE WHEN (${isCurrentRotationSql}) AND ((${effectiveRotationStatusSql}) IN ('PENDING', 'WAITING_FOR_CLIENT')
                      OR (j.status = 'IN_PROGRESS' AND
                          (j.executor_id = m.user_id OR j.lease_expires_at IS NULL
                           OR j.lease_expires_at <= UTC_TIMESTAMP(3))))
                    THEN 1 ELSE 0 END AS canAttemptClaim
        ${rotationJobMembership}
        WHERE m.user_id = ? AND m.status = 'ACTIVE' AND m.role IN (${roleListSql('prepareRotation')})
        ORDER BY j.created_at DESC, j.rotation_id DESC
        LIMIT ? OFFSET ?
      `, [userId, pageSize + 1, (page - 1) * pageSize]);
      return {
        rotations: jobs.slice(0, pageSize).map(({ canAttemptClaim, awaitingOwner, canRetry, ...job }) => ({
          ...job,
          status: Number(awaitingOwner) === 1 ? 'WAITING_FOR_OWNER' : job.status,
          canClaim: Number(awaitingOwner) !== 1 && Number(canAttemptClaim) === 1 ? null : false,
          ...(job.status === 'FAILED' && { canRetry: Number(canRetry) === 1 }),
        })),
        nextPage: jobs.length > pageSize ? page + 1 : null,
      };
    },

    async listAllRotationsForAdmin(page = 1) {
      const pageSize = 50;
      const [jobs] = await pool.query(`
        SELECT j.rotation_id AS rotationId,
               j.folder_id AS folderId,
               j.policy_version AS policyVersion,
               j.action,
               ${effectiveRotationStatusSql} AS status,
               ${rotationAwaitingOwnerSql} AS awaitingOwner,
               j.generation,
               u.full_name AS claimedByName,
               j.created_at AS createdAt,
               j.updated_at AS updatedAt,
               j.finished_at AS finishedAt,
               (SELECT COUNT(*) FROM Document_Version AS dv
                INNER JOIN Document AS d ON d.document_id = dv.document_id
                WHERE d.folder_id = j.folder_id) AS liveTotal,
               (SELECT COUNT(DISTINCT cr.version_id) FROM Crypto_Revision AS cr
                WHERE cr.rotation_id = j.rotation_id
                  AND cr.rotation_generation = j.generation
                  AND cr.status IN ('STAGED', 'ACTIVE')) AS done,
               0 AS failed
        FROM Folder_Rotation_Job AS j
        LEFT JOIN \`User\` AS u ON u.user_id = j.executor_id
        ORDER BY j.created_at DESC, j.rotation_id DESC
        LIMIT ? OFFSET ?
      `, [pageSize + 1, (page - 1) * pageSize]);
      return {
        rotations: jobs.slice(0, pageSize).map(({ awaitingOwner, liveTotal, total, done, failed, ...job }) => {
          const status = Number(awaitingOwner) === 1 ? 'WAITING_FOR_OWNER' : job.status;
          const doneCount = Number(done ?? 0);
          // R2-14: Completed jobs report job-scoped revision counts so later uploads never mutate historical totals.
          const rawLiveTotal = liveTotal ?? total;
          const totalCount = status === 'COMPLETED'
            ? doneCount
            : (rawLiveTotal == null ? null : Math.max(Number(rawLiveTotal), doneCount));
          const failedCount = Number(failed ?? 0);
          return {
            rotationId: job.rotationId,
            keySessionId: job.rotationId,
            folderCode: job.folderId ? `FL-${String(job.folderId).slice(0, 8).toUpperCase()}` : null,
            policyVersion: job.policyVersion,
            action: job.action,
            reason: job.action,
            status,
            generation: job.generation,
            claimedByName: job.claimedByName ?? null,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
            completedAt: job.finishedAt ?? null,
            finishedAt: job.finishedAt ?? null,
            total: totalCount,
            done: doneCount,
            failed: failedCount,
          };
        }),
        nextPage: jobs.length > pageSize ? page + 1 : null,
      };
    },

    claimRotationForUser(userId, rotationId, canReadRotationSources) {
      return runFolderTransaction((connection) => claimRotation(connection, userId, rotationId, canReadRotationSources));
    },

    renewRotationLeaseForUser(userId, rotationId, generation, canReadRotationSources) {
      return runFolderTransaction(
        (connection) => renewRotationLease(connection, userId, rotationId, generation, canReadRotationSources),
      );
    },
  };
}

module.exports = { createRotationJobs };
