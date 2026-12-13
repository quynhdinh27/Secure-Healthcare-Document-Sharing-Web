async function resolveUploadRecipients(connection, folderId, keyDirectory) {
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
  return { recipients, missing };
}

async function readRotationRecipients(connection, folderId) {
  // Lock account and key rows while staging or publishing. Key activation uses an exclusive account lock.
  const [rows] = await connection.execute(`
    SELECT CAST(m.user_id AS CHAR) AS userId, CAST(m.membership_id AS CHAR) AS membershipId,
           k.key_id AS keyId, k.fingerprint, k.public_key_jwk AS publicKeyJwk
    FROM Folder_Membership AS m
    INNER JOIN \`User\` AS u ON u.user_id = m.user_id
    LEFT JOIN User_Key AS k ON k.user_id = u.user_id AND u.account_status = 'ACTIVE'
      AND k.purpose = 'ENCRYPTION' AND k.status = 'ACTIVE'
    WHERE m.folder_id = ? AND m.status = 'ACTIVE'
    ORDER BY m.user_id
    FOR SHARE
  `, [folderId]);
  if (rows.some(({ keyId }) => !keyId)) return null;
  return rows.map((row) => ({ ...row, publicKeyJwk: typeof row.publicKeyJwk === 'string' ? JSON.parse(row.publicKeyJwk) : row.publicKeyJwk }));
}

module.exports = { readRotationRecipients, resolveUploadRecipients };
