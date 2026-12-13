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

function folderCryptoState(rotationStatus, leaseExpired, awaitingOwner) {
  switch (rotationStatus) {
    case 'PENDING':
      return 'ROTATING';
    case 'IN_PROGRESS':
      if (Number(awaitingOwner) === 1) return 'WAITING_FOR_OWNER';
      return Number(leaseExpired) === 1 ? 'WAITING_FOR_CLIENT' : 'ROTATING';
    case 'WAITING_FOR_CLIENT':
    case 'WAITING_FOR_KEY':
    case 'WAITING_FOR_OWNER':
    case 'FAILED':
      return rotationStatus;
    case 'COMPLETED':
      return 'READY';
    default:
      return null;
  }
}

module.exports = { folderCryptoState, isFolderReady, readFolderState };
