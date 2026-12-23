const canonicalize = require('canonicalize');
const { retireSupersededPayload } = require('./retire-revision');
const { roleListSql, rolesForAction } = require('../folder-access');
const { sha256Hex, verifyDocumentUpload, verifyManifestSignature } = require('../verify-document-manifest');
const { lockRotationForUser } = require('./leases');
const { isFullyStaged, readStagedCounts, stagedKeysAreCurrent } = require('./rotation-progress');
const { resolveRecipients, matchesRecipientKeys, readActiveSigner } = require('../folder-recipients');
const { callerEnvelopeJoins, storeVerifiedEnvelopes, readRevisionEvidence } = require('../dek-envelopes');

const PAGE_SIZE = 100;
const parseJson = (value) => typeof value === 'string' ? JSON.parse(value) : value;
const manifestDigest = (manifest) => sha256Hex(canonicalize(manifest));

async function isCurrentJob(connection, folderId, policyVersion, rotationId) {
  const [[policy]] = await connection.execute(
    'SELECT policy_version AS version FROM Folder_Policy WHERE folder_id = ? ORDER BY policy_version DESC LIMIT 1 FOR SHARE',
    [folderId],
  );
  const [[deletion]] = await connection.execute(
    'SELECT operation_id FROM Folder_Deletion_Operation WHERE folder_id = ? FOR SHARE', [folderId],
  );
  if (policy?.version !== policyVersion || deletion) return false;
  const [[latest]] = await connection.execute(`
    SELECT rotation_id AS rotationId FROM Folder_Rotation_Job
    WHERE folder_id = ? AND policy_version = ?
    ORDER BY created_at DESC, rotation_id DESC LIMIT 1 FOR SHARE
  `, [folderId, policyVersion]);
  return Boolean(latest && latest.rotationId === rotationId);
}

async function canReadRotationSources({ connection, userId, folderId, policyVersion, rotationId }) {
  if (!await isCurrentJob(connection, folderId, policyVersion, rotationId)) return false;
  const [sources] = await connection.execute(`
    SELECT r.revision_id AS revisionId, k.key_id AS ownKeyId
    FROM Document AS d
    INNER JOIN Document_Version AS v ON v.document_id = d.document_id
    LEFT JOIN Crypto_Revision AS r ON r.version_id = v.version_id AND r.status = 'ACTIVE'
    LEFT JOIN Folder_Membership AS m ON m.folder_id = d.folder_id AND m.user_id = ? AND m.status = 'ACTIVE'
    ${callerEnvelopeJoins.sourceCheck}
    WHERE d.folder_id = ?
    FOR SHARE
  `, [userId, folderId]);
  return sources.length > 0 && sources.every(({ revisionId, ownKeyId }) => revisionId && ownKeyId);
}

// lockRotationForUser only returns ACTIVE memberships. job.status is the
// rotation state, so compare the locked role against the KMDM policy.
function mayCommit(job) {
  return rolesForAction('commitRotation').includes(job.role);
}

// Only the locked folder's unpublished generation can be discarded. Business
// versions and their ACTIVE source revisions remain available for the next claim.
const stagedGenerationScope = `
  INNER JOIN Document_Version AS v ON v.version_id = r.version_id
  INNER JOIN Document AS d ON d.document_id = v.document_id
  WHERE d.folder_id = ? AND r.rotation_id = ? AND r.rotation_generation = ? AND r.status = 'STAGED'
`;

async function resetGeneration(connection, job, rotationId) {
  const scope = [job.folderId, rotationId, job.generation];
  // The outbox and the removal of references commit together. Only the
  // cleanup worker deletes files, so a transaction rollback keeps every item.
  await connection.execute(`
    INSERT INTO Pending_Object_Deletion (storage_object_key, folder_id, document_id, next_retry_at)
    SELECT r.storage_object_key, d.folder_id, NULL, UTC_TIMESTAMP(3)
    FROM Crypto_Revision AS r ${stagedGenerationScope}
    ON DUPLICATE KEY UPDATE next_retry_at = UTC_TIMESTAMP(3)
  `, scope);
  await connection.execute(`
    DELETE e FROM DEK_Envelope AS e
    INNER JOIN Crypto_Revision AS r ON r.revision_id = e.revision_id
    ${stagedGenerationScope}
  `, scope);
  await connection.execute(`DELETE r FROM Crypto_Revision AS r ${stagedGenerationScope}`, scope);
  // PENDING invalidates the old lease. The next claim increments generation
  // before it can accept a new result or a signed commit.
  const [updated] = await connection.execute(`
    UPDATE Folder_Rotation_Job
    SET status = 'PENDING', executor_id = NULL, lease_expires_at = NULL, finished_at = NULL
    WHERE rotation_id = ? AND generation = ? AND status = ?
  `, [rotationId, job.generation, job.status]);
  if (updated.affectedRows !== 1) return { code: 'ROTATION_NOT_RETRYABLE' };
  return { rotationId, folderId: job.folderId, status: 'PENDING' };
}

function createMysqlRotationRepository(pool, keyDirectory) {
  async function withJob({ userId, rotationId, generation }, access, operation) {
    const connection = await pool.getConnection();
    let commitAttempted = false;
    try {
      await connection.beginTransaction();
      const job = await lockRotationForUser(connection, userId, rotationId);
      const retry = access === 'retry' || access === 'reject';
      const requiresCommit = access === 'owner' || access === 'reviewRenewal';
      const needsActiveLease = access !== 'reviewRenewal' && access !== 'progress';
      let result;
      if (!job) result = { code: 'ROTATION_NOT_FOUND' };
      else if (requiresCommit && !mayCommit(job)) result = { code: 'FORBIDDEN' };
      else if (retry && !rolesForAction('retryRotation').includes(job.role)) result = { code: 'FORBIDDEN' };
      else if (access !== 'retry' && job.generation !== generation) result = { code: 'LEASE_EXPIRED' };
      else if (!await isCurrentJob(connection, job.folderId, job.policyVersion, rotationId)) result = { code: 'ROTATION_NOT_CURRENT' };
      else if (retry) {
        // WAITING_FOR_OWNER is usually derived from an IN_PROGRESS job with
        // complete staging. Its executor's lease may already have expired.
        const eligible = access === 'retry' ? job.status === 'FAILED'
          : job.status === 'IN_PROGRESS' || job.status === 'WAITING_FOR_OWNER';
        result = eligible ? await operation(connection, job) : { code: 'ROTATION_NOT_RETRYABLE' };
      } else if (access === 'owner' && job.status === 'COMPLETED') {
        result = { rotationId, status: 'COMPLETED' };
        Object.defineProperty(result, '_audit', { value: { folderId: job.folderId, alreadyCompleted: true }, enumerable: false });
      } else if (job.status !== 'IN_PROGRESS' || (needsActiveLease && Number(job.leaseActive) !== 1)
          || (access === 'executor' && job.executorId !== userId)
          || (access === 'review' && !mayCommit(job) && job.executorId !== userId)) {
        result = { code: 'LEASE_EXPIRED' };
      } else {
        result = await operation(connection, job);
      }
      if (result.code) {
        await connection.rollback();
      } else {
        commitAttempted = true;
        await connection.commit();
      }
      return result;
    } catch (error) {
      if (commitAttempted) {
        if (error && typeof error === 'object') error.commitUncertain = true;
      } else {
        await connection.rollback().catch(() => {});
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  async function readItem(connection, folderId, itemId) {
    const [[row]] = await connection.execute(`
      SELECT d.document_id AS documentId, v.version_id AS versionId, v.version_number AS versionNumber,
             v.base_version_id AS baseVersionId, r.revision_id AS revisionId, r.signed_manifest AS signedManifest
      FROM Document AS d
      INNER JOIN Document_Version AS v ON v.document_id = d.document_id
      INNER JOIN Crypto_Revision AS r ON r.version_id = v.version_id AND r.status = 'ACTIVE'
      WHERE d.folder_id = ? AND v.version_id = ?
      FOR SHARE
    `, [folderId, itemId]);
    return row;
  }

  return {
    retryFailed(input) {
      return withJob(input, 'retry', (connection, job) => resetGeneration(connection, job, input.rotationId));
    },

    rejectStaged(input) {
      return withJob(input, 'reject', async (connection, job) => {
        const { rotationId, rejectedItemIds } = input;
        const preparation = { rotationId, ...job };
        const counts = await readStagedCounts(connection, preparation);
        if (!isFullyStaged(counts)) return { code: 'ROTATION_NOT_RETRYABLE' };
        if (!await stagedKeysAreCurrent(connection, preparation)) return { code: 'ROTATION_RESULT_STALE' };
        const [items] = await connection.execute(`
          SELECT r.version_id AS itemId FROM Crypto_Revision AS r ${stagedGenerationScope}
            AND r.version_id IN (${rejectedItemIds.map(() => '?').join(', ')})
          FOR UPDATE
        `, [job.folderId, rotationId, job.generation, ...rejectedItemIds]);
        if (items.length !== rejectedItemIds.length) return { code: 'ROTATION_ITEM_NOT_FOUND' };
        // A commit is signed over the entire generation. Rebuild it as a unit.
        return resetGeneration(connection, job, rotationId);
      });
    },

    async isObjectKeyReferenced(objectKey) {
      // Locking read (FOR SHARE) on uq_revision_object waits for any in-flight
      // transaction still committing or rolling back storage_object_key before
      // deciding whether the ciphertext object is safe to discard.
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [[row]] = await connection.execute(
          'SELECT 1 AS referenced FROM Crypto_Revision WHERE storage_object_key = ? LIMIT 1 FOR SHARE',
          [objectKey],
        );
        await connection.commit();
        return Boolean(row);
      } catch (error) {
        await connection.rollback().catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },

    renewReviewLease(input) {
      return withJob(input, 'reviewRenewal', async (connection, job) => {
        const preparation = { rotationId: input.rotationId, ...job };
        const counts = await readStagedCounts(connection, preparation);
        if (!isFullyStaged(counts)) return { code: 'ROTATION_INCOMPLETE' };
        if (!await stagedKeysAreCurrent(connection, preparation)) return { code: 'ROTATION_RESULT_STALE' };
        if (!await canReadRotationSources({
          connection, userId: input.userId, rotationId: input.rotationId, folderId: job.folderId, policyVersion: job.policyVersion,
        })) {
          return { code: 'ROTATION_SOURCE_UNAVAILABLE' };
        }
        const [updated] = await connection.execute(`
          UPDATE Folder_Rotation_Job
          SET lease_expires_at = UTC_TIMESTAMP(3) + INTERVAL 5 MINUTE
          WHERE rotation_id = ? AND generation = ? AND status = 'IN_PROGRESS'
        `, [input.rotationId, input.generation]);
        if (updated.affectedRows !== 1) return { code: 'LEASE_EXPIRED' };
        const [[lease]] = await connection.execute(`
          SELECT generation, DATE_FORMAT(lease_expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS leaseExpiresAt
          FROM Folder_Rotation_Job WHERE rotation_id = ? FOR SHARE
        `, [input.rotationId]);
        return {
          rotationId: input.rotationId,
          generation: lease?.generation ?? input.generation,
          leaseExpiresAt: lease?.leaseExpiresAt ?? null,
          status: 'IN_PROGRESS',
        };
      });
    },

    async reserveObjectUpload({ objectKey, rotationId, userId }) {
      const [[job]] = await pool.execute(`
        SELECT j.folder_id AS folderId
        FROM Folder_Rotation_Job AS j
        INNER JOIN Folder_Membership AS m
          ON m.folder_id = j.folder_id AND m.user_id = ? AND m.status = 'ACTIVE' AND m.role IN (${roleListSql('prepareRotation')})
        WHERE j.rotation_id = ?
      `, [userId, rotationId]);
      if (!job) return { code: 'ROTATION_NOT_FOUND' };
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [[folder]] = await connection.execute(
          'SELECT folder_id FROM Treatment_Folder WHERE folder_id = ? FOR SHARE',
          [job.folderId],
        );
        if (!folder) {
          await connection.rollback();
          return { code: 'ROTATION_NOT_FOUND' };
        }
        const [[deleting]] = await connection.execute(
          'SELECT 1 AS deleting FROM Folder_Deletion_Operation WHERE folder_id = ? LIMIT 1 FOR SHARE',
          [job.folderId],
        );
        if (deleting) {
          await connection.rollback();
          return { code: 'ROTATION_NOT_CURRENT' };
        }
        await connection.execute(`
          INSERT INTO Pending_Object_Deletion (storage_object_key, folder_id, document_id, next_retry_at)
          VALUES (?, ?, NULL, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 15 MINUTE))
        `, [objectKey, job.folderId]);
        await connection.commit();
        return { ok: true, folderId: job.folderId };
      } catch (error) {
        await connection.rollback().catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },

    async acknowledgeObjectDeleted(objectKey) {
      await pool.execute(
        'DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?',
        [objectKey],
      );
    },

    async enqueuePendingObjectDeletion({ objectKey, folderId = null }) {
      if (!objectKey) return;
      await pool.execute(`
        INSERT INTO Pending_Object_Deletion (storage_object_key, folder_id, document_id, next_retry_at)
        VALUES (?, ?, NULL, UTC_TIMESTAMP(3))
        ON DUPLICATE KEY UPDATE next_retry_at = UTC_TIMESTAMP(3)
      `, [objectKey, folderId]);
    },

    async canStageItem({ userId, rotationId, generation, itemId }) {
      const [[job]] = await pool.execute(`
        SELECT j.folder_id AS folderId, j.policy_version AS policyVersion, j.status,
               j.generation, CAST(j.executor_id AS CHAR) AS executorId,
               j.lease_expires_at > UTC_TIMESTAMP(3) AS leaseActive,
               m.role
        FROM Folder_Rotation_Job AS j
        INNER JOIN Folder_Membership AS m
          ON m.folder_id = j.folder_id AND m.user_id = ? AND m.status = 'ACTIVE' AND m.role IN (${roleListSql('prepareRotation')})
        WHERE j.rotation_id = ?
      `, [userId, rotationId]);
      if (!job) return { code: 'ROTATION_NOT_FOUND' };
      if (job.generation !== generation || job.status !== 'IN_PROGRESS'
          || Number(job.leaseActive) !== 1 || job.executorId !== String(userId)) {
        return { code: 'LEASE_EXPIRED' };
      }
      let sourceCiphertextSize = 0;
      if (itemId) {
        const [[src]] = await pool.execute(`
          SELECT r.ciphertext_size AS ciphertextSize
          FROM Document AS d
          INNER JOIN Document_Version AS v ON v.document_id = d.document_id
          INNER JOIN Crypto_Revision AS r ON r.version_id = v.version_id AND r.status = 'ACTIVE'
          WHERE d.folder_id = ? AND v.version_id = ?
        `, [job.folderId, itemId]);
        sourceCiphertextSize = Number(src?.ciphertextSize ?? 0);
      }
      return { ok: true, folderId: job.folderId, sourceCiphertextSize };
    },

    async readProgress(input) {
      return withJob(input, 'progress', async (connection, job) => {
        const preparation = { rotationId: input.rotationId, ...job };
        const counts = await readStagedCounts(connection, preparation);
        const awaitingOwner = isFullyStaged(counts) && await stagedKeysAreCurrent(connection, preparation);
        if (!mayCommit(job) && job.executorId !== input.userId) return { awaitingOwner };
        const [items] = await connection.query(`
          SELECT v.version_id AS itemId, d.document_name AS title, v.version_number AS versionNumber,
                 CASE WHEN r.revision_id IS NULL THEN 'PENDING' ELSE 'STAGED' END AS status
          FROM Document AS d
          INNER JOIN Document_Version AS v ON v.document_id = d.document_id
          LEFT JOIN Crypto_Revision AS r ON r.version_id = v.version_id
            AND r.rotation_id = ? AND r.rotation_generation = ? AND r.status = 'STAGED'
          WHERE d.folder_id = ?
          ORDER BY v.version_id LIMIT ?
        `, [input.rotationId, input.generation, job.folderId, PAGE_SIZE]);
        return { items, ...counts, awaitingOwner, canCommit: mayCommit(job) && awaitingOwner };
      });
    },

    listItems(input) {
      return withJob(input, 'review', async (connection, job) => {
        const { recipients, missing } = await resolveRecipients(connection, job.folderId);
        if (missing.length) return { code: 'RECIPIENT_KEY_MISSING' };
        const signer = await readActiveSigner(connection, input.userId);
        if (!signer) return { code: 'SIGNING_KEY_MISSING' };
        const [items] = await connection.query(`
          SELECT v.version_id AS itemId, d.document_id AS documentId, v.version_number AS versionNumber,
                 v.base_version_id AS baseVersionId, r.revision_id AS sourceRevisionId,
                 staged.revision_id AS stagedRevisionId
          FROM Document AS d
          INNER JOIN Document_Version AS v ON v.document_id = d.document_id
          INNER JOIN Crypto_Revision AS r ON r.version_id = v.version_id AND r.status = 'ACTIVE'
          LEFT JOIN Crypto_Revision AS staged ON staged.version_id = v.version_id
            AND staged.rotation_id = ? AND staged.rotation_generation = ? AND staged.status = 'STAGED'
          WHERE d.folder_id = ? AND v.version_id > ?
          ORDER BY v.version_id LIMIT ?
          FOR SHARE
        `, [input.rotationId, input.generation, job.folderId, input.after, PAGE_SIZE + 1]);
        return {
          rotationId: input.rotationId, generation: input.generation, folderId: job.folderId,
          policyVersion: job.policyVersion, signerKeyId: signer.keyId, recipients, items: items.slice(0, PAGE_SIZE),
          nextCursor: items.length > PAGE_SIZE ? items[PAGE_SIZE - 1].itemId : null,
        };
      });
    },

    readItemEvidence(input, staged) {
      return withJob(input, 'review', async (connection, job) => {
        const revisionFilter = staged
          ? "r.status = 'STAGED' AND r.rotation_id = ? AND r.rotation_generation = ?"
          : "r.status = 'ACTIVE'";
        const values = staged ? [input.rotationId, input.generation] : [];
        const [[row]] = await connection.execute(`
          SELECT d.document_id AS documentId, v.version_id AS versionId, v.author_key_id AS authorKeyId,
                 r.revision_id AS revisionId,
                 r.storage_object_key AS objectKey, r.signed_manifest AS signedManifest, r.signer_key_id AS signerKeyId,
                 e.recipient_key_id AS recipientKeyId, e.wrapped_dek AS wrappedDek
          FROM Document AS d
          INNER JOIN Document_Version AS v ON v.document_id = d.document_id
          INNER JOIN Crypto_Revision AS r ON r.version_id = v.version_id AND ${revisionFilter}
          INNER JOIN Folder_Membership AS m ON m.folder_id = d.folder_id AND m.user_id = ? AND m.status = 'ACTIVE'
          ${staged ? callerEnvelopeJoins.rotationResult : callerEnvelopeJoins.rotationSource}
          WHERE d.folder_id = ? AND v.version_id = ?
          FOR SHARE
        `, [...values, input.userId, job.folderId, input.itemId]);
        if (!row) return { code: 'ROTATION_ITEM_NOT_FOUND' };
        const evidence = await readRevisionEvidence(connection, keyDirectory, { ...row, folderId: job.folderId });
        return { ...evidence, objectKey: row.objectKey };
      });
    },

    stageItem(input) {
      return withJob(input, 'executor', async (connection, job) => {
        if (!await canReadRotationSources({ connection, userId: input.userId, rotationId: input.rotationId, ...job })) {
          return { code: 'ROTATION_SOURCE_UNAVAILABLE' };
        }
        const item = await readItem(connection, job.folderId, input.itemId);
        if (!item) return { code: 'ROTATION_ITEM_NOT_FOUND' };
        const [[existing]] = await connection.execute(`
          SELECT revision_id FROM Crypto_Revision WHERE rotation_id = ? AND rotation_generation = ? AND version_id = ?
          FOR SHARE
        `, [input.rotationId, input.generation, item.versionId]);
        if (existing) return { code: 'ROTATION_ITEM_ALREADY_STAGED' };
        if (input.manifest.revisionId === item.revisionId) return { code: 'MANIFEST_MISMATCH' };
        const { recipients, missing } = await resolveRecipients(connection, job.folderId);
        if (missing.length) return { code: 'RECIPIENT_KEY_MISSING' };
        const signer = await readActiveSigner(connection, input.userId);
        if (!signer) return { code: 'SIGNING_KEY_MISSING' };
        const { manifest: source } = parseJson(item.signedManifest);
        const context = {
          ...item, contextId: input.rotationId, folderId: job.folderId, policyVersion: job.policyVersion,
          revisionId: input.manifest.revisionId, userId: input.userId, signerKeyId: signer.keyId, recipients,
          rotation: {
            generation: input.generation, sourceRevisionId: item.revisionId, sourceManifestSha256: manifestDigest(source),
            authorRecordSha256: source.authorRecordSha256,
          },
        };
        const verified = verifyDocumentUpload({
          context, manifest: input.manifest, signature: input.signature, envelopes: input.envelopes,
          signerPublicJwk: signer.publicKeyJwk, ciphertext: input.ciphertext,
        });
        if (verified.code) return verified;
        if (input.manifest.ciphertextSha256 === source.ciphertextSha256) return { code: 'MANIFEST_MISMATCH' };
        const [[latest]] = await connection.execute(`
          SELECT revision_number AS number FROM Crypto_Revision
          WHERE version_id = ? ORDER BY revision_number DESC LIMIT 1 FOR UPDATE
        `, [item.versionId]);
        try {
          await connection.execute(`
            INSERT INTO Crypto_Revision (revision_id, version_id, revision_number, status, storage_object_key,
              ciphertext_size, ciphertext_sha256, nonce, policy_version, signed_manifest, signer_key_id, created_by,
              rotation_id, rotation_generation)
            VALUES (?, ?, ?, 'STAGED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, [
            context.revisionId, item.versionId, latest.number + 1, input.objectKey, input.ciphertext.size,
            input.ciphertext.sha256, verified.nonce, job.policyVersion,
            JSON.stringify({ manifest: input.manifest, signature: input.signature }), signer.keyId, input.userId,
            input.rotationId, input.generation,
          ]);
        } catch (error) {
          if (error.code === 'ER_DUP_ENTRY') return { code: 'ROTATION_REVISION_CONFLICT' };
          throw error;
        }
        await storeVerifiedEnvelopes(connection, context.revisionId, verified);
        if (input.reservedObject) {
          await connection.execute(
            'DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?',
            [input.objectKey],
          );
        }
        return { revisionId: context.revisionId };
      });
    },

    commit(input) {
      return withJob(input, 'owner', async (connection, job) => {
        const signer = await readActiveSigner(connection, input.userId);
        const executor = await readActiveSigner(connection, job.executorId);
        if (!signer || !executor) return { code: 'SIGNING_KEY_MISSING' };
        const { recipients, missing } = await resolveRecipients(connection, job.folderId);
        if (missing.length) return { code: 'RECIPIENT_KEY_MISSING' };
        const [rows] = await connection.execute(`
          SELECT v.version_id AS itemId, source.revision_id AS sourceRevisionId, source.signed_manifest AS sourceEvidence,
                 staged.revision_id AS revisionId, staged.signed_manifest AS stagedEvidence
          FROM Document AS d
          INNER JOIN Document_Version AS v ON v.document_id = d.document_id
          LEFT JOIN Crypto_Revision AS source ON source.version_id = v.version_id AND source.status = 'ACTIVE'
          LEFT JOIN Crypto_Revision AS staged ON staged.version_id = v.version_id
            AND staged.rotation_id = ? AND staged.rotation_generation = ? AND staged.status = 'STAGED'
          WHERE d.folder_id = ?
          ORDER BY v.version_id
          FOR UPDATE
        `, [input.rotationId, input.generation, job.folderId]);
        if (!rows.length || rows.some(({ sourceRevisionId, revisionId }) => !sourceRevisionId || !revisionId)) {
          return { code: 'ROTATION_INCOMPLETE' };
        }
        const results = [];
        for (const row of rows) {
          const { manifest: source } = parseJson(row.sourceEvidence);
          const { manifest: staged } = parseJson(row.stagedEvidence);
          const matches = staged.sourceRevisionId === row.sourceRevisionId
            && staged.sourceManifestSha256 === manifestDigest(source)
            && staged.signerKeyId === executor.keyId
            && matchesRecipientKeys(recipients, staged.recipients);
          if (!matches) return { code: 'ROTATION_RESULT_STALE' };
          results.push({ itemId: row.itemId, revisionId: row.revisionId, manifestSha256: manifestDigest(staged) });
        }
        const record = {
          purpose: 'DOCUMENT_ROTATION_COMMIT', rotationId: input.rotationId, generation: input.generation,
          folderId: job.folderId, policyVersion: job.policyVersion, actorUserId: input.userId,
          signerKeyId: signer.keyId, results,
        };
        if (!verifyManifestSignature(signer.publicKeyJwk, record, input.signature)) return { code: 'INVALID_SIGNATURE' };
        // The Owner may have reviewed an earlier snapshot. Re-check every
        // staged recipient and key under the commit locks before retiring sources.
        if (!await stagedKeysAreCurrent(connection, { rotationId: input.rotationId, ...job })) {
          return { code: 'ROTATION_RESULT_STALE' };
        }
        const [finished] = await connection.execute(`
          UPDATE Folder_Rotation_Job SET status = 'COMPLETED', finished_at = UTC_TIMESTAMP(3), lease_expires_at = NULL
          WHERE rotation_id = ? AND lease_expires_at > UTC_TIMESTAMP(3)
        `, [input.rotationId]);
        if (finished.affectedRows !== 1) return { code: 'LEASE_EXPIRED' };
        for (const row of rows) {
          const [retired] = await connection.execute(`
            UPDATE Crypto_Revision SET status = 'SUPERSEDED' WHERE revision_id = ? AND status = 'ACTIVE'
          `, [row.sourceRevisionId]);
          const [activated] = await connection.execute(`
            UPDATE Crypto_Revision SET status = 'ACTIVE', activated_at = UTC_TIMESTAMP(3)
            WHERE revision_id = ? AND status = 'STAGED' AND rotation_id = ? AND rotation_generation = ?
          `, [row.revisionId, input.rotationId, input.generation]);
          if (retired.affectedRows !== 1 || activated.affectedRows !== 1) return { code: 'ROTATION_RESULT_STALE' };
          await retireSupersededPayload(connection, {
            folderId: job.folderId, sourceRevisionId: row.sourceRevisionId, revisionId: row.revisionId,
          });
        }
        const out = { rotationId: input.rotationId, status: 'COMPLETED' };
        Object.defineProperty(out, '_audit', { value: { folderId: job.folderId }, enumerable: false });
        return out;
      });
    },
  };
}

module.exports = { canReadRotationSources, createMysqlRotationRepository };
