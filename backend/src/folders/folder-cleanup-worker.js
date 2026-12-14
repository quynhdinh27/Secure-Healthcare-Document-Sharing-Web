// Idempotent, crash-safe, FK-safe background cleanup executor & sweeper for Folder_Deletion_Operation.
//
// Crash-safety & durability design (zero schema changes required):
// 1. beginFolderDeletion() already revoked every Folder_Membership and locked the folder permanently.
// 2. Acquire both an in-process lock and a MySQL session advisory lock GET_LOCK('medshare:fdel:<opId>', 0)
//    on a dedicated connection. If this process crashes, MySQL drops the advisory lock automatically so
//    another process or restart can safely resume an interrupted IN_PROGRESS operation without relying
//    on immutable created_at timestamps.
// 3. Delete ciphertext objects ONE REVISION AT A TIME: only AFTER objectStorage.delete(objectKey) succeeds
//    are that revision's DEK_Envelope and Crypto_Revision rows removed. If storage fails or the process
//    crashes mid-way, every undeleted objectKey remains durably persisted in Crypto_Revision for the next
//    retry/sweep — an operation can NEVER be marked COMPLETED while ciphertext objects still exist.
// 4. Only once zero Crypto_Revision rows remain does the final transaction clear current_version_id,
//    delete Document_Version per document ORDER BY version_number DESC (respecting base_version_id FK),
//    remove Upload_Context / Document / Folder_Policy_Context, and mark the operation COMPLETED.

const inProcessLocks = new Set();

function computeRetryDelaySeconds(nextAttempt) {
  const attempt = Math.max(1, Number(nextAttempt) || 1);
  return Math.min(3600, 30 * (2 ** Math.min(attempt - 1, 7)));
}

async function scheduleFolderDeletionRetry(conn, operationId, nextAttempt) {
  const delaySeconds = computeRetryDelaySeconds(nextAttempt);
  try {
    await conn.execute(`
      UPDATE Folder_Deletion_Operation
      SET status = 'FAILED',
          attempt_count = attempt_count + 1,
          next_retry_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
      WHERE operation_id = ?
    `, [delaySeconds, operationId]);
  } catch (error) {
    if (error?.code === 'ER_BAD_FIELD_ERROR') {
      await conn.execute(
        "UPDATE Folder_Deletion_Operation SET status = 'FAILED' WHERE operation_id = ?",
        [operationId],
      ).catch(() => {});
      return;
    }
    throw error;
  }
}

async function deleteObjectWithRetry(objectStorage, objectKey, maxAttempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await objectStorage.delete(objectKey);
      return { ok: true };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 50 * attempt));
      }
    }
  }
  return { ok: false, error: lastError };
}

async function executeFolderDeletion({
  pool,
  objectStorage,
  operationId,
  folderId,
  auditService = null,
}) {
  if (!pool || !objectStorage || !operationId || !folderId) return { status: 'SKIPPED' };
  if (inProcessLocks.has(operationId)) return { status: 'ALREADY_RUNNING' };
  inProcessLocks.add(operationId);

  const lockName = `medshare:fdel:${operationId}`;
  let lockConn = null;
  let lockHeld = false;
  let currentAttempt = 0;

  try {
    lockConn = await pool.getConnection();
    const [[lockRow]] = await lockConn.execute('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
    if (Number(lockRow?.acquired ?? 0) !== 1) {
      return { status: 'ALREADY_LOCKED' };
    }
    lockHeld = true;

    const [claimed] = await lockConn.execute(`
      UPDATE Folder_Deletion_Operation
      SET status = 'IN_PROGRESS'
      WHERE operation_id = ? AND folder_id = ? AND status IN ('PENDING', 'FAILED', 'IN_PROGRESS')
    `, [operationId, folderId]);
    if (claimed.affectedRows !== 1) {
      return { status: 'ALREADY_COMPLETED' };
    }

    try {
      const [[metaRow]] = await lockConn.execute(
        'SELECT attempt_count AS attemptCount FROM Folder_Deletion_Operation WHERE operation_id = ?',
        [operationId],
      );
      currentAttempt = Number(metaRow?.attemptCount ?? 0);
    } catch (error) {
      if (error?.code !== 'ER_BAD_FIELD_ERROR') throw error;
    }

    // Read every remaining revision whose ciphertext object has not yet been cleaned up.
    const [revisions] = await lockConn.execute(`
      SELECT r.revision_id AS revisionId, r.storage_object_key AS objectKey
      FROM Crypto_Revision AS r
      INNER JOIN Document_Version AS v ON v.version_id = r.version_id
      INNER JOIN Document AS d ON d.document_id = v.document_id
      WHERE d.folder_id = ?
      ORDER BY r.revision_id ASC
    `, [folderId]);

    let removedCount = 0;
    for (const rev of revisions) {
      if (rev.objectKey) {
        const res = await deleteObjectWithRetry(objectStorage, rev.objectKey);
        if (!res.ok) {
          // Leave this revision row intact in Crypto_Revision and schedule per-operation backoff
          // so other folders in the queue are never head-of-line blocked.
          await scheduleFolderDeletionRetry(lockConn, operationId, currentAttempt + 1).catch(() => {});
          if (auditService?.record) {
            await auditService.record({
              actorId: null,
              actionType: 'FOLDER_DELETION_FAILED',
              targetType: 'FOLDER',
              targetId: folderId,
              folderId,
              result: 'FAILURE',
              details: {
                operationId,
                removedObjects: removedCount,
                remainingRevisions: revisions.length - removedCount,
                attemptCount: currentAttempt + 1,
                errorCode: res.error?.code ?? 'STORAGE_DELETE_FAILED',
              },
            }, lockConn).catch(() => {});
          }
          return { status: 'FAILED', removedObjects: removedCount, remainingRevisions: revisions.length - removedCount };
        }
      }

      // Object deleted (or empty key): durably remove this revision's envelopes & row inside a transaction.
      await lockConn.beginTransaction();
      try {
        await lockConn.execute('DELETE FROM DEK_Envelope WHERE revision_id = ?', [rev.revisionId]);
        await lockConn.execute('DELETE FROM Crypto_Revision WHERE revision_id = ?', [rev.revisionId]);
        await lockConn.commit();
        removedCount += 1;
      } catch (dbErr) {
        await lockConn.rollback();
        throw dbErr;
      }
    }

    // Also drain any previously deleted or reserved ciphertext objects belonging to this folder
    // in Pending_Object_Deletion before marking the folder COMPLETED.
    // Rows with next_retry_at > UTC_TIMESTAMP(3) may represent an in-flight upload reservation
    // whose objectStorage.put() has not finished yet; defer completion without deleting them early.
    let pendingFolderObjects = [];
    let hasPendingOutbox = true;
    try {
      [pendingFolderObjects] = await lockConn.execute(`
        SELECT storage_object_key AS objectKey,
               next_retry_at > UTC_TIMESTAMP(3) AS deferred
        FROM Pending_Object_Deletion
        WHERE folder_id = ?
        ORDER BY created_at ASC
      `, [folderId]);
    } catch (error) {
      if (error?.code === 'ER_NO_SUCH_TABLE') {
        hasPendingOutbox = false;
        pendingFolderObjects = [];
      } else if (error?.code === 'ER_BAD_FIELD_ERROR') {
        [pendingFolderObjects] = await lockConn.execute(`
          SELECT storage_object_key AS objectKey, 0 AS deferred
          FROM Pending_Object_Deletion
          WHERE folder_id = ?
          ORDER BY created_at ASC
        `, [folderId]);
      } else {
        throw error;
      }
    }

    let deferredReservations = 0;
    for (let i = 0; i < pendingFolderObjects.length; i += 1) {
      const pending = pendingFolderObjects[i];
      if (Number(pending.deferred ?? 0) === 1) {
        deferredReservations += 1;
        continue;
      }
      if (pending.objectKey) {
        const res = await deleteObjectWithRetry(objectStorage, pending.objectKey);
        if (!res.ok) {
          await scheduleFolderDeletionRetry(lockConn, operationId, currentAttempt + 1).catch(() => {});
          if (auditService?.record) {
            await auditService.record({
              actorId: null,
              actionType: 'FOLDER_DELETION_FAILED',
              targetType: 'FOLDER',
              targetId: folderId,
              folderId,
              result: 'FAILURE',
              details: {
                operationId,
                removedObjects: removedCount,
                remainingPendingObjects: pendingFolderObjects.length - i,
                attemptCount: currentAttempt + 1,
                errorCode: res.error?.code ?? 'STORAGE_DELETE_FAILED',
              },
            }, lockConn).catch(() => {});
          }
          return {
            status: 'FAILED',
            removedObjects: removedCount,
            remainingPendingObjects: pendingFolderObjects.length - i,
          };
        }
        await lockConn.execute(
          'DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?',
          [pending.objectKey],
        );
        removedCount += 1;
      }
    }

    if (deferredReservations > 0) {
      await scheduleFolderDeletionRetry(lockConn, operationId, currentAttempt + 1).catch(() => {});
      return {
        status: 'FAILED',
        removedObjects: removedCount,
        deferredReservations,
      };
    }

    // All ciphertext objects (Crypto_Revision + Pending_Object_Deletion) are gone — finalize DB cleanup & mark COMPLETED.
    await lockConn.beginTransaction();
    try {
      // Exclusive folder lock serializes strictly against reserveObjectUpload (Treatment_Folder FOR SHARE).
      await lockConn.execute(
        'SELECT folder_id FROM Treatment_Folder WHERE folder_id = ? FOR UPDATE',
        [folderId],
      );
      const [[remaining]] = await lockConn.execute(`
        SELECT COUNT(*) AS count
        FROM Crypto_Revision AS r
        INNER JOIN Document_Version AS v ON v.version_id = r.version_id
        INNER JOIN Document AS d ON d.document_id = v.document_id
        WHERE d.folder_id = ?
      `, [folderId]);
      if (Number(remaining?.count ?? 0) > 0) {
        await lockConn.rollback();
        throw new Error('Remaining Crypto_Revision rows detected before finalizing folder cleanup.');
      }
      if (hasPendingOutbox) {
        const [[remainingPending]] = await lockConn.execute(
          'SELECT COUNT(*) AS count FROM Pending_Object_Deletion WHERE folder_id = ? FOR SHARE',
          [folderId],
        );
        if (Number(remainingPending?.count ?? 0) > 0) {
          await lockConn.rollback();
          throw new Error('Remaining Pending_Object_Deletion rows detected before finalizing folder cleanup.');
        }
      }

      const [docRows] = await lockConn.execute(
        'SELECT document_id AS documentId FROM Document WHERE folder_id = ? FOR UPDATE',
        [folderId],
      );
      await lockConn.execute(
        'UPDATE Document SET current_version_id = NULL WHERE folder_id = ?',
        [folderId],
      );
      // Delete each document's versions newest-first so base_version_id self-FK never violates.
      for (const { documentId } of docRows) {
        await lockConn.execute(
          'DELETE FROM Document_Version WHERE document_id = ? ORDER BY version_number DESC',
          [documentId],
        );
      }
      await lockConn.execute('DELETE FROM Upload_Context WHERE folder_id = ?', [folderId]);
      await lockConn.execute('DELETE FROM Document WHERE folder_id = ?', [folderId]);
      await lockConn.execute('DELETE FROM Folder_Policy_Context WHERE folder_id = ?', [folderId]);
      await lockConn.execute(
        "UPDATE Folder_Deletion_Operation SET status = 'COMPLETED' WHERE operation_id = ? AND status = 'IN_PROGRESS'",
        [operationId],
      );
      await lockConn.commit();
    } catch (dbErr) {
      await lockConn.rollback();
      throw dbErr;
    }

    if (auditService?.record) {
      await auditService.record({
        actorId: null,
        actionType: 'FOLDER_DELETION_COMPLETED',
        targetType: 'FOLDER',
        targetId: folderId,
        folderId,
        result: 'SUCCESS',
        details: { operationId, removedObjects: removedCount },
      }, lockConn).catch(() => {});
    }
    return { status: 'COMPLETED', removedObjects: removedCount };
  } catch (error) {
    if (lockConn) {
      await scheduleFolderDeletionRetry(lockConn, operationId, currentAttempt + 1).catch(() => {});
    }
    if (auditService?.record) {
      await auditService.record({
        actorId: null,
        actionType: 'FOLDER_DELETION_FAILED',
        targetType: 'FOLDER',
        targetId: folderId,
        folderId,
        result: 'FAILURE',
        details: { operationId, errorCode: error?.code ?? 'CLEANUP_ERROR' },
      }, lockConn).catch(() => {});
    }
    return { status: 'FAILED', error };
  } finally {
    if (lockConn) {
      if (lockHeld) {
        await lockConn.execute('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
      }
      lockConn.release();
    }
    inProcessLocks.delete(operationId);
  }
}

async function sweepPendingFolderDeletions({
  pool, objectStorage, auditService = null, limit = 10,
}) {
  if (!pool || !objectStorage) return [];
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 10)));
  let rows;
  try {
    [rows] = await pool.execute(`
      SELECT operation_id AS operationId, folder_id AS folderId
      FROM Folder_Deletion_Operation
      WHERE status IN ('PENDING', 'FAILED', 'IN_PROGRESS')
        AND next_retry_at <= UTC_TIMESTAMP(3)
      ORDER BY next_retry_at ASC, created_at ASC
      LIMIT ${safeLimit}
    `);
  } catch (error) {
    if (error?.code !== 'ER_BAD_FIELD_ERROR') throw error;
    [rows] = await pool.execute(`
      SELECT operation_id AS operationId, folder_id AS folderId
      FROM Folder_Deletion_Operation
      WHERE status IN ('PENDING', 'FAILED', 'IN_PROGRESS')
      ORDER BY created_at ASC
      LIMIT ${safeLimit}
    `);
  }
  const results = [];
  for (const row of rows) {
    results.push(await executeFolderDeletion({
      pool,
      objectStorage,
      operationId: row.operationId,
      folderId: row.folderId,
      auditService,
    }));
  }
  return results;
}

async function sweepPendingObjectDeletions({
  pool, objectStorage, auditService = null, limit = 50,
}) {
  if (!pool || !objectStorage) return { status: 'SKIPPED', removedObjects: 0, failedObjects: 0 };
  const lockName = 'medshare:pending-object-deletions';
  if (inProcessLocks.has(lockName)) return { status: 'ALREADY_RUNNING', removedObjects: 0, failedObjects: 0 };
  inProcessLocks.add(lockName);

  let lockConn = null;
  let lockHeld = false;
  try {
    lockConn = await pool.getConnection();
    const [[lockRow]] = await lockConn.execute('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
    if (Number(lockRow?.acquired ?? 0) !== 1) {
      return { status: 'ALREADY_LOCKED', removedObjects: 0, failedObjects: 0 };
    }
    lockHeld = true;

    let rows;
    let hasRetryColumns = true;
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
    try {
      [rows] = await lockConn.execute(`
        SELECT storage_object_key AS objectKey, folder_id AS folderId,
               document_id AS documentId, attempt_count AS attemptCount
        FROM Pending_Object_Deletion
        WHERE next_retry_at <= UTC_TIMESTAMP(3)
        ORDER BY next_retry_at ASC, created_at ASC
        LIMIT ${safeLimit}
      `);
    } catch (error) {
      if (error?.code === 'ER_NO_SUCH_TABLE') {
        return { status: 'SKIPPED', removedObjects: 0, failedObjects: 0 };
      }
      if (error?.code === 'ER_BAD_FIELD_ERROR') {
        hasRetryColumns = false;
        [rows] = await lockConn.execute(`
          SELECT storage_object_key AS objectKey, folder_id AS folderId, document_id AS documentId
          FROM Pending_Object_Deletion
          ORDER BY created_at ASC
          LIMIT ${safeLimit}
        `);
      } else {
        throw error;
      }
    }

    let removedObjects = 0;
    let failedObjects = 0;
    const touchedDocs = new Map();

    for (const row of rows) {
      // FOR SHARE waits for publishers. A retained signed history row is safe to
      // clean only after KMDM removed its envelopes and switched to a newer revision.
      const [[refRow]] = await lockConn.execute(`
        SELECT 1 AS referenced FROM Crypto_Revision AS r
        WHERE r.storage_object_key = ? AND (
          r.status <> 'SUPERSEDED'
          OR EXISTS (SELECT 1 FROM DEK_Envelope WHERE revision_id = r.revision_id)
          OR NOT EXISTS (
            SELECT 1 FROM Crypto_Revision AS live WHERE live.version_id = r.version_id
              AND live.status = 'ACTIVE' AND live.revision_number > r.revision_number
          )
        ) LIMIT 1 FOR SHARE
      `, [row.objectKey]);
      if (refRow?.referenced) {
        await lockConn.execute(
          'DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?',
          [row.objectKey],
        );
        continue;
      }
      const res = await deleteObjectWithRetry(objectStorage, row.objectKey);
      if (!res.ok) {
        failedObjects += 1;
        if (hasRetryColumns) {
          const nextAttempt = Number(row.attemptCount ?? 0) + 1;
          const delaySeconds = computeRetryDelaySeconds(nextAttempt);
          await lockConn.execute(`
            UPDATE Pending_Object_Deletion
            SET attempt_count = attempt_count + 1,
                next_retry_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
            WHERE storage_object_key = ?
          `, [delaySeconds, row.objectKey]).catch(() => {});
        }
        continue;
      }
      await lockConn.execute(
        'DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?',
        [row.objectKey],
      );
      removedObjects += 1;
      if (row.documentId) {
        const entry = touchedDocs.get(row.documentId) ?? { folderId: row.folderId ?? null, removed: 0 };
        entry.removed += 1;
        touchedDocs.set(row.documentId, entry);
      }
    }

    // For every document that had pending objects deleted, emit completion audit on lockConn once zero remain.
    if (auditService?.record) {
      for (const [documentId, meta] of touchedDocs.entries()) {
        const [[remRow]] = await lockConn.execute(
          'SELECT COUNT(*) AS remaining FROM Pending_Object_Deletion WHERE document_id = ?',
          [documentId],
        );
        if (Number(remRow?.remaining ?? 0) === 0) {
          await auditService.record({
            actorId: null,
            actionType: 'DOCUMENT_OBJECT_CLEANUP_COMPLETED',
            targetType: 'DOCUMENT',
            targetId: documentId,
            folderId: meta.folderId,
            documentId,
            result: 'SUCCESS',
            details: { removedObjectCount: meta.removed },
          }, lockConn).catch(() => {});
        }
      }
    }

    return { status: failedObjects > 0 ? 'PARTIAL' : 'COMPLETED', removedObjects, failedObjects };
  } finally {
    if (lockConn) {
      if (lockHeld) {
        await lockConn.execute('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
      }
      lockConn.release();
    }
    inProcessLocks.delete(lockName);
  }
}

function startFolderDeletionSweeper({
  pool,
  objectStorage,
  auditService = null,
  intervalMs = 60_000,
  sweepFolders = true,
  sweepObjects = true,
}) {
  if (!pool || !objectStorage) return () => {};
  let sweeping = false;
  const tick = async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      if (sweepFolders) {
        await sweepPendingFolderDeletions({ pool, objectStorage, auditService });
      }
      if (sweepObjects) {
        await sweepPendingObjectDeletions({ pool, objectStorage, auditService });
      }
    } catch (error) {
      console.error(`Cleanup sweeper error: ${error?.message ?? error}`);
    } finally {
      sweeping = false;
    }
  };
  const startup = setTimeout(() => { tick(); }, 2_000);
  startup.unref?.();
  const timer = setInterval(() => { tick(); }, intervalMs);
  timer.unref?.();
  return () => {
    clearTimeout(startup);
    clearInterval(timer);
  };
}

module.exports = {
  executeFolderDeletion,
  sweepPendingFolderDeletions,
  sweepPendingObjectDeletions,
  startFolderDeletionSweeper,
};
