const { roleListSql } = require('../access-policy');
const { createHash, createPublicKey, randomUUID } = require('node:crypto');
const { issueKeyChallenge, verifyKeyChallenge } = require('./key-challenges');
const { isBackupFormat, validateEncryptedBackup, verifyBackupReplacement } = require('./key-backup');
const { fingerprintPublicJwk } = require('./mysql-key-directory');
const { revokeMysqlUserSessions } = require('../../auth/mysql-session-repository');
const { cancelMysqlFolderRotations, missingEncryptionKeySql } = require('../rotations/mysql-folder-rotation-queue');
const { latestRotationIdSql } = require('../rotations/rotation-progress');

const publicColumns = `
  key_id AS keyId, purpose, public_key_jwk AS publicKeyJwk, status, created_at AS createdAt, revoked_at AS revokedAt
`;
const dbPurpose = { ENC: 'ENCRYPTION', SIGN: 'SIGNING' };
const algorithms = { ENC: 'RSA-OAEP-3072-SHA256', SIGN: 'ECDSA-P256-SHA256' };

function parseJson(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function toPublicKey(row) {
  const spki = createPublicKey({ key: parseJson(row.publicKeyJwk), format: 'jwk' }).export({ type: 'spki', format: 'der' });
  return {
    keyId: row.keyId, purpose: row.purpose === 'ENCRYPTION' ? 'ENC' : 'SIGN',
    publicKey: spki.toString('base64url'),
    publicKeyFingerprint: createHash('sha256').update(spki).digest('base64url'),
    status: row.status, createdAt: row.createdAt, revokedAt: row.revokedAt ?? null,
  };
}

function bindingFor(userId, key) {
  return {
    userId, keyId: key.keyId, purpose: key.purpose, publicKeyFingerprint: key.publicKeyFingerprint,
  };
}

// Shares the folder lock used by document publication and rotation commits. Scan
// active folders before inspecting envelopes so an in-flight upload is included.
async function lockMemberFolders(connection, userId) {
  const [folders] = await connection.execute(`
    SELECT f.folder_id AS folderId FROM Treatment_Folder AS f
    INNER JOIN Folder_Membership AS m ON m.folder_id = f.folder_id
    WHERE m.user_id = ? AND m.status = 'ACTIVE'
      AND NOT EXISTS (SELECT 1 FROM Folder_Deletion_Operation AS o WHERE o.folder_id = f.folder_id)
    ORDER BY f.folder_id FOR UPDATE
  `, [userId]);
  return folders;
}

async function unlockWaitingRotations(connection, folders) {
  for (const { folderId } of folders) {
    const [[job]] = await connection.execute(`
      SELECT ${latestRotationIdSql('p.folder_id', 'p.policy_version')} AS rotationId
      FROM Folder_Policy AS p WHERE p.folder_id = ?
      ORDER BY p.policy_version DESC LIMIT 1
    `, [folderId]);
    if (!job?.rotationId) continue;
    await connection.execute(`
      UPDATE Folder_Rotation_Job AS j SET status = 'PENDING'
      WHERE j.rotation_id = ? AND j.status = 'WAITING_FOR_KEY'
        AND NOT ${missingEncryptionKeySql('j.folder_id')}
    `, [job.rotationId]);
  }
}

async function queueCompromiseRotations(connection, { folders, userId, keyId }) {
  const rotationIds = [];
  for (const { folderId } of folders) {
    const [[affected]] = await connection.execute(`
      SELECT 1 AS affected FROM DEK_Envelope AS e
      INNER JOIN Crypto_Revision AS r ON r.revision_id = e.revision_id AND r.status = 'ACTIVE'
      INNER JOIN Document_Version AS v ON v.version_id = r.version_id
      INNER JOIN Document AS d ON d.document_id = v.document_id
      WHERE e.recipient_key_id = ? AND e.recipient_user_id = ? AND d.folder_id = ?
      LIMIT 1
    `, [keyId, userId, folderId]);
    if (!affected) continue;

    const [[policy]] = await connection.execute(`
      SELECT p.policy_version AS policyVersion, ${missingEncryptionKeySql('p.folder_id')} AS missingKey
      FROM Folder_Policy AS p WHERE p.folder_id = ?
      ORDER BY p.policy_version DESC LIMIT 1
    `, [folderId]);
    if (!policy) continue;
    await cancelMysqlFolderRotations(connection, folderId);
    // Two incidents can arrive in the same millisecond under the same policy.
    const [[previous]] = await connection.execute(`
      SELECT DATE_FORMAT(TIMESTAMPADD(MICROSECOND, 1000, created_at), '%Y-%m-%d %H:%i:%s.%f') AS nextCreatedAt
      FROM Folder_Rotation_Job WHERE folder_id = ? AND policy_version = ?
      ORDER BY created_at DESC, rotation_id DESC LIMIT 1
    `, [folderId, policy.policyVersion]);
    const rotationId = randomUUID();
    await connection.execute(`
      INSERT INTO Folder_Rotation_Job
        (rotation_id, folder_id, policy_version, requested_by, action, status, compromise_key_id, created_at)
      VALUES (?, ?, ?, ?, 'KEY_COMPROMISE', ?, ?, GREATEST(UTC_TIMESTAMP(3), COALESCE(?, UTC_TIMESTAMP(3))))
    `, [rotationId, folderId, policy.policyVersion, userId,
      Number(policy.missingKey) === 1 ? 'WAITING_FOR_KEY' : 'PENDING', keyId, previous?.nextCreatedAt ?? null]);
    rotationIds.push(rotationId);
  }
  return rotationIds;
}

function createMysqlKeyEnrollmentRepository(pool) {
  async function transactOnce(userId, operation) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [[user]] = await connection.execute(
        "SELECT user_id FROM \`User\` WHERE user_id = ? AND account_status = 'ACTIVE' FOR UPDATE", [userId],
      );
      const result = user ? await operation(connection) : { error: 'FORBIDDEN' };
      if (result.error) await connection.rollback();
      else await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async function transact(userId, operation) {
    // Rotation and document writes acquire the folder lock before reading keys.
    // Retry if InnoDB rolls back this account-first transaction to break that lock cycle.
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await transactOnce(userId, operation);
      } catch (error) {
        if (error.code !== 'ER_LOCK_DEADLOCK' || attempt === 3) throw error;
      }
    }
  }

  async function find(executor, userId, keyId, lock = false) {
    const [[row]] = await executor.execute(`
      SELECT ${publicColumns}, enrollment_challenge AS challenge,
             enrollment_response_hash AS responseHash, encrypted_backup AS backup
      FROM User_Key WHERE user_id = ? AND key_id = ?${lock ? ' FOR UPDATE' : ''}
    `, [userId, keyId]);
    return row;
  }

  return {
    async list(userId) {
      const [rows] = await pool.execute(`
        SELECT ${publicColumns},
        JSON_UNQUOTE(JSON_EXTRACT(k.encrypted_backup, '$.format')) AS backupFormat,
        CASE WHEN k.purpose = 'ENCRYPTION'
          AND k.status IN ('RETIRED', 'COMPROMISED') THEN (
          SELECT COALESCE(MAX(CASE WHEN m.role IN (${roleListSql('prepareRotation')}) AND j.status IN
            ('PENDING', 'IN_PROGRESS', 'WAITING_FOR_KEY', 'WAITING_FOR_CLIENT', 'WAITING_FOR_OWNER', 'FAILED')
            THEN 2 ELSE 1 END), 0)
          FROM DEK_Envelope AS e
          INNER JOIN Crypto_Revision AS r ON r.revision_id = e.revision_id AND r.status = 'ACTIVE'
          INNER JOIN Document_Version AS v ON v.version_id = r.version_id
          INNER JOIN Document AS d ON d.document_id = v.document_id
          INNER JOIN Folder_Membership AS m ON m.membership_id = e.recipient_membership_id
            AND m.folder_id = d.folder_id AND m.user_id = k.user_id AND m.status = 'ACTIVE'
          LEFT JOIN Folder_Rotation_Job AS j ON j.rotation_id = ${latestRotationIdSql('d.folder_id',
            '(SELECT MAX(p.policy_version) FROM Folder_Policy AS p WHERE p.folder_id = d.folder_id)')}
          WHERE e.recipient_key_id = k.key_id AND e.recipient_user_id = k.user_id
            AND NOT EXISTS (SELECT 1 FROM Folder_Deletion_Operation AS o WHERE o.folder_id = d.folder_id)
        ) ELSE 0 END AS activeEnvelopeUsage
        FROM User_Key AS k WHERE k.user_id = ? ORDER BY created_at DESC, key_id
      `, [userId]);
      return rows.map((row) => ({
        ...toPublicKey(row),
        backupFormat: isBackupFormat(row.backupFormat) ? row.backupFormat : null,
        hasActiveEnvelope: Number(row.activeEnvelopeUsage) > 0,
        neededForRotation: Number(row.activeEnvelopeUsage) === 2,
      }));
    },

    async register(userId, input) {
      let issued;
      const keyId = randomUUID();
      try {
        issued = issueKeyChallenge({ ...input, userId, keyId });
      } catch {
        return { error: 'INVALID_PUBLIC_KEY' };
      }
      const purpose = dbPurpose[input.purpose];
      const jwk = issued.publicKeyJwk;
      try {
        return await transact(userId, async (connection) => {
          const [[active]] = await connection.execute(`
            SELECT key_id FROM User_Key WHERE user_id = ? AND purpose = ? AND status = 'ACTIVE' FOR UPDATE
          `, [userId, purpose]);
          if (active) return { error: 'KEY_ALREADY_ACTIVE' };
          await connection.execute(`
            DELETE FROM User_Key WHERE user_id = ? AND purpose = ? AND status = 'PENDING_VERIFICATION'
          `, [userId, purpose]);
          await connection.execute(`
            INSERT INTO User_Key
              (key_id, user_id, purpose, algorithm, public_key_jwk, fingerprint, enrollment_challenge, enrollment_response_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `, [keyId, userId, purpose, algorithms[input.purpose], JSON.stringify(jwk),
            fingerprintPublicJwk(jwk), JSON.stringify(issued.challenge), issued.responseHash]);
          return { keyId, challenge: issued.challenge };
        });
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') return { error: 'KEY_ALREADY_REGISTERED' };
        throw error;
      }
    },

    saveBackup(userId, keyId, backup) {
      return transact(userId, async (connection) => {
        const row = await find(connection, userId, keyId, true);
        if (!row) return { error: 'KEY_NOT_FOUND' };
        if (row.status !== 'PENDING_VERIFICATION') return { error: 'KEY_NOT_PENDING' };
        if (!validateEncryptedBackup(backup, bindingFor(userId, toPublicKey(row)))) {
          return { error: 'INVALID_KEY_BACKUP' };
        }
        await connection.execute('UPDATE User_Key SET encrypted_backup = ? WHERE key_id = ?', [JSON.stringify(backup), keyId]);
        return { saved: true };
      });
    },

    async getBackup(userId, keyId) {
      const row = await find(pool, userId, keyId);
      if (!['ACTIVE', 'RETIRED', 'COMPROMISED'].includes(row?.status) || !row.backup) {
        return { error: 'KEY_BACKUP_NOT_FOUND' };
      }
      const key = toPublicKey(row);
      return { backup: parseJson(row.backup), binding: bindingFor(userId, key), publicKey: key.publicKey };
    },

    async reprotectBackups(userId, input, { sessionId, verifyReauth, recordAudit }) {
      if (!sessionId) return { error: 'UNAUTHENTICATED' };
      return transact(userId, async (connection) => {
        // Password reset locks the same account before revoking its sessions.
        // Recheck both the session and reauthentication after acquiring that lock.
        const [[session]] = await connection.execute(`
          SELECT u.account_type AS accountType,
            DATE_FORMAT(s.reauthenticated_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS reauthenticatedAt
          FROM User_Session AS s INNER JOIN \`User\` AS u ON u.user_id = s.user_id
          WHERE s.session_id = ? AND s.user_id = ?
            AND s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP(3) FOR UPDATE
        `, [sessionId, userId]);
        if (!session) return { error: 'UNAUTHENTICATED' };
        if (session.accountType !== 'STAFF') return { error: 'FORBIDDEN' };
        if (!await verifyReauth(session.reauthenticatedAt)) return { error: 'REAUTHENTICATION_REQUIRED' };

        const [rows] = await connection.execute(`
          SELECT ${publicColumns}, encrypted_backup AS backup FROM User_Key
          WHERE user_id = ? AND status = 'ACTIVE' ORDER BY key_id FOR UPDATE
        `, [userId]);
        const current = rows.map((row) => {
          const key = toPublicKey(row);
          return { binding: bindingFor(userId, key), publicKey: key.publicKey, backup: parseJson(row.backup) };
        });
        const result = verifyBackupReplacement(userId, current, input);
        if (result.error) return result;
        for (const { keyId, backup } of result.entries) {
          const [update] = await connection.execute(`
            UPDATE User_Key SET encrypted_backup = ?
            WHERE user_id = ? AND key_id = ? AND status = 'ACTIVE'
          `, [JSON.stringify(backup), userId, keyId]);
          if (update.affectedRows !== 1) return { error: 'KEY_BACKUP_CONFLICT' };
        }
        await recordAudit(rows.map(({ keyId }) => keyId), connection);
        return { saved: true };
      });
    },

    compromise(userId, keyId, { sessionId, recordAudit } = {}) {
      return transact(userId, async (connection) => {
        if (sessionId) {
          const [[session]] = await connection.execute(`
            SELECT session_id FROM User_Session WHERE session_id = ? AND user_id = ?
              AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP(3) FOR UPDATE
          `, [sessionId, userId]);
          if (!session) return { error: 'UNAUTHENTICATED' };
        }
        const row = await find(connection, userId, keyId, true);
        if (!row) return { error: 'KEY_NOT_FOUND' };
        if (row.status === 'COMPROMISED') {
          const [jobs] = await connection.execute(`
            SELECT rotation_id AS rotationId FROM Folder_Rotation_Job
            WHERE compromise_key_id = ? ORDER BY folder_id
          `, [keyId]);
          return { keyId, status: 'COMPROMISED', rotationIds: jobs.map((job) => job.rotationId) };
        }

        const encryptionIncident = row.purpose === 'ENCRYPTION' && row.status !== 'PENDING_VERIFICATION';
        const folders = encryptionIncident ? await lockMemberFolders(connection, userId) : [];
        await connection.execute(`
          UPDATE User_Key SET encrypted_backup = IF(status = 'PENDING_VERIFICATION', NULL, encrypted_backup),
            status = 'COMPROMISED', revoked_at = UTC_TIMESTAMP(3),
            enrollment_challenge = NULL, enrollment_response_hash = NULL
          WHERE key_id = ?
        `, [keyId]);

        const rotationIds = await queueCompromiseRotations(connection, { folders, userId, keyId });
        await revokeMysqlUserSessions(connection, userId, 'KEY_COMPROMISE');
        await recordAudit?.(rotationIds, connection);
        return { keyId, status: 'COMPROMISED', rotationIds };
      });
    },

    activate(userId, keyId, response) {
      return transact(userId, async (connection) => {
        const row = await find(connection, userId, keyId, true);
        if (!row) return { error: 'KEY_NOT_FOUND' };
        if (row.status !== 'PENDING_VERIFICATION' || !row.challenge) return { error: 'KEY_NOT_PENDING' };
        if (!row.backup) return { error: 'KEY_BACKUP_REQUIRED' };
        const key = toPublicKey(row);
        const challenge = parseJson(row.challenge);
        if (challenge.userId !== userId || challenge.keyId !== keyId || challenge.purpose !== key.purpose
          || !verifyKeyChallenge({ challenge, publicKey: key.publicKey, response, responseHash: row.responseHash })) {
          return { error: 'INVALID_KEY_PROOF' };
        }
        const folders = row.purpose === 'ENCRYPTION' ? await lockMemberFolders(connection, userId) : [];
        await connection.execute(`
          UPDATE User_Key SET status = 'ACTIVE', activated_at = UTC_TIMESTAMP(3),
            enrollment_challenge = NULL, enrollment_response_hash = NULL
          WHERE key_id = ?
        `, [keyId]);
        await unlockWaitingRotations(connection, folders);
        return { keyId, status: 'ACTIVE' };
      });
    },
  };
}

module.exports = { createMysqlKeyEnrollmentRepository };
