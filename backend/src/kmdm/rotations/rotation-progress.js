const stagedRevisionJoin = (rotationId, generation) => `
  LEFT JOIN Crypto_Revision AS r ON r.version_id = v.version_id
    AND r.rotation_id = ${rotationId} AND r.rotation_generation = ${generation} AND r.status = 'STAGED'
`;

function obsoleteStagedKeysQuery(executorId, rotationId, generation) {
  return `
    SELECT r.revision_id AS obsoleteRevision
    FROM Crypto_Revision AS r
    LEFT JOIN User_Key AS s ON s.key_id = r.signer_key_id
      AND s.user_id = ${executorId} AND s.purpose = 'SIGNING' AND s.status = 'ACTIVE'
    LEFT JOIN \`User\` AS signer ON signer.user_id = s.user_id AND signer.account_status = 'ACTIVE'
    LEFT JOIN DEK_Envelope AS e ON e.revision_id = r.revision_id
    LEFT JOIN User_Key AS k ON k.key_id = e.recipient_key_id
      AND k.user_id = e.recipient_user_id AND k.purpose = 'ENCRYPTION' AND k.status = 'ACTIVE'
    LEFT JOIN \`User\` AS recipient ON recipient.user_id = k.user_id AND recipient.account_status = 'ACTIVE'
    WHERE r.rotation_id = ${rotationId} AND r.rotation_generation = ${generation} AND r.status = 'STAGED'
      AND (signer.user_id IS NULL OR recipient.user_id IS NULL)`;
}

// Correlated to the current job (j) in folder and rotation list queries.
const rotationAwaitingOwnerSql = `CASE WHEN j.status = 'IN_PROGRESS' THEN (
  SELECT COUNT(*) > 0 AND COUNT(*) = COUNT(r.revision_id)
  FROM Document AS d
  INNER JOIN Document_Version AS v ON v.document_id = d.document_id
  ${stagedRevisionJoin('j.rotation_id', 'j.generation')}
  WHERE d.folder_id = j.folder_id
) AND NOT EXISTS (${obsoleteStagedKeysQuery('j.executor_id', 'j.rotation_id', 'j.generation')})
ELSE 0 END`;

async function readStagedCounts(connection, { rotationId, generation, folderId }) {
  const [[counts]] = await connection.execute(`
    SELECT COUNT(*) AS total, COUNT(r.revision_id) AS done
    FROM Document AS d
    INNER JOIN Document_Version AS v ON v.document_id = d.document_id
    ${stagedRevisionJoin('?', '?')}
    WHERE d.folder_id = ?
    FOR SHARE
  `, [rotationId, generation, folderId]);
  return { total: Number(counts.total), done: Number(counts.done) };
}

const isFullyStaged = ({ total, done }) => total > 0 && total === done;

async function stagedKeysAreCurrent(connection, { rotationId, generation, executorId }) {
  const [[obsolete]] = await connection.execute(`
    ${obsoleteStagedKeysQuery('?', '?', '?')}
    LIMIT 1 FOR SHARE
  `, [executorId, rotationId, generation]);
  return !obsolete;
}

module.exports = { readStagedCounts, isFullyStaged, stagedKeysAreCurrent, rotationAwaitingOwnerSql };
