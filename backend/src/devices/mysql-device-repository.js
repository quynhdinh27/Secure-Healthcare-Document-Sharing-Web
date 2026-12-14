const { randomUUID } = require('node:crypto');
const { withLockedSessionUser, findDeviceByToken } = require('../auth/mysql-session-repository');

const deviceColumns = `
  d.device_id AS deviceId, d.device_name AS name, d.created_at AS createdAt,
  d.last_active_at AS lastActiveAt, 'ACTIVE' AS status
`;

async function lockSession(connection, userId, sessionId) {
  const [[session]] = await connection.execute(`
    SELECT device_id AS deviceId, user_agent AS userAgent
    FROM User_Session WHERE user_id = ? AND session_id = ?
      AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP(3) FOR UPDATE
  `, [userId, sessionId]);
  return session;
}

function createMysqlDeviceRepository(pool) {
  return {
    async listDevices(userId, sessionId) {
      const [rows] = await pool.execute(`
        SELECT ${deviceColumns}, s.device_id <=> d.device_id AS isCurrent
        FROM User_Device AS d
        LEFT JOIN User_Session AS s ON s.session_id = ? AND s.user_id = d.user_id
          AND s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP(3)
        WHERE d.user_id = ? AND d.revoked_at IS NULL
        ORDER BY d.last_active_at DESC, d.device_id
      `, [sessionId, userId]);
      return rows.map((device) => ({ ...device, isCurrent: Number(device.isCurrent) === 1 }));
    },

    async registerDevice({ userId, sessionId, name, previousTokenHash, newTokenHash, record }) {
      return withLockedSessionUser(pool, userId, async (connection, user) => {
        const session = user?.accountStatus === 'ACTIVE' && await lockSession(connection, userId, sessionId);
        if (!session) return {};
        const tokenDeviceId = await findDeviceByToken(connection, userId, previousTokenHash);
        const existingId = session.deviceId ?? tokenDeviceId;
        const deviceId = existingId ?? randomUUID();
        const reuseToken = tokenDeviceId === deviceId;
        const tokenHash = reuseToken ? previousTokenHash : newTokenHash;
        if (existingId) {
          const [updated] = await connection.execute(`
            UPDATE User_Device
            SET device_name = ?, client_token_hash = ?, user_agent = ?, last_active_at = UTC_TIMESTAMP(3)
            WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL
          `, [name, tokenHash, session.userAgent, userId, deviceId]);
          if (!updated.affectedRows) return {};
        } else {
          await connection.execute(`
            INSERT INTO User_Device
              (device_id, user_id, client_token_hash, device_name, user_agent, created_at, last_active_at)
            VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
          `, [deviceId, userId, tokenHash, name, session.userAgent]);
        }
        await connection.execute('UPDATE User_Session SET device_id = ? WHERE session_id = ?', [deviceId, sessionId]);
        const [[device]] = await connection.execute(`
          SELECT ${deviceColumns} FROM User_Device AS d WHERE d.device_id = ?
        `, [deviceId]);
        await record?.(deviceId, connection);
        return { device: { ...device, isCurrent: true }, reuseToken };
      });
    },

    async revokeDevice({ userId, sessionId, deviceId, record }) {
      return withLockedSessionUser(pool, userId, async (connection, user) => {
        const session = user?.accountStatus === 'ACTIVE' && await lockSession(connection, userId, sessionId);
        if (!session) return { code: 'UNAUTHENTICATED' };
        const [updated] = await connection.execute(`
          UPDATE User_Device SET revoked_at = UTC_TIMESTAMP(3), client_token_hash = NULL
          WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL
        `, [userId, deviceId]);
        if (!updated.affectedRows) return { revoked: false };
        await connection.execute(`
          UPDATE User_Session SET revoked_at = UTC_TIMESTAMP(3), revoke_reason = 'DEVICE_REVOKED'
          WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL
        `, [userId, deviceId]);
        await record?.(connection);
        return { revoked: true, currentSessionRevoked: session.deviceId === deviceId };
      });
    },
  };
}

module.exports = { createMysqlDeviceRepository };
