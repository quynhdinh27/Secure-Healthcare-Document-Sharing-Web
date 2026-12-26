const { roleListSql } = require('./folder-access');
const { effectiveRotationStatusSql } = require('./rotations/mysql-folder-rotation-queue');
const { rotationAwaitingOwnerSql } = require('./rotations/rotation-progress');

function folderCryptoState(rotationStatus, leaseExpired, awaitingOwner) {
  switch (rotationStatus) {
    case 'PENDING':
      return 'ROTATING';
    case 'IN_PROGRESS':
      if (Number(awaitingOwner) === 1) return 'WAITING_FOR_OWNER';
      return Number(leaseExpired) === 1 ? 'WAITING_FOR_CLIENT' : 'ROTATING';
    case 'WAITING_FOR_CLIENT':
    case 'WAITING_FOR_KEY':
    case 'WAITING_FOR_OWNER':
    case 'FAILED':
    case 'CANCELLED':
      return rotationStatus;
    case null:
    case undefined:
    case 'COMPLETED':
      return 'READY';
    default:
      return 'FAILED';
  }
}

async function readFolderState(executor, folderId) {
  const [[row]] = await executor.execute(`
    SELECT p.policyVersion,
           (SELECT j.status FROM Folder_Rotation_Job AS j
            WHERE j.folder_id = ? AND j.policy_version = p.policyVersion
            ORDER BY j.created_at DESC, j.rotation_id DESC LIMIT 1) AS rotationStatus,
           EXISTS (SELECT 1 FROM Folder_Deletion_Operation AS o WHERE o.folder_id = ?) AS deleting
    FROM (SELECT MAX(policy_version) AS policyVersion FROM Folder_Policy WHERE folder_id = ?) AS p
  `, [folderId, folderId, folderId]);
  const policyVersion = Number(row?.policyVersion ?? 0);
  return { policyVersion, ready: isFolderReady(row) };
}

function isFolderReady(row) {
  return Number(row?.policyVersion ?? 0) > 0 && Number(row?.deleting ?? 1) === 0
    && folderCryptoState(row?.rotationStatus) === 'READY';
}

function createSessionCoordinator(pool) {
  return {
    async listKeySessionsForUser(userId, folderId, { current = false } = {}) {
      const action = current ? 'read' : 'viewKeySessionHistory';
      const [rows] = await pool.execute(`
        SELECT p.folder_id AS folderId, p.policy_version AS policyVersion,
               j.rotation_id AS rotationId, j.action, ${effectiveRotationStatusSql} AS rotationStatus,
               p.created_at AS policyCreatedAt,
               COALESCE(j.updated_at, j.finished_at, j.created_at, p.created_at) AS updatedAt,
               COALESCE(j.lease_expires_at <= UTC_TIMESTAMP(3), 1) AS leaseExpired,
               ${rotationAwaitingOwnerSql} AS awaitingOwner
        FROM Folder_Policy AS p
        INNER JOIN Folder_Membership AS m ON m.folder_id = p.folder_id
          AND m.user_id = ? AND m.status = 'ACTIVE' AND m.role IN (${roleListSql(action)})
        LEFT JOIN Folder_Rotation_Job AS j ON j.folder_id = p.folder_id AND j.policy_version = p.policy_version
        WHERE p.folder_id = ?
          AND NOT EXISTS (SELECT 1 FROM Folder_Deletion_Operation AS o WHERE o.folder_id = p.folder_id)
        ORDER BY p.policy_version DESC, j.created_at DESC, j.rotation_id DESC
        ${current ? 'LIMIT 1' : ''}
      `, [userId, folderId]);
      if (!rows.length) return null;
      const initial = rows.find((row) => Number(row.policyVersion) === 1);
      if (!current && initial?.rotationId) {
        rows.push({ folderId, policyVersion: initial.policyVersion, rotationId: null, action: null, updatedAt: initial.policyCreatedAt });
      }
      return rows.map((row) => ({
        sessionId: row.rotationId ?? (Number(row.policyVersion) === 1 ? row.folderId : `${row.folderId}:${row.policyVersion}`),
        folderId: row.folderId,
        policyVersion: row.policyVersion,
        state: folderCryptoState(row.rotationStatus, row.leaseExpired, row.awaitingOwner),
        status: Number(row.awaitingOwner) === 1 ? 'WAITING_FOR_OWNER' : row.rotationStatus ?? 'COMPLETED',
        rotationId: row.rotationId,
        action: row.action,
        updatedAt: row.updatedAt,
      }));
    },

    async findPolicyForUser(userId, folderId, policyVersion) {
      const [[row]] = await pool.execute(`
        SELECT p.policy_version AS policyVersion, p.signed_policy AS signedPolicy,
               (
                 SELECT JSON_ARRAYAGG(CAST(disabled.user_id AS CHAR))
                 FROM Folder_Membership AS member
                 INNER JOIN \`User\` AS disabled ON disabled.user_id = member.user_id
                   AND disabled.account_status = 'DISABLED'
                 WHERE member.folder_id = m.folder_id AND member.status = 'ACTIVE'
               ) AS disabledRecipientUserIds
        FROM Folder_Membership AS m
        LEFT JOIN Folder_Policy AS p ON p.folder_id = m.folder_id AND p.policy_version = ?
        WHERE m.folder_id = ? AND m.user_id = ? AND m.status = 'ACTIVE' AND m.role IN (${roleListSql('read')})
      `, [policyVersion, folderId, userId]);
      if (!row) return { code: 'FORBIDDEN' };
      if (row.policyVersion === null) return { code: 'POLICY_NOT_FOUND' };

      const stored = typeof row.signedPolicy === 'string' ? JSON.parse(row.signedPolicy) : row.signedPolicy;
      // The Owner signs the key ID along with the change context. Reproduce
      // the signed fields exactly, including its absence on older policies.
      const signedPolicy = row.policyVersion === 1
        ? { payload: stored.payload, signature: stored.signature }
        : {
          context: stored.context,
          ownerSignature: stored.ownerSignature,
          ...(stored.signingKeyId !== undefined && { signingKeyId: stored.signingKeyId }),
        };
      const disabledRecipientUserIds = typeof row.disabledRecipientUserIds === 'string'
        ? JSON.parse(row.disabledRecipientUserIds) : row.disabledRecipientUserIds;
      return {
        folderId, policyVersion: row.policyVersion, signedPolicy,
        ...(disabledRecipientUserIds?.length && { disabledRecipientUserIds }),
      };
    },
  };
}

module.exports = { folderCryptoState, readFolderState, isFolderReady, createSessionCoordinator };
