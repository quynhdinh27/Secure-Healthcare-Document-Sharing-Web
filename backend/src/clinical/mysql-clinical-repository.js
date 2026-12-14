const { canDeleteNote, hasFolderPermission } = require('../kmdm/access-policy');
const { randomUUID } = require('node:crypto');

function escapeLike(value) {
  return String(value).replace(/[!%_]/g, '!$&');
}

function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const str = String(value);
  return str.includes('T') ? str : str.replace(' ', 'T') + (str.endsWith('Z') ? '' : 'Z');
}

// R2-02: Normalize MEMBER_REVOKED notifications on output so even legacy stored rows
// never expose clinical folder names or folder/document identifiers.
function normalizeNotificationOutput(row) {
  const isRevoked = row.eventType === 'MEMBER_REVOKED';
  return {
    notificationId: row.notificationId,
    eventType: row.eventType,
    title: isRevoked ? 'Folder access revoked' : row.title,
    detail: isRevoked ? 'Your access to a treatment folder was revoked.' : (row.detail ?? null),
    folderId: isRevoked ? null : (row.folderId ?? null),
    documentId: isRevoked ? null : (row.documentId ?? null),
    actorUserId: row.actorUserId ?? null,
    actorName: row.actorName ?? null,
    isRead: Boolean(typeof row.isRead === 'boolean' ? row.isRead : Number(row.isRead)),
    readAt: toIso(row.readAt),
    createdAt: toIso(row.createdAt),
  };
}

const VISIBLE_NOTIFICATION_PREDICATE = `(
  n.folder_id IS NULL
  OR EXISTS (
    SELECT 1
    FROM Folder_Membership AS fm
    WHERE fm.folder_id = n.folder_id
      AND fm.user_id = n.recipient_user_id
      AND fm.status = 'ACTIVE'
  )
)`;

function createMysqlClinicalRepository(pool) {
  async function createNotification({
    recipientUserId,
    actorUserId = null,
    eventType,
    title,
    detail = null,
    folderId = null,
    documentId = null,
  }) {
    if (!recipientUserId || !eventType || !title) return null;
    const notificationId = randomUUID();
    await pool.execute(`
      INSERT INTO User_Notification
        (notification_id, recipient_user_id, actor_user_id, event_type, title, detail, folder_id, document_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      notificationId,
      String(recipientUserId),
      actorUserId == null ? null : String(actorUserId),
      String(eventType).slice(0, 64),
      String(title).slice(0, 255),
      detail == null ? null : String(detail).slice(0, 500),
      folderId ?? null,
      documentId ?? null,
    ]);
    return notificationId;
  }

  async function notifyFolderMembers({
    folderId,
    excludeUserId = null,
    actorUserId = null,
    eventType,
    title,
    detail = null,
    documentId = null,
  }) {
    if (!folderId) return;
    const [members] = await pool.execute(`
      SELECT CAST(m.user_id AS CHAR) AS userId
      FROM Folder_Membership AS m
      INNER JOIN \`User\` AS u
        ON u.user_id = m.user_id AND u.account_status = 'ACTIVE' AND u.account_type = 'STAFF'
      WHERE m.folder_id = ? AND m.status = 'ACTIVE'
    `, [folderId]);
    for (const member of members) {
      if (excludeUserId != null && String(member.userId) === String(excludeUserId)) continue;
      await createNotification({
        recipientUserId: member.userId,
        actorUserId,
        eventType,
        title,
        detail,
        folderId,
        documentId,
      });
    }
  }

  async function notifyMemberChange({
    folderId,
    actorUserId,
    actorName = null,
    action,
    membershipId = null,
    targetUserId = null,
    role = null,
  }) {
    if (!folderId || !action) return;
    // R2-08: Prefer targetUserId captured inside the commit transaction; only look up by membershipId if omitted.
    let recipientId = targetUserId == null ? null : String(targetUserId);
    if (!recipientId && action !== 'ADD_MEMBER' && membershipId != null) {
      const [[row]] = await pool.execute(`
        SELECT CAST(user_id AS CHAR) AS userId
        FROM Folder_Membership
        WHERE folder_id = ? AND membership_id = ?
      `, [folderId, membershipId]);
      recipientId = row?.userId ?? null;
    }
    if (!recipientId || String(recipientId) === String(actorUserId)) return;

    if (action === 'REVOKE_MEMBER') {
      // Generic account-level notification with zero clinical identifiers.
      await createNotification({
        recipientUserId: recipientId,
        actorUserId,
        eventType: 'MEMBER_REVOKED',
        title: 'Folder access revoked',
        detail: 'Your access to a treatment folder was revoked.',
        folderId: null,
        documentId: null,
      });
      return;
    }

    const [[folder]] = await pool.execute(
      'SELECT folder_name AS name FROM Treatment_Folder WHERE folder_id = ?',
      [folderId],
    );
    const folderName = folder?.name ?? 'treatment folder';
    const actor = actorName || 'A folder owner';
    const roleLabel = role ? role[0] + role.slice(1).toLowerCase() : null;

    let eventType = 'MEMBER_ADDED';
    let title = `Added to ${folderName}`;
    let detail = roleLabel ? `${actor} granted ${roleLabel} access.` : `${actor} granted you access.`;
    if (action === 'CHANGE_ROLE') {
      eventType = 'MEMBER_ROLE_CHANGED';
      title = `Permission updated in ${folderName}`;
      detail = roleLabel ? `${actor} changed your role to ${roleLabel}.` : `${actor} updated your role.`;
    }

    await createNotification({
      recipientUserId: recipientId,
      actorUserId,
      eventType,
      title,
      detail,
      folderId,
      documentId: null,
    });
  }

  return {
    auditsInternally: true,
    createNotification,
    notifyFolderMembers,
    notifyMemberChange,

    async globalSearch(userId, query, limit = 20) {
      const trimmed = String(query ?? '').trim();
      if (!trimmed) {
        return { query: '', folders: [], documents: [] };
      }
      const pattern = `%${escapeLike(trimmed.toLowerCase())}%`;
      const safeLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 20)));

      const [folders] = await pool.execute(`
        SELECT f.folder_id AS folderId,
               f.folder_name AS name,
               f.patient_ref AS patientRef,
               f.episode_ref AS treatmentReference,
               m.role,
               f.updated_at AS updatedAt
        FROM Treatment_Folder AS f
        INNER JOIN Folder_Membership AS m
          ON m.folder_id = f.folder_id AND m.user_id = ? AND m.status = 'ACTIVE'
        WHERE NOT EXISTS (
          SELECT 1 FROM Folder_Deletion_Operation AS op WHERE op.folder_id = f.folder_id
        )
          AND (
            LOWER(f.folder_name) LIKE ? ESCAPE '!'
            OR LOWER(f.patient_ref) LIKE ? ESCAPE '!'
            OR LOWER(f.episode_ref) LIKE ? ESCAPE '!'
            OR LOWER(f.folder_id) LIKE ? ESCAPE '!'
          )
        ORDER BY f.updated_at DESC, f.folder_id
        LIMIT ${safeLimit}
      `, [userId, pattern, pattern, pattern, pattern]);

      const [documents] = await pool.execute(`
        SELECT d.document_id AS documentId,
               d.folder_id AS folderId,
               f.folder_name AS folderName,
               f.patient_ref AS patientRef,
               f.episode_ref AS treatmentReference,
               d.document_name AS documentName,
               d.category,
               dv.version_number AS currentVersionNumber,
               d.updated_at AS updatedAt
        FROM Document AS d
        INNER JOIN Treatment_Folder AS f ON f.folder_id = d.folder_id
        INNER JOIN Folder_Membership AS m
          ON m.folder_id = d.folder_id AND m.user_id = ? AND m.status = 'ACTIVE'
        LEFT JOIN Document_Version AS dv ON dv.version_id = d.current_version_id
        WHERE NOT EXISTS (
          SELECT 1 FROM Folder_Deletion_Operation AS op WHERE op.folder_id = d.folder_id
        )
          AND (
            LOWER(d.document_name) LIKE ? ESCAPE '!'
            OR LOWER(d.category) LIKE ? ESCAPE '!'
            OR LOWER(f.patient_ref) LIKE ? ESCAPE '!'
            OR LOWER(f.episode_ref) LIKE ? ESCAPE '!'
            OR LOWER(f.folder_name) LIKE ? ESCAPE '!'
          )
        ORDER BY d.updated_at DESC, d.document_id
        LIMIT ${safeLimit}
      `, [userId, pattern, pattern, pattern, pattern, pattern]);

      return {
        query: trimmed,
        folders: folders.map((row) => ({
          folderId: row.folderId,
          name: row.name,
          patientRef: row.patientRef,
          treatmentReference: row.treatmentReference,
          role: row.role,
          updatedAt: toIso(row.updatedAt),
        })),
        documents: documents.map((row) => ({
          documentId: row.documentId,
          folderId: row.folderId,
          folderName: row.folderName,
          patientRef: row.patientRef,
          treatmentReference: row.treatmentReference,
          documentName: row.documentName,
          category: row.category,
          currentVersionNumber: row.currentVersionNumber == null ? 1 : Number(row.currentVersionNumber),
          updatedAt: toIso(row.updatedAt),
        })),
      };
    },

    async listNotifications(userId, { limit = 30, unreadOnly = false } = {}) {
      const safeLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 30)));
      const unreadClause = unreadOnly ? ' AND n.is_read = 0' : '';
      const [rows] = await pool.execute(`
        SELECT n.notification_id AS notificationId,
               n.event_type AS eventType,
               n.title,
               n.detail,
               n.folder_id AS folderId,
               n.document_id AS documentId,
               n.is_read AS isRead,
               n.read_at AS readAt,
               n.created_at AS createdAt,
               CAST(n.actor_user_id AS CHAR) AS actorUserId,
               u.full_name AS actorName
        FROM User_Notification AS n
        LEFT JOIN \`User\` AS u ON u.user_id = n.actor_user_id
        WHERE n.recipient_user_id = ?
          AND ${VISIBLE_NOTIFICATION_PREDICATE}${unreadClause}
        ORDER BY n.created_at DESC, n.notification_id DESC
        LIMIT ${safeLimit}
      `, [userId]);

      const [[countRow]] = await pool.execute(`
        SELECT COUNT(*) AS unreadCount
        FROM User_Notification AS n
        WHERE n.recipient_user_id = ?
          AND n.is_read = 0
          AND ${VISIBLE_NOTIFICATION_PREDICATE}
      `, [userId]);

      return {
        notifications: rows.map((row) => normalizeNotificationOutput(row)),
        unreadCount: Number(countRow?.unreadCount ?? 0),
      };
    },

    async markNotificationRead(userId, notificationId) {
      const [[existing]] = await pool.execute(`
        SELECT n.notification_id AS notificationId
        FROM User_Notification AS n
        WHERE n.notification_id = ?
          AND n.recipient_user_id = ?
          AND ${VISIBLE_NOTIFICATION_PREDICATE}
      `, [notificationId, userId]);
      if (!existing) return null;

      await pool.execute(`
        UPDATE User_Notification AS n
        SET n.is_read = 1, n.read_at = COALESCE(n.read_at, UTC_TIMESTAMP(3))
        WHERE n.notification_id = ?
          AND n.recipient_user_id = ?
          AND ${VISIBLE_NOTIFICATION_PREDICATE}
      `, [notificationId, userId]);

      return { notificationId, isRead: true };
    },

    async markAllNotificationsRead(userId) {
      const [result] = await pool.execute(`
        UPDATE User_Notification AS n
        SET n.is_read = 1, n.read_at = UTC_TIMESTAMP(3)
        WHERE n.recipient_user_id = ?
          AND n.is_read = 0
          AND ${VISIBLE_NOTIFICATION_PREDICATE}
      `, [userId]);
      return { updated: Number(result?.affectedRows ?? 0) };
    },

    async listDocumentNotes(userId, documentId) {
      // Single atomic query checking document existence, active folder membership,
      // and canonical (document_id, folder_id) pair consistency.
      const [rows] = await pool.execute(`
        SELECT d.document_id AS docId,
               d.folder_id AS docFolderId,
               m.role AS callerRole,
               n.note_id AS noteId,
               n.document_id AS documentId,
               n.folder_id AS folderId,
               CAST(n.author_user_id AS CHAR) AS authorId,
               u.full_name AS authorName,
               am.role AS authorRole,
               n.body,
               n.created_at AS createdAt
        FROM Document AS d
        LEFT JOIN Folder_Membership AS m
          ON m.folder_id = d.folder_id AND m.user_id = ? AND m.status = 'ACTIVE'
        LEFT JOIN Document_Note AS n
          ON n.document_id = d.document_id AND n.folder_id = d.folder_id
        LEFT JOIN \`User\` AS u ON u.user_id = n.author_user_id
        LEFT JOIN Folder_Membership AS am
          ON am.folder_id = d.folder_id AND am.user_id = n.author_user_id AND am.status = 'ACTIVE'
        WHERE d.document_id = ?
        ORDER BY n.created_at ASC, n.note_id ASC
      `, [userId, documentId]);

      if (!rows.length) return { code: 'DOCUMENT_NOT_FOUND' };
      // LEFT JOIN returns a role only for a current ACTIVE membership.
      const membership = { role: rows[0].callerRole, status: 'ACTIVE' };
      if (!hasFolderPermission(membership, 'read')) return { code: 'FORBIDDEN' };

      const notes = rows
        .filter((row) => row.noteId != null)
        .map((row) => ({
          noteId: row.noteId,
          documentId: row.documentId,
          folderId: row.folderId,
          authorId: row.authorId,
          authorName: row.authorName || `Staff #${row.authorId}`,
          authorRole: row.authorRole || null,
          body: row.body,
          createdAt: toIso(row.createdAt),
          canDelete: canDeleteNote(membership, userId, row.authorId),
        }));

      return { notes };
    },

    async createDocumentNote(userId, documentId, body, _authorName = null, { ipAddress = null } = {}) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [[doc]] = await connection.execute(`
          SELECT d.document_id AS documentId,
                 d.folder_id AS folderId,
                 d.document_name AS documentName,
                 f.folder_name AS folderName,
                 u.full_name AS authorName
          FROM Document AS d
          INNER JOIN Treatment_Folder AS f ON f.folder_id = d.folder_id
          LEFT JOIN \`User\` AS u ON u.user_id = ?
          WHERE d.document_id = ?
          FOR UPDATE
        `, [userId, documentId]);

        if (!doc) {
          await connection.rollback();
          return { code: 'DOCUMENT_NOT_FOUND' };
        }

        const [[membership]] = await connection.execute(`
          SELECT role, status
          FROM Folder_Membership
          WHERE folder_id = ? AND user_id = ? AND status = 'ACTIVE'
          FOR UPDATE
        `, [doc.folderId, userId]);

        if (!hasFolderPermission(membership, 'addNote')) {
          await connection.rollback();
          return { code: 'FORBIDDEN' };
        }

        const noteId = randomUUID();
        const createdAt = new Date().toISOString();
        await connection.execute(`
          INSERT INTO Document_Note (note_id, document_id, folder_id, author_user_id, body)
          VALUES (?, ?, ?, ?, ?)
        `, [noteId, doc.documentId, doc.folderId, userId, body]);

        // Atomic metadata-only audit log in the same transaction (NEVER logs note body).
        await connection.execute(`
          INSERT INTO Audit_Log (
            actor_id, action_type, target_type, target_id,
            folder_id, document_id, version_id,
            result, details, ip_address, device_id, created_at
          ) VALUES (?, 'DOCUMENT_NOTE_ADDED', 'DOCUMENT_NOTE', ?, ?, ?, NULL, 'SUCCESS', ?, ?, NULL, UTC_TIMESTAMP(3))
        `, [
          String(userId),
          noteId,
          doc.folderId,
          doc.documentId,
          JSON.stringify({ noteId }),
          ipAddress == null ? null : String(ipAddress).slice(0, 45),
        ]);

        await connection.commit();
        return {
          note: {
            noteId,
            documentId: doc.documentId,
            folderId: doc.folderId,
            authorId: String(userId),
            authorName: doc.authorName || `Staff #${userId}`,
            authorRole: membership.role,
            body,
            createdAt,
            canDelete: canDeleteNote(membership, userId, userId),
          },
          documentName: doc.documentName,
          folderName: doc.folderName,
          audited: true,
        };
      } catch (error) {
        await connection.rollback().catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },

    async deleteDocumentNote(userId, documentId, noteId, { ipAddress = null } = {}) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [[doc]] = await connection.execute(`
          SELECT document_id AS documentId, folder_id AS folderId
          FROM Document
          WHERE document_id = ?
          FOR UPDATE
        `, [documentId]);

        if (!doc) {
          await connection.rollback();
          return { code: 'DOCUMENT_NOT_FOUND' };
        }

        const [[membership]] = await connection.execute(`
          SELECT role, status
          FROM Folder_Membership
          WHERE folder_id = ? AND user_id = ? AND status = 'ACTIVE'
          FOR UPDATE
        `, [doc.folderId, userId]);

        if (!membership) {
          await connection.rollback();
          return { code: 'FORBIDDEN' };
        }

        const [[note]] = await connection.execute(`
          SELECT note_id AS noteId,
                 CAST(author_user_id AS CHAR) AS authorId,
                 folder_id AS folderId
          FROM Document_Note
          WHERE note_id = ? AND document_id = ? AND folder_id = ?
          FOR UPDATE
        `, [noteId, documentId, doc.folderId]);

        if (!note) {
          await connection.rollback();
          return { code: 'NOTE_NOT_FOUND' };
        }

        if (!canDeleteNote(membership, userId, note.authorId)) {
          await connection.rollback();
          return { code: 'FORBIDDEN' };
        }

        const [delResult] = await connection.execute(
          'DELETE FROM Document_Note WHERE note_id = ? AND document_id = ? AND folder_id = ?',
          [noteId, documentId, doc.folderId],
        );
        if (Number(delResult?.affectedRows ?? 0) !== 1) {
          await connection.rollback();
          return { code: 'NOTE_NOT_FOUND' };
        }

        await connection.execute(`
          INSERT INTO Audit_Log (
            actor_id, action_type, target_type, target_id,
            folder_id, document_id, version_id,
            result, details, ip_address, device_id, created_at
          ) VALUES (?, 'DOCUMENT_NOTE_DELETED', 'DOCUMENT_NOTE', ?, ?, ?, NULL, 'SUCCESS', ?, ?, NULL, UTC_TIMESTAMP(3))
        `, [
          String(userId),
          noteId,
          doc.folderId,
          documentId,
          JSON.stringify({ noteId }),
          ipAddress == null ? null : String(ipAddress).slice(0, 45),
        ]);

        await connection.commit();
        return { deleted: true, folderId: doc.folderId, audited: true };
      } catch (error) {
        await connection.rollback().catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}

module.exports = {
  createMysqlClinicalRepository,
  escapeLike,
  normalizeNotificationOutput,
};
