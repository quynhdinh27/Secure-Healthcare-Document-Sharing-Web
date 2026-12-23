const { randomUUID } = require('node:crypto');
const { rolePredicateSql, hasFolderPermission } = require('../kmdm/folder-access');
const { createPolicyContext, commitMemberChange } = require('../kmdm/folder-membership-changes');
const { createSessionCoordinator, folderCryptoState, isFolderReady } = require('../kmdm/session-coordinator');
const { createRotationJobs } = require('../kmdm/rotations/jobs');
const { cancelMysqlFolderRotations, effectiveRotationStatusSql } = require('../kmdm/rotations/mysql-folder-rotation-queue');
const { rotationAwaitingOwnerSql, latestRotationIdSql } = require('../kmdm/rotations/rotation-progress');

const memberFoldersQuery = `
  SELECT f.folder_id AS folderId, f.folder_name AS name, f.patient_ref AS patientRef,
         f.episode_ref AS treatmentReference, f.updated_at AS updatedAt, f.description, m.role, m.status
  FROM Treatment_Folder AS f
  INNER JOIN Folder_Membership AS m ON m.folder_id = f.folder_id
  WHERE m.user_id = ? AND m.status = 'ACTIVE'
`;

function toEntry({ role, status, ...folder }) {
  return { folder, membership: { role, status } };
}

function folderCryptoQuery(folderQuery) {
  return `
    SELECT detail.*, ${effectiveRotationStatusSql} AS rotationStatus,
           COALESCE(j.lease_expires_at <= UTC_TIMESTAMP(3), 1) AS leaseExpired,
           ${rotationAwaitingOwnerSql} AS awaitingOwner,
           EXISTS (SELECT 1 FROM Folder_Deletion_Operation AS op WHERE op.folder_id = detail.folderId) AS deleting
    FROM (
      SELECT folder.*,
             (SELECT MAX(p.policy_version) FROM Folder_Policy AS p
              WHERE p.folder_id = folder.folderId) AS policyVersion,
             (SELECT COUNT(DISTINCT fm_all.user_id) FROM Folder_Membership AS fm_all
              WHERE fm_all.folder_id = folder.folderId AND fm_all.status = 'ACTIVE') AS memberCount
      FROM (${folderQuery}) AS folder
    ) AS detail
    LEFT JOIN Folder_Rotation_Job AS j
      ON j.rotation_id = ${latestRotationIdSql('detail.folderId', 'detail.policyVersion')}
  `;
}

function toCryptoEntry({ rotationStatus, leaseExpired, awaitingOwner, memberCount, deleting, ...folder }) {
  const entry = toEntry({
    ...folder,
    ...(memberCount != null ? { memberCount: Number(memberCount) } : {}),
    cryptoState: folder.policyVersion !== undefined && !(Number(folder.policyVersion) > 0)
      ? 'FAILED' : folderCryptoState(rotationStatus, leaseExpired, awaitingOwner),
  });
  entry.readyForUpload = isFolderReady({ policyVersion: folder.policyVersion, rotationStatus, deleting });
  return entry;
}

async function beginFolderDeletion(connection, ownerId, folderId) {
  const [[folder]] = await connection.execute(
    'SELECT folder_id FROM Treatment_Folder WHERE folder_id = ? FOR UPDATE', [folderId],
  );
  if (!folder) return { code: 'FORBIDDEN' };

  const [[previous]] = await connection.execute(`
    SELECT operation_id AS operationId, status
    FROM Folder_Deletion_Operation WHERE folder_id = ? AND requested_by = ? FOR UPDATE
  `, [folderId, ownerId]);
  if (previous) return previous;

  const [[owner]] = await connection.execute(`
    SELECT membership_id FROM Folder_Membership
    WHERE folder_id = ? AND user_id = ? AND role ${rolePredicateSql('deleteFolder')} AND status = 'ACTIVE'
    FOR UPDATE
  `, [folderId, ownerId]);
  if (!owner) return { code: 'FORBIDDEN' };

  const operationId = randomUUID();
  await connection.execute(`
    INSERT INTO Folder_Deletion_Operation (operation_id, folder_id, requested_by)
    VALUES (?, ?, ?)
  `, [operationId, folderId, ownerId]);
  await connection.execute(`
    UPDATE Folder_Membership
    SET status = 'REVOKED', revoked_by = ?, revoked_at = CURRENT_TIMESTAMP
    WHERE folder_id = ? AND status = 'ACTIVE'
  `, [ownerId, folderId]);
  await cancelMysqlFolderRotations(connection, folderId);
  return { operationId, status: 'PENDING' };
}

function createMysqlFolderRepository(pool) {
  const findFolderQuery = memberFoldersQuery + ' AND f.folder_id = ?';

  async function runFolderTransaction(operation) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const result = await operation(connection);
      if (result.code) await connection.rollback();
      else await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async function updateForUser(userId, folderId, { name, description }, allowedRoles) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      // Lock the folder and active membership until the authorized write finishes.
      const [[row]] = await connection.execute(findFolderQuery + ' FOR UPDATE', [userId, folderId]);
      if (!hasFolderPermission(row, 'renameFolder') || !allowedRoles.includes(row.role)) {
        await connection.rollback();
        return null;
      }

      const columns = [];
      const values = [];
      if (name !== undefined && row.name !== name) {
        columns.push('folder_name = ?');
        values.push(name);
      }
      if (description !== undefined && row.description !== description) {
        columns.push('description = ?');
        values.push(description);
      }
      if (columns.length) {
        await connection.execute(
          'UPDATE Treatment_Folder SET ' + columns.join(', ') + ', updated_at = CURRENT_TIMESTAMP WHERE folder_id = ?',
          [...values, folderId],
        );
      }
      const [[updated]] = await connection.execute(findFolderQuery, [userId, folderId]);
      const result = toEntry(updated);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  return {
    ...createSessionCoordinator(pool),
    ...createRotationJobs(pool, runFolderTransaction),

    deleteForOwner(ownerId, folderId) {
      return runFolderTransaction((connection) => beginFolderDeletion(connection, ownerId, folderId));
    },

    async findDeletionOperationForUser(userId, operationId) {
      const [[operation]] = await pool.execute(`
        SELECT operation_id AS operationId, folder_id AS folderId, status, created_at AS createdAt,
               COALESCE(updated_at, created_at) AS updatedAt, attempt_count AS attemptCount, next_retry_at AS nextRetryAt
        FROM Folder_Deletion_Operation WHERE operation_id = ? AND requested_by = ?
      `, [operationId, userId]);
      return operation ?? null;
    },

    applyMemberChange(input) {
      return runFolderTransaction((connection) => commitMemberChange(connection, input));
    },

    createPolicyContext(ownerId, folderId, action, target) {
      return runFolderTransaction((connection) => createPolicyContext(connection, ownerId, folderId, action, target));
    },

    async createForOwner({ folder, ownerId, signedPolicy, verifyInitialFolderPolicy, description = null }) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        // The verifier checks the active signing key and binds policy version 1
        // to this folder, this owner and the initial owner-only membership.
        const verified = await verifyInitialFolderPolicy({ connection, folder, ownerId, signedPolicy, policyVersion: 1 });
        if (verified !== true) {
          await connection.rollback();
          return { code: 'INVALID_SIGNATURE' };
        }

        try {
          await connection.execute(
            'INSERT INTO Treatment_Folder (folder_id, folder_name, patient_ref, episode_ref, description) VALUES (?, ?, ?, ?, ?)',
            [folder.folderId, folder.name, folder.patientRef, folder.treatmentReference, description],
          );
        } catch (error) {
          if (error.code !== 'ER_DUP_ENTRY') throw error;
          await connection.rollback();
          return { code: 'FOLDER_ALREADY_EXISTS' };
        }
        await connection.execute(
          "INSERT INTO Folder_Membership (folder_id, user_id, role, granted_by) VALUES (?, ?, 'OWNER', ?)",
          [folder.folderId, ownerId, ownerId],
        );
        await connection.execute(
          'INSERT INTO Folder_Policy (folder_id, policy_version, signed_policy) VALUES (?, 1, ?)',
          [folder.folderId, JSON.stringify(signedPolicy)],
        );
        const [[row]] = await connection.execute(findFolderQuery, [ownerId, folder.folderId]);
        const entry = toEntry(row);
        await connection.commit();
        return { folder: { ...entry.folder, role: entry.membership.role, policyVersion: 1 } };
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    },

    async listForUser(userId) {
      const [rows] = await pool.execute(
        folderCryptoQuery(memberFoldersQuery) + ' ORDER BY detail.updatedAt DESC, detail.folderId',
        [userId],
      );
      return rows.map(toCryptoEntry);
    },

    async findForUser(userId, folderId) {
      const [[row]] = await pool.execute(folderCryptoQuery(findFolderQuery), [userId, folderId]);
      return row ? toCryptoEntry(row) : null;
    },

    async listMembersForUser(userId, folderId) {
      const [members] = await pool.execute(`
        SELECT CAST(member.membership_id AS CHAR) AS membershipId,
               CAST(member.user_id AS CHAR) AS userId,
               member.role,
               member.status,
               u.full_name AS fullName,
               u.email
        FROM Folder_Membership AS member
        LEFT JOIN \`User\` AS u ON u.user_id = member.user_id
        WHERE member.folder_id = ? AND member.status = 'ACTIVE'
          AND EXISTS (
            SELECT 1 FROM Folder_Membership AS requester
            WHERE requester.folder_id = member.folder_id
              AND requester.user_id = ? AND requester.status = 'ACTIVE' AND requester.role ${rolePredicateSql('read')}
          )
        ORDER BY member.membership_id
      `, [folderId, userId]);
      return members.length ? members : null;
    },

    async getDashboardSummary(userId) {
      const [rows] = await pool.execute(`
        WITH visible_folders AS (${memberFoldersQuery}),
        counts AS (
          SELECT f.folderId, f.name, f.patientRef, f.treatmentReference, f.updatedAt, f.role,
                 COUNT(d.document_id) AS documentCount,
                 (SELECT COUNT(DISTINCT fm_all.user_id) FROM Folder_Membership AS fm_all
                  WHERE fm_all.folder_id = f.folderId AND fm_all.status = 'ACTIVE') AS memberCount
          FROM visible_folders AS f
          LEFT JOIN Document AS d ON d.folder_id = f.folderId
          GROUP BY f.folderId, f.name, f.patientRef, f.treatmentReference, f.updatedAt, f.role
        )
        SELECT counts.*, COUNT(*) OVER () AS totalFolders,
               SUM(documentCount) OVER () AS totalDocuments,
               SUM(CASE WHEN role = 'OWNER' THEN 1 ELSE 0 END) OVER () AS ownedCount,
               SUM(CASE WHEN role = 'EDITOR' THEN 1 ELSE 0 END) OVER () AS editorCount,
               SUM(CASE WHEN role = 'VIEWER' THEN 1 ELSE 0 END) OVER () AS viewerCount
        FROM counts
        ORDER BY updatedAt DESC, folderId
        LIMIT 5
      `, [userId]);

      const [docRows] = await pool.execute(`
        SELECT d.document_id AS documentId,
               d.folder_id AS folderId,
               f.folder_name AS folderName,
               f.patient_ref AS patientRef,
               f.episode_ref AS treatmentReference,
               d.document_name AS documentName,
               d.category,
               dv.version_number AS currentVersionNumber,
               COALESCE(u_ver.full_name, u_orig.full_name) AS uploadedByName,
               d.updated_at AS updatedAt
        FROM Document AS d
        INNER JOIN Treatment_Folder AS f ON f.folder_id = d.folder_id
        INNER JOIN Folder_Membership AS m
          ON m.folder_id = d.folder_id AND m.user_id = ? AND m.status = 'ACTIVE'
        LEFT JOIN Document_Version AS dv ON dv.version_id = d.current_version_id
        LEFT JOIN \`User\` AS u_ver ON u_ver.user_id = dv.created_by
        LEFT JOIN \`User\` AS u_orig ON u_orig.user_id = d.original_uploader_id
        WHERE NOT EXISTS (
          SELECT 1 FROM Folder_Deletion_Operation AS op WHERE op.folder_id = d.folder_id
        )
        ORDER BY d.updated_at DESC, d.document_id DESC
        LIMIT 6
      `, [userId]);

      return {
        folderCount: Number(rows[0]?.totalFolders ?? 0),
        documentCount: Number(rows[0]?.totalDocuments ?? 0),
        ownedCount: Number(rows[0]?.ownedCount ?? 0),
        editorCount: Number(rows[0]?.editorCount ?? 0),
        viewerCount: Number(rows[0]?.viewerCount ?? 0),
        recentFolders: rows.map(({
          totalFolders, totalDocuments, ownedCount, editorCount, viewerCount, documentCount, memberCount, ...folder
        }) => ({
          ...folder,
          documentCount: Number(documentCount),
          ...(memberCount != null ? { memberCount: Number(memberCount) } : {}),
        })),
        recentDocuments: docRows.map((doc) => ({
          documentId: doc.documentId,
          folderId: doc.folderId,
          folderName: doc.folderName,
          folderCode: doc.folderId ? String(doc.folderId).slice(0, 8) : null,
          patientRef: doc.patientRef ?? null,
          treatmentReference: doc.treatmentReference ?? null,
          documentName: doc.documentName,
          category: doc.category,
          currentVersionNumber: doc.currentVersionNumber == null ? 1 : Number(doc.currentVersionNumber),
          uploadedByName: doc.uploadedByName ?? null,
          updatedAt: doc.updatedAt,
        })),
      };
    },

    renameForUser(userId, folderId, name, allowedRoles) {
      return updateForUser(userId, folderId, { name }, allowedRoles);
    },

    updateForUser,
  };
}

module.exports = { createMysqlFolderRepository };
