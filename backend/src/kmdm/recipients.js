const { roleListSql } = require('./access-policy');
const parseJson = (value) => typeof value === 'string' ? JSON.parse(value) : value;

// Use the caller's transaction. Account locks serialize recipient selection with
// key activation. The numeric order here is also the order of the signed manifest.
async function resolveRecipients(connection, folderId, keyDirectory) {
  // Uploads use the injected directory. Rotation batches read all keys in one
  // locking query, including eligible members whose encryption key is missing.
  const keyColumns = keyDirectory ? '' : `,
    k.key_id AS keyId, k.fingerprint, k.public_key_jwk AS publicKeyJwk`;
  const keyJoin = keyDirectory ? '' : `
    LEFT JOIN User_Key AS k ON k.user_id = u.user_id
      AND k.purpose = 'ENCRYPTION' AND k.status = 'ACTIVE'`;
  const [members] = await connection.execute(`
    SELECT CAST(m.membership_id AS CHAR) AS membershipId, CAST(m.user_id AS CHAR) AS userId${keyColumns}
    FROM Folder_Membership AS m
    INNER JOIN \`User\` AS u ON u.user_id = m.user_id AND u.account_status = 'ACTIVE'
    ${keyJoin}
    WHERE m.folder_id = ? AND m.status = 'ACTIVE' AND m.role IN (${roleListSql('openDocument')})
    ORDER BY m.user_id FOR SHARE
  `, [folderId]);
  const recipients = [];
  const missing = [];
  for (const member of members) {
    const { userId, membershipId } = member;
    const key = keyDirectory ? await keyDirectory.getActiveEncryptionKey(connection, userId) : member;
    if (!key?.keyId) {
      missing.push(userId);
      continue;
    }
    recipients.push({
      userId, membershipId, keyId: key.keyId, fingerprint: key.fingerprint, publicKeyJwk: parseJson(key.publicKeyJwk),
    });
  }
  return { recipients, missing };
}

function recipientSnapshot(recipients) {
  return recipients.map(({ userId, membershipId, keyId, fingerprint }) => ({ userId, membershipId, keyId, fingerprint }));
}

// Signed manifests bind user + key. Upload contexts additionally bind the
// membership instance, so removing and re-adding a user invalidates the context.
function matchesRecipientKeys(recipients, expected) {
  return Array.isArray(expected) && recipients.length === expected.length
    && recipients.every(({ userId, keyId }, i) => userId === expected[i]?.userId && keyId === expected[i]?.keyId);
}

function matchesRecipientSnapshot(recipients, expected) {
  return matchesRecipientKeys(recipients, expected)
    && recipients.every(({ membershipId }, i) => membershipId === expected[i].membershipId);
}

async function readActiveSigner(connection, userId) {
  const [[row]] = await connection.execute(`
    SELECT k.key_id AS keyId, k.public_key_jwk AS publicKeyJwk
    FROM User_Key AS k
    INNER JOIN \`User\` AS u ON u.user_id = k.user_id AND u.account_status = 'ACTIVE'
    WHERE k.user_id = ? AND k.purpose = 'SIGNING' AND k.status = 'ACTIVE'
    FOR SHARE
  `, [userId]);
  return row && { ...row, publicKeyJwk: parseJson(row.publicKeyJwk) };
}

module.exports = { resolveRecipients, recipientSnapshot, matchesRecipientKeys, matchesRecipientSnapshot, readActiveSigner };
