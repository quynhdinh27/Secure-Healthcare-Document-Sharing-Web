// The caller must hold the folder and both revision locks in the same transaction.
// Keep signed manifests, author evidence and Document_Version intact. A historical
// storage_object_key identifies the old object for audit, never for downloads.
async function retireSupersededPayload(connection, { folderId, sourceRevisionId, revisionId }) {
  const [queued] = await connection.execute(`
    INSERT INTO Pending_Object_Deletion (storage_object_key, folder_id, document_id, next_retry_at)
    SELECT prior.storage_object_key, d.folder_id, NULL, UTC_TIMESTAMP(3)
    FROM Crypto_Revision AS prior
    INNER JOIN Crypto_Revision AS live ON live.version_id = prior.version_id
      AND live.status = 'ACTIVE' AND live.revision_number > prior.revision_number
    INNER JOIN Document_Version AS v ON v.version_id = prior.version_id
    INNER JOIN Document AS d ON d.document_id = v.document_id
    WHERE prior.status = 'SUPERSEDED' AND prior.revision_id = ? AND live.revision_id = ?
      AND d.folder_id = ?
      AND EXISTS (SELECT 1 FROM DEK_Envelope WHERE revision_id = live.revision_id)
  `, [sourceRevisionId, revisionId, folderId]);
  // A missing replacement or a queue failure must abort the entire switch.
  if (queued.affectedRows !== 1) throw new Error('Could not schedule superseded revision');
  await connection.execute('DELETE FROM DEK_Envelope WHERE revision_id = ?', [sourceRevisionId]);
}

module.exports = { retireSupersededPayload };
