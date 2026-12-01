const { randomUUID } = require('node:crypto');
const { hasFolderPermission } = require('../folders/folder-router');
const { verifyDocumentUpload } = require('./document-manifest');

const PAGE_SIZE = 50;

const documentColumns = `
  d.document_id AS documentId, d.folder_id AS folderId, d.document_name AS documentName,
  d.category, CAST(d.original_uploader_id AS CHAR) AS originalUploaderId,
  d.current_version_id AS currentVersionId, v.version_number AS currentVersionNumber,
  r.ciphertext_size AS ciphertextSize, d.created_at AS createdAt, d.updated_at AS updatedAt
`;
const currentRevisionJoins = `
  LEFT JOIN Document_Version AS v ON v.version_id = d.current_version_id
  LEFT JOIN Crypto_Revision AS r ON r.version_id = v.version_id AND r.status = 'ACTIVE'
`;
const callerMembershipJoin = `
  INNER JOIN Folder_Membership AS m
    ON m.folder_id = d.folder_id AND m.user_id = ? AND m.status = 'ACTIVE'
`;
// Parameters: [userId, documentId].
const findDocumentQuery = `
  SELECT ${documentColumns}, m.role FROM Document AS d
  ${callerMembershipJoin} ${currentRevisionJoins}
  WHERE d.document_id = ?
`;

function parseJson(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function toNumber(value) {
  return value === null || value === undefined ? null : Number(value);
}

function toDocument(row) {
  return { ...row, currentVersionNumber: toNumber(row.currentVersionNumber), ciphertextSize: toNumber(row.ciphertextSize) };
}

function toMysqlDateTime(date) {
  return date.toISOString().slice(0, -1).replace('T', ' ');
}

// Same rule as the folders module's cryptoState: no rotation job for the current
// policy (null) or a COMPLETED job means ready; a deletion operation never is.
async function readFolderState(executor, folderId) {
  const [[row]] = await executor.execute(`
    SELECT p.policyVersion,
           (SELECT j.status FROM Folder_Rotation_Job AS j
            WHERE j.folder_id = ? AND j.policy_version = p.policyVersion) AS rotationStatus,
           EXISTS (SELECT 1 FROM Folder_Deletion_Operation AS o WHERE o.folder_id = ?) AS deleting
    FROM (SELECT MAX(policy_version) AS policyVersion FROM Folder_Policy WHERE folder_id = ?) AS p
  `, [folderId, folderId, folderId]);
  const policyVersion = Number(row?.policyVersion ?? 0);
  return { policyVersion, ready: isFolderReady(row) };
}

function isFolderReady(row) {
  const rotationStatus = row?.rotationStatus ?? null;
  return Number(row?.policyVersion ?? 0) > 0 && Number(row?.deleting ?? 1) === 0
    && (rotationStatus === null || rotationStatus === 'COMPLETED');
}

// Lock order for every write: Treatment_Folder, then Folder_Membership, then
// Upload_Context / Document. Matches the folders module.
async function lockMembership(connection, folderId, userId) {
  const [[folder]] = await connection.execute(
    'SELECT folder_id FROM Treatment_Folder WHERE folder_id = ? FOR UPDATE', [folderId],
  );
  if (!folder) return null;
  const [[membership]] = await connection.execute(`
    SELECT CAST(membership_id AS CHAR) AS membershipId, role, status
    FROM Folder_Membership WHERE folder_id = ? AND user_id = ? AND status = 'ACTIVE' FOR UPDATE
  `, [folderId, userId]);
  return membership ?? null;
}

async function findDocumentFolder(executor, documentId) {
  const [[row]] = await executor.execute(
    'SELECT folder_id AS folderId FROM Document WHERE document_id = ?', [documentId],
  );
  return row?.folderId ?? null;
}

const contextColumns = `
  context_id AS contextId, purpose, folder_id AS folderId, CAST(user_id AS CHAR) AS userId,
  document_id AS documentId, version_id AS versionId, revision_id AS revisionId,
  base_version_id AS baseVersionId, version_number AS versionNumber,
  policy_version AS policyVersion, signer_key_id AS signerKeyId, recipients,
  consumed_at AS consumedAt, expires_at <= UTC_TIMESTAMP(3) AS expired
`;

async function issueUploadContext(connection, { userId, folderId, request, keyDirectory, ttlSeconds }) {
  const membership = await lockMembership(connection, folderId, userId);
  if (!hasFolderPermission(membership, 'upload')) return { code: 'FORBIDDEN' };
  const state = await readFolderState(connection, folderId);
  if (!state.ready) return { code: 'FOLDER_NOT_READY' };
  const signer = await keyDirectory.getActiveSigningKey(connection, userId);
  if (!signer) return { code: 'SIGNING_KEY_MISSING' };
  let documentId = randomUUID();
  let versionNumber = 1;
  let baseVersionId = null;
  if (request.purpose === 'NEW_VERSION') {
    const [[document]] = await connection.execute(`
      SELECT current_version_id AS currentVersionId FROM Document
      WHERE document_id = ? AND folder_id = ? FOR UPDATE
    `, [request.documentId, folderId]);
    if (!document) return { code: 'DOCUMENT_NOT_FOUND' };
    if (document.currentVersionId !== request.baseVersionId) {
      return { code: 'VERSION_CONFLICT', currentVersionId: document.currentVersionId };
    }
    const [[latest]] = await connection.execute(
      'SELECT MAX(version_number) AS versionNumber FROM Document_Version WHERE document_id = ?', [request.documentId],
    );
    documentId = request.documentId;
    versionNumber = Number(latest.versionNumber) + 1;
    baseVersionId = request.baseVersionId;
  }
  const [members] = await connection.execute(`
    SELECT CAST(membership_id AS CHAR) AS membershipId, CAST(user_id AS CHAR) AS userId
    FROM Folder_Membership WHERE folder_id = ? AND status = 'ACTIVE' ORDER BY user_id
  `, [folderId]);
  const recipients = [];
  const missing = [];
  for (const member of members) {
    const key = await keyDirectory.getActiveEncryptionKey(connection, member.userId);
    if (!key) missing.push(member.userId);
    else recipients.push({ userId: member.userId, membershipId: member.membershipId, keyId: key.keyId, fingerprint: key.fingerprint, publicKeyJwk: key.publicKeyJwk });
  }
  if (missing.length) return { code: 'RECIPIENT_KEY_MISSING', userIds: missing };
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  const context = {
    contextId: randomUUID(), purpose: request.purpose, folderId, documentId,
    versionId: randomUUID(), revisionId: randomUUID(), versionNumber, baseVersionId,
    policyVersion: state.policyVersion, signerKeyId: signer.keyId, expiresAt: expiresAt.toISOString(),
  };
  const storedRecipients = recipients.map(({ publicKeyJwk, ...recipient }) => recipient);
  await connection.execute(`
    INSERT INTO Upload_Context (context_id, folder_id, user_id, purpose, document_id, version_id,
      revision_id, base_version_id, version_number, policy_version, signer_key_id, recipients, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    context.contextId, folderId, userId, context.purpose, documentId, context.versionId,
    context.revisionId, baseVersionId, versionNumber, context.policyVersion, signer.keyId,
    JSON.stringify(storedRecipients), toMysqlDateTime(expiresAt),
  ]);
  return { ...context, recipients };
}

async function publishVersion(connection, input, keyDirectory, resolvedFolderId) {
  const { userId, purpose } = input;
  const hidden = purpose === 'NEW_VERSION' ? { code: 'DOCUMENT_NOT_FOUND' } : { code: 'FORBIDDEN' };
  const folderId = purpose === 'NEW_VERSION' ? resolvedFolderId : input.folderId;
  if (!folderId) return hidden;
  const membership = await lockMembership(connection, folderId, userId);
  if (!membership) return hidden;
  if (!hasFolderPermission(membership, 'upload')) return { code: 'FORBIDDEN' };
  const [[stored]] = await connection.execute(`
    SELECT ${contextColumns} FROM Upload_Context
    WHERE context_id = ? AND folder_id = ? AND user_id = ? FOR UPDATE
  `, [input.contextId, folderId, userId]);
  if (!stored || stored.purpose !== purpose
      || (purpose === 'NEW_VERSION' && stored.documentId !== input.documentId)) {
    return { code: 'CONTEXT_NOT_FOUND' };
  }
  if (stored.consumedAt) return { code: 'CONTEXT_USED' };
  if (Number(stored.expired)) return { code: 'CONTEXT_EXPIRED' };
  const context = { ...stored, recipients: parseJson(stored.recipients) };
  const state = await readFolderState(connection, folderId);
  if (!state.ready) return { code: 'FOLDER_NOT_READY' };
  if (state.policyVersion !== Number(context.policyVersion)) return { code: 'CONTEXT_STALE' };
  const signer = await keyDirectory.getActiveSigningKey(connection, userId);
  if (!signer || signer.keyId !== context.signerKeyId) return { code: 'SIGNING_KEY_MISSING' };
  for (const recipient of context.recipients) {
    const key = await keyDirectory.getActiveEncryptionKey(connection, recipient.userId);
    if (key?.keyId !== recipient.keyId) return { code: 'CONTEXT_STALE' };
  }
  const verified = verifyDocumentUpload({
    context,
    manifest: input.manifest,
    signature: input.signature,
    envelopes: input.envelopes,
    signerPublicJwk: signer.publicKeyJwk,
    ciphertext: { sha256: input.ciphertextSha256, size: input.ciphertextSize },
  });
  if (verified.code) return verified;
  if (purpose === 'NEW_VERSION') {
    const [[document]] = await connection.execute(
      'SELECT current_version_id AS currentVersionId FROM Document WHERE document_id = ? AND folder_id = ? FOR UPDATE',
      [context.documentId, folderId],
    );
    if (!document) return { code: 'DOCUMENT_NOT_FOUND' };
    if (document.currentVersionId !== context.baseVersionId) {
      return { code: 'VERSION_CONFLICT', currentVersionId: document.currentVersionId };
    }
  } else {
    await connection.execute(`
      INSERT INTO Document (document_id, folder_id, document_name, category, original_uploader_id)
      VALUES (?, ?, ?, ?, ?)
    `, [context.documentId, folderId, input.documentName, input.category, userId]);
  }
  const versionNumber = Number(context.versionNumber);
  await connection.execute(`
    INSERT INTO Document_Version (version_id, document_id, version_number, base_version_id,
      created_by, author_key_id, mime_type)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `, [context.versionId, context.documentId, versionNumber, context.baseVersionId, userId, signer.keyId, input.mimeType]);
  await connection.execute(`
    INSERT INTO Crypto_Revision (revision_id, version_id, revision_number, status, storage_object_key,
      ciphertext_size, ciphertext_sha256, nonce, policy_version, signed_manifest, signer_key_id,
      created_by, activated_at)
    VALUES (?, ?, 1, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))
  `, [
    context.revisionId, context.versionId, input.objectKey, input.ciphertextSize, input.ciphertextSha256,
    verified.nonce, Number(context.policyVersion), JSON.stringify({ manifest: input.manifest, signature: input.signature }),
    signer.keyId, userId,
  ]);
  for (const envelope of verified.envelopes) {
    await connection.execute(`
      INSERT INTO DEK_Envelope (revision_id, recipient_user_id, recipient_membership_id, recipient_key_id, wrapped_dek)
      VALUES (?, ?, ?, ?, ?)
    `, [context.revisionId, envelope.userId, envelope.membershipId, envelope.keyId, envelope.wrappedDek]);
  }
  await connection.execute(
    'UPDATE Document SET current_version_id = ?, updated_at = UTC_TIMESTAMP(3) WHERE document_id = ?',
    [context.versionId, context.documentId],
  );
  if (input.reservedObject) {
    await connection.execute(
      'DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?',
      [input.objectKey],
    );
  }
  const [consumed] = await connection.execute(
    'UPDATE Upload_Context SET consumed_at = UTC_TIMESTAMP(3) WHERE context_id = ? AND consumed_at IS NULL',
    [context.contextId],
  );
  if (consumed.affectedRows !== 1) throw new Error('Upload context was consumed concurrently');
  return { documentId: context.documentId, versionId: context.versionId, revisionId: context.revisionId, versionNumber };
}

// Shared start of document writes: folderId is resolved on the pool BEFORE BEGIN
// so no non-locking SELECT ever creates an InnoDB REPEATABLE READ snapshot before
// Treatment_Folder FOR UPDATE is held. Inside the transaction we lock folder ->
// membership -> document (re-checking folder_id under lock).
async function lockDocumentForAction(connection, userId, folderId, documentId, action) {
  if (!folderId) return { code: 'DOCUMENT_NOT_FOUND' };
  const membership = await lockMembership(connection, folderId, userId);
  if (!membership) return { code: 'DOCUMENT_NOT_FOUND' };
  if (!hasFolderPermission(membership, action)) return { code: 'FORBIDDEN' };
  const [[document]] = await connection.execute(
    'SELECT document_id FROM Document WHERE document_id = ? AND folder_id = ? FOR UPDATE',
    [documentId, folderId],
  );
  if (!document) return { code: 'DOCUMENT_NOT_FOUND' };
  return { folderId };
}

async function updateMetadata(connection, userId, folderId, documentId, changes) {
  const locked = await lockDocumentForAction(connection, userId, folderId, documentId, 'updateDocument');
  if (locked.code) return locked;
  const columns = [];
  const values = [];
  if (changes.documentName !== undefined) {
    columns.push('document_name = ?');
    values.push(changes.documentName);
  }
  if (changes.category !== undefined) {
    columns.push('category = ?');
    values.push(changes.category);
  }
  await connection.execute(
    `UPDATE Document SET ${columns.join(', ')}, updated_at = UTC_TIMESTAMP(3) WHERE document_id = ?`,
    [...values, documentId],
  );
  const [[row]] = await connection.execute(findDocumentQuery, [userId, documentId]);
  return toDocument(row);
}

async function removeDocument(connection, userId, folderId, documentId) {
  const locked = await lockDocumentForAction(connection, userId, folderId, documentId, 'deleteDocument');
  if (locked.code) return locked;
  const state = await readFolderState(connection, locked.folderId);
  if (!state.ready) return { code: 'FOLDER_NOT_READY' };
  // Locking read (FOR UPDATE) forces an InnoDB current read after Treatment_Folder
  // and Document locks are held, preventing REPEATABLE READ snapshot skew from
  // missing revisions committed concurrently before lock acquisition.
  const [objects] = await connection.execute(`
    SELECT r.storage_object_key AS objectKey FROM Crypto_Revision AS r
    INNER JOIN Document_Version AS v ON v.version_id = r.version_id
    WHERE v.document_id = ?
    FOR UPDATE
  `, [documentId]);
  // Durably record every ciphertext object key in the cleanup outbox BEFORE deleting
  // Crypto_Revision rows and committing, so a storage outage or process crash after
  // commit can never orphan ciphertext objects.
  for (const { objectKey } of objects) {
    if (objectKey) {
      await connection.execute(`
        INSERT IGNORE INTO Pending_Object_Deletion (storage_object_key, folder_id, document_id)
        VALUES (?, ?, ?)
      `, [objectKey, locked.folderId, documentId]);
    }
  }
  await connection.execute(`
    DELETE e FROM DEK_Envelope AS e
    INNER JOIN Crypto_Revision AS r ON r.revision_id = e.revision_id
    INNER JOIN Document_Version AS v ON v.version_id = r.version_id
    WHERE v.document_id = ?
  `, [documentId]);
  await connection.execute(`
    DELETE r FROM Crypto_Revision AS r
    INNER JOIN Document_Version AS v ON v.version_id = r.version_id
    WHERE v.document_id = ?
  `, [documentId]);
  await connection.execute('UPDATE Document SET current_version_id = NULL WHERE document_id = ?', [documentId]);
  // Newest first, so base_version_id references never point at an already deleted row.
  await connection.execute('DELETE FROM Document_Version WHERE document_id = ? ORDER BY version_number DESC', [documentId]);
  await connection.execute('DELETE FROM Upload_Context WHERE document_id = ?', [documentId]);
  await connection.execute('DELETE FROM Document WHERE document_id = ?', [documentId]);
  const out = { objectKeys: objects.map(({ objectKey }) => objectKey) };
  Object.defineProperty(out, '_audit', { value: { folderId: locked.folderId, documentId }, enumerable: false });
  return out;
}

function createMysqlDocumentRepository(pool, { keyDirectory, uploadContextTtlSeconds = 600 } = {}) {
  if (!keyDirectory) throw new Error('keyDirectory is required');

  async function inTransaction(operation) {
    const connection = await pool.getConnection();
    let commitAttempted = false;
    try {
      await connection.beginTransaction();
      const result = await operation(connection);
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

  async function findReadableRevision(userId, versionId) {
    const [[row]] = await pool.execute(`
      SELECT v.version_id AS versionId, d.document_id AS documentId, d.folder_id AS folderId,
             v.author_key_id AS authorKeyId,
             m.role, m.status, p.policy_version AS policyVersion, j.status AS rotationStatus,
             o.folder_id IS NOT NULL AS deleting, r.revision_id AS revisionId,
             r.storage_object_key AS objectKey, r.ciphertext_size AS ciphertextSize,
             r.signer_key_id AS signerKeyId, r.signed_manifest AS signedManifest,
             e.recipient_key_id AS recipientKeyId, e.wrapped_dek AS wrappedDek
      FROM Document_Version AS v INNER JOIN Document AS d ON d.document_id = v.document_id
      ${callerMembershipJoin}
      LEFT JOIN Folder_Policy AS p ON p.folder_id = d.folder_id AND p.policy_version = (
        SELECT MAX(p2.policy_version) FROM Folder_Policy AS p2 WHERE p2.folder_id = d.folder_id
      )
      LEFT JOIN Folder_Rotation_Job AS j ON j.folder_id = p.folder_id AND j.policy_version = p.policy_version
      LEFT JOIN Folder_Deletion_Operation AS o ON o.folder_id = d.folder_id
      LEFT JOIN Crypto_Revision AS r ON r.version_id = v.version_id AND r.status = 'ACTIVE'
      LEFT JOIN DEK_Envelope AS e ON e.revision_id = r.revision_id
        AND e.recipient_user_id = m.user_id AND e.recipient_membership_id = m.membership_id
      WHERE v.version_id = ?
    `, [userId, versionId]);
    if (!hasFolderPermission(row, 'read')) return { code: 'VERSION_NOT_FOUND' };
    if (!isFolderReady(row)) return { code: 'FOLDER_NOT_READY' };
    if (!row.revisionId) return { code: 'VERSION_NOT_FOUND' };
    if (!row.recipientKeyId) return { code: 'ENVELOPE_NOT_AVAILABLE' };
    return row;
  }

  return {
    async listDocumentsForUser(userId, folderId, { query = '', category, page = 1 } = {}) {
      const [[membership]] = await pool.execute(`
        SELECT role, status FROM Folder_Membership
        WHERE folder_id = ? AND user_id = ? AND status = 'ACTIVE'
      `, [folderId, userId]);
      if (!hasFolderPermission(membership, 'read')) return { code: 'FORBIDDEN' };
      const filters = ['d.folder_id = ?'];
      const values = [folderId];
      if (query) {
        filters.push("d.document_name LIKE ? ESCAPE '!'");
        values.push('%' + query.replace(/[!%_]/g, '!$&') + '%');
      }
      if (category) {
        filters.push('d.category = ?');
        values.push(category);
      }
      const [rows] = await pool.query(`
        SELECT ${documentColumns} FROM Document AS d ${currentRevisionJoins}
        WHERE ${filters.join(' AND ')}
        ORDER BY d.updated_at DESC, d.document_id
        LIMIT ? OFFSET ?
      `, [...values, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE]);
      return {
        documents: rows.slice(0, PAGE_SIZE).map(toDocument),
        nextPage: rows.length > PAGE_SIZE ? page + 1 : null,
      };
    },

    async findDocumentForUser(userId, documentId) {
      const [[row]] = await pool.execute(findDocumentQuery, [userId, documentId]);
      return row ? toDocument(row) : null;
    },

    async listVersionsForUser(userId, documentId) {
      const [[document]] = await pool.execute(`
        SELECT d.current_version_id AS currentVersionId FROM Document AS d
        ${callerMembershipJoin}
        WHERE d.document_id = ?
      `, [userId, documentId]);
      if (!document) return null;
      const [rows] = await pool.execute(`
        SELECT v.version_id AS versionId, v.version_number AS versionNumber,
               v.base_version_id AS baseVersionId, CAST(v.created_by AS CHAR) AS createdBy,
               v.mime_type AS mimeType, r.ciphertext_size AS ciphertextSize, v.created_at AS createdAt
        FROM Document_Version AS v
        LEFT JOIN Crypto_Revision AS r ON r.version_id = v.version_id AND r.status = 'ACTIVE'
        WHERE v.document_id = ?
        ORDER BY v.version_number DESC
      `, [documentId]);
      return {
        versions: rows.map((row) => ({
          ...row,
          ciphertextSize: toNumber(row.ciphertextSize),
          isCurrent: row.versionId === document.currentVersionId,
        })),
      };
    },

    async getVersionManifestForUser(userId, versionId) {
      const access = await findReadableRevision(userId, versionId);
      if (access.code) return access;
      const signer = await keyDirectory.getSigningKeyById(pool, access.signerKeyId);
      const { manifest, signature } = parseJson(access.signedManifest);
      const result = {
        versionId: access.versionId,
        documentId: access.documentId,
        folderId: access.folderId,
        revisionId: access.revisionId,
        manifest,
        signature,
        signer: { userId: signer.userId, keyId: signer.keyId, publicKeyJwk: signer.publicKeyJwk },
        envelope: { keyId: access.recipientKeyId, wrappedDek: Buffer.from(access.wrappedDek).toString('base64url') },
      };
      if (access.authorKeyId) {
        const authorKey = access.authorKeyId === access.signerKeyId
          ? signer
          : await keyDirectory.getSigningKeyById(pool, access.authorKeyId);
        if (authorKey) {
          result.author = { userId: authorKey.userId, keyId: authorKey.keyId, publicKeyJwk: authorKey.publicKeyJwk };
        }
      }
      return result;
    },

    async canUploadToFolder(userId, folderId) {
      const [[membership]] = await pool.execute(`
        SELECT role, status FROM Folder_Membership
        WHERE folder_id = ? AND user_id = ? AND status = 'ACTIVE'
      `, [folderId, userId]);
      return hasFolderPermission(membership, 'upload');
    },

    async canUploadVersionForDocument(userId, documentId) {
      // Single joined query: returns DOCUMENT_NOT_FOUND for BOTH nonexistent documents AND
      // non-members (zero existence oracle), and FORBIDDEN only for active members lacking upload role.
      const [[row]] = await pool.execute(`
        SELECT m.role, m.status
        FROM Document AS d
        INNER JOIN Folder_Membership AS m
          ON m.folder_id = d.folder_id AND m.user_id = ? AND m.status = 'ACTIVE'
        WHERE d.document_id = ?
      `, [userId, documentId]);
      if (!row) return { code: 'DOCUMENT_NOT_FOUND' };
      return hasFolderPermission(row, 'upload') ? { ok: true } : { code: 'FORBIDDEN' };
    },

    async getVersionContentForUser(userId, versionId, revisionId) {
      const access = await findReadableRevision(userId, versionId);
      if (access.code) return access;
      if (revisionId && revisionId !== access.revisionId) {
        return { code: 'REVISION_CHANGED', revisionId: access.revisionId };
      }
      const out = { revisionId: access.revisionId, objectKey: access.objectKey, ciphertextSize: Number(access.ciphertextSize) };
      Object.defineProperty(out, '_audit', { value: { folderId: access.folderId, documentId: access.documentId }, enumerable: false });
      return out;
    },

    createUploadContext(userId, folderId, request) {
      return inTransaction((connection) => issueUploadContext(connection, {
        userId, folderId, request, keyDirectory, ttlSeconds: uploadContextTtlSeconds,
      }));
    },

    async publishUpload(input) {
      const resolvedFolderId = input.purpose === 'NEW_VERSION'
        ? await findDocumentFolder(pool, input.documentId)
        : input.folderId;
      if (!resolvedFolderId) {
        return input.purpose === 'NEW_VERSION' ? { code: 'DOCUMENT_NOT_FOUND' } : { code: 'FORBIDDEN' };
      }
      return inTransaction((connection) => publishVersion(connection, input, keyDirectory, resolvedFolderId));
    },

    async updateDocumentMetadata(userId, documentId, changes) {
      const folderId = await findDocumentFolder(pool, documentId);
      if (!folderId) return { code: 'DOCUMENT_NOT_FOUND' };
      return inTransaction((connection) => updateMetadata(connection, userId, folderId, documentId, changes));
    },

    async deleteDocument(userId, documentId) {
      const folderId = await findDocumentFolder(pool, documentId);
      if (!folderId) return { code: 'DOCUMENT_NOT_FOUND' };
      return inTransaction((connection) => removeDocument(connection, userId, folderId, documentId));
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

    async reserveObjectUpload({ objectKey, folderId = null, documentId = null }) {
      const resolvedFolderId = folderId ?? (documentId ? await findDocumentFolder(pool, documentId) : null);
      if (!resolvedFolderId) {
        return documentId ? { code: 'DOCUMENT_NOT_FOUND' } : { code: 'FORBIDDEN' };
      }
      return inTransaction(async (connection) => {
        // Shared folder lock serializes against beginFolderDeletion / executeFolderDeletion
        // finalize (Treatment_Folder FOR UPDATE) without blocking concurrent uploads.
        const [[folder]] = await connection.execute(
          'SELECT folder_id FROM Treatment_Folder WHERE folder_id = ? FOR SHARE',
          [resolvedFolderId],
        );
        if (!folder) return documentId ? { code: 'DOCUMENT_NOT_FOUND' } : { code: 'FORBIDDEN' };
        const [[deleting]] = await connection.execute(
          'SELECT 1 AS deleting FROM Folder_Deletion_Operation WHERE folder_id = ? LIMIT 1 FOR SHARE',
          [resolvedFolderId],
        );
        if (deleting) return { code: 'FOLDER_NOT_READY' };
        await connection.execute(`
          INSERT INTO Pending_Object_Deletion (storage_object_key, folder_id, document_id, next_retry_at)
          VALUES (?, ?, NULL, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 15 MINUTE))
        `, [objectKey, resolvedFolderId]);
        return { ok: true, folderId: resolvedFolderId };
      });
    },

    async acknowledgeObjectDeleted(objectKey) {
      await pool.execute(
        'DELETE FROM Pending_Object_Deletion WHERE storage_object_key = ?',
        [objectKey],
      );
    },

    async enqueuePendingObjectDeletion({ objectKey, folderId = null, documentId = null }) {
      if (!objectKey) return;
      await pool.execute(`
        INSERT INTO Pending_Object_Deletion (storage_object_key, folder_id, document_id, next_retry_at)
        VALUES (?, ?, ?, UTC_TIMESTAMP(3))
        ON DUPLICATE KEY UPDATE next_retry_at = UTC_TIMESTAMP(3)
      `, [objectKey, folderId, documentId]);
    },
  };
}

module.exports = { createMysqlDocumentRepository };
