const { rolePredicateSql } = require('../kmdm/access-policy');
function parseJson(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function toMysqlTimestamp(iso) {
  return new Date(iso).toISOString().slice(0, -1).replace('T', ' ');
}

function createMysqlAuditRepository(pool) {
  function runQuery(sql, params) {
    const fn = pool.query ?? pool.execute;
    return fn.call(pool, sql, params);
  }

  return {
    async record(entry, connection = null) {
      const executor = connection ?? pool;
      const targetId = entry.targetId == null ? null : String(entry.targetId).slice(0, 64);
      const ipAddress = entry.ipAddress == null ? null : String(entry.ipAddress).slice(0, 45);
      const detailsJson = entry.details == null ? null : JSON.stringify(entry.details);

      const [result] = await executor.execute(
        `INSERT INTO Audit_Log (
           actor_id, action_type, target_type, target_id,
           folder_id, document_id, version_id,
           result, details, ip_address, device_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
        [
          entry.actorId ?? null,
          String(entry.actionType).slice(0, 100),
          String(entry.targetType).slice(0, 50),
          targetId,
          entry.folderId ?? null,
          entry.documentId ?? null,
          entry.versionId ?? null,
          entry.result,
          detailsJson,
          ipAddress,
          entry.deviceId ?? null,
        ],
      );

      return {
        logId: result?.insertId != null ? String(result.insertId) : null,
        actorId: entry.actorId ?? null,
        actionType: entry.actionType,
        targetType: entry.targetType,
        targetId,
        result: entry.result,
      };
    },

    async query({
      actorId = null,
      folderId = null,
      ownerUserId = null,
      activeMemberUserId = null,
      adminRedacted = false,
      actionPrefixes = null,
      actionTypes = null,
      limit = 100,
      before = null,
    } = {}) {
      const joins = ['LEFT JOIN `User` AS u ON u.user_id = a.actor_id'];
      const conditions = [];
      const params = [];

      let folderNameExpr = 'NULL AS folderName';
      let documentNameExpr = 'NULL AS documentName';

      if (!adminRedacted) {
        joins.push('LEFT JOIN Treatment_Folder AS tf ON tf.folder_id = a.folder_id');
        joins.push('LEFT JOIN Document AS doc ON doc.document_id = a.document_id');
        if (folderId != null && ownerUserId != null) {
          // Atomic Owner membership enforcement in the same query when reading folder audit logs.
          joins.push(`
            INNER JOIN Folder_Membership AS fm
              ON fm.folder_id = a.folder_id AND fm.user_id = ? AND fm.role ${rolePredicateSql('viewFolderActivity')} AND fm.status = 'ACTIVE'
          `);
          params.push(ownerUserId);
          folderNameExpr = 'tf.folder_name AS folderName';
          documentNameExpr = 'doc.document_name AS documentName';
        } else if (activeMemberUserId != null) {
          // Resolve clinical labels ONLY when the caller still holds an ACTIVE membership in the folder.
          joins.push(`
            LEFT JOIN Folder_Membership AS active_fm
              ON active_fm.folder_id = a.folder_id AND active_fm.user_id = ? AND active_fm.status = 'ACTIVE'
          `);
          params.push(activeMemberUserId);
          folderNameExpr = 'CASE WHEN active_fm.membership_id IS NOT NULL THEN tf.folder_name ELSE NULL END AS folderName';
          documentNameExpr = 'CASE WHEN active_fm.membership_id IS NOT NULL THEN doc.document_name ELSE NULL END AS documentName';
        } else {
          folderNameExpr = 'tf.folder_name AS folderName';
          documentNameExpr = 'doc.document_name AS documentName';
        }
      }
      if (actorId != null) {
        conditions.push('a.actor_id = ?');
        params.push(actorId);
      }
      if (folderId != null) {
        conditions.push('a.folder_id = ?');
        params.push(folderId);
      }
      if (Array.isArray(actionPrefixes) && actionPrefixes.length > 0) {
        conditions.push(`(${actionPrefixes.map(() => 'a.action_type LIKE ?').join(' OR ')})`);
        for (const prefix of actionPrefixes) {
          params.push(`${prefix}%`);
        }
      }
      if (Array.isArray(actionTypes) && actionTypes.length > 0) {
        conditions.push(`a.action_type IN (${actionTypes.map(() => '?').join(', ')})`);
        for (const type of actionTypes) {
          params.push(type);
        }
      }
      if (before?.createdAt && before?.logId) {
        const ts = toMysqlTimestamp(before.createdAt);
        conditions.push('(a.created_at < ? OR (a.created_at = ? AND a.log_id < ?))');
        params.push(ts, ts, before.logId);
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
      const [rows] = await runQuery(
        `SELECT
           CAST(a.log_id AS CHAR) AS logId,
           CAST(a.actor_id AS CHAR) AS actorId,
           u.full_name AS actorName,
           a.action_type AS actionType,
           a.target_type AS targetType,
           a.target_id AS targetId,
           a.folder_id AS folderId,
           ${folderNameExpr},
           a.document_id AS documentId,
           ${documentNameExpr},
           a.version_id AS versionId,
           a.result,
           a.details,
           DATE_FORMAT(a.created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt
         FROM Audit_Log AS a
         ${joins.join('\n         ')}
         ${whereClause}
         ORDER BY a.created_at DESC, a.log_id DESC
         LIMIT ?`,
        [...params, safeLimit + 1],
      );
      return rows.map((row) => ({
        logId: String(row.logId),
        actorId: row.actorId == null ? null : String(row.actorId),
        actorName: row.actorName ?? null,
        actionType: row.actionType,
        targetType: row.targetType,
        targetId: row.targetId ?? null,
        folderId: row.folderId ?? null,
        folderName: adminRedacted ? null : (row.folderName ?? null),
        documentId: row.documentId ?? null,
        documentName: adminRedacted ? null : (row.documentName ?? null),
        versionId: row.versionId ?? null,
        result: row.result,
        details: parseJson(row.details),
        createdAt: row.createdAt,
      }));
    },
  };
}

module.exports = { createMysqlAuditRepository };
