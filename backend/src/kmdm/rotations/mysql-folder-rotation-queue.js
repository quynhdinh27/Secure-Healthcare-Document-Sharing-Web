const { randomUUID } = require('node:crypto');

// The caller holds the folder lock for the duration of the transaction.
async function cancelMysqlFolderRotations(connection, folderId) {
  await connection.execute(`
    UPDATE Folder_Rotation_Job SET status = 'CANCELLED', finished_at = UTC_TIMESTAMP(3)
    WHERE folder_id = ?
      AND status IN ('PENDING', 'IN_PROGRESS', 'WAITING_FOR_CLIENT',
                     'WAITING_FOR_KEY', 'WAITING_FOR_OWNER')
  `, [folderId]);
}

const missingEncryptionKeySql = (folderId) => `EXISTS (
  SELECT 1 FROM Folder_Membership AS fm
  INNER JOIN \`User\` AS recipient ON recipient.user_id = fm.user_id AND recipient.account_status = 'ACTIVE'
  LEFT JOIN User_Key AS enc ON enc.user_id = fm.user_id
    AND enc.purpose = 'ENCRYPTION' AND enc.status = 'ACTIVE'
  WHERE fm.folder_id = ${folderId} AND fm.status = 'ACTIVE' AND enc.key_id IS NULL
)`;

const effectiveRotationStatusSql = `CASE
  WHEN j.status = 'WAITING_FOR_KEY' AND NOT ${missingEncryptionKeySql('j.folder_id')} THEN 'PENDING'
  ELSE j.status END`;

async function queueMysqlFolderRotation({ connection, folderId, policyVersion, ownerId, action }) {
  await cancelMysqlFolderRotations(connection, folderId);
  const [[{ hasDocuments, missingKey }]] = await connection.execute(`
    SELECT EXISTS (SELECT 1 FROM Document WHERE folder_id = ?) AS hasDocuments,
           ${missingEncryptionKeySql('?')} AS missingKey
  `, [folderId, folderId]);
  const status = Number(hasDocuments) === 0 ? 'COMPLETED'
    : Number(missingKey) === 1 ? 'WAITING_FOR_KEY' : 'PENDING';
  const rotationId = randomUUID();
  await connection.execute(`
    INSERT INTO Folder_Rotation_Job (rotation_id, folder_id, policy_version, requested_by, action, status, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, IF(? = 'COMPLETED', UTC_TIMESTAMP(3), NULL))
  `, [rotationId, folderId, policyVersion, ownerId, action, status, status]);
  return rotationId;
}

module.exports = { cancelMysqlFolderRotations, queueMysqlFolderRotation, missingEncryptionKeySql, effectiveRotationStatusSql };
