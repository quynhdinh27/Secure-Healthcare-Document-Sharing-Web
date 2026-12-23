// One-time backfill for rotations completed before superseded payloads were queued.
// Run without flags first. Only --apply changes the DB. The worker owns file deletion.
const { loadConfig, loadDotEnv } = require('../src/config');
const { createLocalObjectStorage } = require('../src/storage/local-object-storage');
const { resolveRecipients, matchesRecipientSnapshot } = require('../src/kmdm/folder-recipients');
const { sha256Hex, verifyDocumentUpload } = require('../src/kmdm/verify-document-manifest');
const { readFolderState } = require('../src/kmdm/session-coordinator');
const { isLatestRotationSql } = require('../src/kmdm/rotations/rotation-progress');
const { retireSupersededPayload } = require('../src/kmdm/rotations/retire-revision');

function parseJson(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

async function verifiedReplacement(connection, storage, { folderId, sourceRevisionId }, apply) {
  if (apply) {
    const [[folder]] = await connection.execute(
      'SELECT folder_id FROM Treatment_Folder WHERE folder_id = ? FOR UPDATE', [folderId],
    );
    if (!folder) return null;
  }
  const state = await readFolderState(connection, folderId);
  if (!state.ready) return null;
  const [[row]] = await connection.execute(`
    SELECT live.revision_id AS revisionId, live.storage_object_key AS objectKey,
           live.ciphertext_sha256 AS digest, live.ciphertext_size AS size, live.nonce,
           live.signed_manifest AS evidence, prior.signed_manifest AS priorEvidence,
           live.version_id AS versionId, v.document_id AS documentId, v.version_number AS versionNumber,
           v.base_version_id AS baseVersionId, live.policy_version AS policyVersion,
           CAST(live.created_by AS CHAR) AS userId, live.signer_key_id AS signerKeyId,
           k.public_key_jwk AS signer, live.rotation_id AS contextId, live.rotation_generation AS generation
    FROM Crypto_Revision AS prior
    INNER JOIN Crypto_Revision AS live ON live.version_id = prior.version_id
      AND live.status = 'ACTIVE' AND live.revision_number > prior.revision_number
    INNER JOIN Document_Version AS v ON v.version_id = live.version_id
    INNER JOIN Document AS d ON d.document_id = v.document_id
    INNER JOIN Folder_Rotation_Job AS j ON j.rotation_id = live.rotation_id AND j.folder_id = d.folder_id
      AND j.generation = live.rotation_generation AND j.status = 'COMPLETED' AND j.policy_version = live.policy_version
    INNER JOIN User_Key AS k ON k.key_id = live.signer_key_id AND k.user_id = live.created_by AND k.purpose = 'SIGNING'
    WHERE prior.revision_id = ? AND prior.status = 'SUPERSEDED' AND d.folder_id = ?
      AND live.policy_version = ? AND ${isLatestRotationSql}
      AND EXISTS (SELECT 1 FROM DEK_Envelope WHERE revision_id = prior.revision_id)
      AND NOT EXISTS (SELECT 1 FROM Pending_Object_Deletion
                      WHERE storage_object_key IN (prior.storage_object_key, live.storage_object_key))
    ${apply ? 'FOR UPDATE' : ''}
  `, [sourceRevisionId, folderId, state.policyVersion]);
  if (!row) return null;

  const { recipients, missing } = await resolveRecipients(connection, folderId);
  if (missing.length || !recipients.length) return null;
  const [stored] = await connection.execute(`
    SELECT CAST(recipient_user_id AS CHAR) AS userId, CAST(recipient_membership_id AS CHAR) AS membershipId,
           recipient_key_id AS keyId, wrapped_dek AS wrappedDek
    FROM DEK_Envelope WHERE revision_id = ? ORDER BY recipient_user_id ${apply ? 'FOR SHARE' : ''}
  `, [row.revisionId]);
  if (!matchesRecipientSnapshot(recipients, stored)) return null;

  const bytes = await storage.get(row.objectKey).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'INVALID_OBJECT_KEY') return null;
    throw error;
  });
  if (!bytes || bytes.length !== Number(row.size) || sha256Hex(bytes) !== row.digest) return null;
  const { manifest, signature } = parseJson(row.evidence) ?? {};
  const prior = parseJson(row.priorEvidence)?.manifest;
  if (!manifest || !prior?.authorRecordSha256 || prior.revisionId !== sourceRevisionId
    || prior.versionId !== row.versionId || prior.documentId !== row.documentId || prior.folderId !== folderId) return null;
  // Several older revisions can share a single replacement. Check the immutable
  // author record across all of them, not just the immediate predecessor.
  const result = verifyDocumentUpload({
    context: {
      ...row, folderId, recipients,
      rotation: { generation: row.generation, authorRecordSha256: prior.authorRecordSha256 },
    },
    manifest, signature, signerPublicJwk: parseJson(row.signer),
    ciphertext: { sha256: row.digest, size: bytes.length },
    envelopes: stored.map(({ userId, keyId, wrappedDek }) => ({ userId, keyId, wrappedDek: wrappedDek.toString('base64url') })),
  });
  return !result.code && result.nonce.equals(row.nonce) ? row.revisionId : null;
}

async function retireSuperseded(connection, storage, { apply = false } = {}) {
  const [candidates] = await connection.execute(`
    SELECT d.folder_id AS folderId, r.revision_id AS sourceRevisionId
    FROM Crypto_Revision AS r
    INNER JOIN Document_Version AS v ON v.version_id = r.version_id
    INNER JOIN Document AS d ON d.document_id = v.document_id
    WHERE r.status = 'SUPERSEDED' AND EXISTS (SELECT 1 FROM DEK_Envelope WHERE revision_id = r.revision_id)
    ORDER BY d.folder_id, r.version_id, r.revision_number
  `);
  const counts = { candidates: candidates.length, eligible: 0, skipped: 0, queued: 0 };
  for (const candidate of candidates) {
    if (apply) await connection.beginTransaction();
    try {
      const revisionId = await verifiedReplacement(connection, storage, candidate, apply);
      if (revisionId) counts.eligible++;
      else counts.skipped++;
      if (apply && revisionId) {
        await retireSupersededPayload(connection, { ...candidate, revisionId });
        counts.queued++;
      }
      if (apply) await connection.commit();
    } catch (error) {
      if (apply) await connection.rollback();
      throw error;
    }
  }
  return counts;
}

async function main() {
  const flags = process.argv.slice(2);
  if (flags.length && (flags.length !== 1 || flags[0] !== '--apply')) {
    throw new Error('Usage: node scripts/retire-superseded.cjs [--apply]');
  }
  loadDotEnv();
  const { db, storage } = loadConfig();
  const connection = await require('mysql2/promise').createConnection(db);
  try {
    const store = createLocalObjectStorage({ rootDir: storage.dir });
    console.log(await retireSuperseded(connection, store, { apply: flags.includes('--apply') }));
  } finally {
    await connection.end();
  }
}

if (require.main === module) main().catch((error) => {
  console.error('Backfill failed', error.code ?? 'CHECK_CONFIGURATION_OR_DATA');
  process.exitCode = 1;
});

module.exports = { retireSuperseded };
