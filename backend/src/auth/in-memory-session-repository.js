const { randomUUID } = require('node:crypto');

function createInMemorySessionRepository({ userRepository }) {
  const sessionsById = new Map();
  const sessionIdByTokenHash = new Map();
  const devices = new Map();

  function findDeviceByToken(userId, tokenHash) {
    if (!tokenHash) return null;
    return Array.from(devices.values()).find((device) =>
      device.userId === userId && device.tokenHash === tokenHash && device.revokedAt === null);
  }

  function isActive(session) {
    return session?.revokedAt === null && Date.parse(session.expiresAt) > Date.now();
  }

  function toDeviceDto({ deviceId, name, createdAt, lastActiveAt }, isCurrent) {
    return { deviceId, name, createdAt, lastActiveAt, status: 'ACTIVE', isCurrent };
  }

  return {
    createSession({
      sessionId, userId, tokenHash, csrfTokenHash, ttlMs, ipAddress = null, userAgent = null,
      expectedPasswordHash, deviceTokenHash = null,
    }) {
      return userRepository.withAccountLock(userId, (user) => {
        if (user?.accountStatus !== 'ACTIVE'
            || (expectedPasswordHash !== undefined && user.passwordHash !== expectedPasswordHash)) return null;

        const now = Date.now();
        const createdAt = new Date(now).toISOString();
        const expiresAt = new Date(now + ttlMs).toISOString();
        const device = findDeviceByToken(String(userId), deviceTokenHash);
        if (device) device.lastActiveAt = createdAt;
        const session = {
          sessionId,
          userId: String(userId),
          deviceId: device?.deviceId ?? null,
          tokenHash,
          csrfTokenHash,
          reauthenticatedAt: null,
          expiresAt,
          revokedAt: null,
          revokeReason: null,
          ipAddress: ipAddress == null ? null : String(ipAddress).slice(0, 45),
          userAgent: userAgent == null ? null : String(userAgent).slice(0, 255),
          createdAt,
          lastSeenAt: createdAt,
        };
        sessionsById.set(sessionId, session);
        sessionIdByTokenHash.set(tokenHash, sessionId);
        return { sessionId, userId: session.userId, expiresAt, createdAt };
      });
    },

    async listDevices(userId, sessionId) {
      const session = sessionsById.get(sessionId);
      const currentId = isActive(session) && session.userId === String(userId) ? session.deviceId : null;
      return Array.from(devices.values())
        .filter((device) => device.userId === String(userId) && device.revokedAt === null)
        .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt) || a.deviceId.localeCompare(b.deviceId))
        .map((device) => toDeviceDto(device, device.deviceId === currentId));
    },

    registerDevice({ userId, sessionId, name, previousTokenHash, newTokenHash, record }) {
      return userRepository.withAccountLock(userId, async (user) => {
        const session = sessionsById.get(sessionId);
        if (user?.accountStatus !== 'ACTIVE' || !isActive(session) || session.userId !== String(userId)) return {};
        const tokenDevice = findDeviceByToken(session.userId, previousTokenHash);
        const previous = devices.get(session.deviceId) ?? tokenDevice;
        const now = new Date().toISOString();
        const reuseToken = Boolean(previous && previous === tokenDevice);
        const device = {
          deviceId: previous?.deviceId ?? randomUUID(),
          userId: session.userId, name, userAgent: session.userAgent,
          tokenHash: reuseToken ? previousTokenHash : newTokenHash,
          createdAt: previous?.createdAt ?? now, lastActiveAt: now, revokedAt: null,
        };
        await record?.(device.deviceId);
        devices.set(device.deviceId, device);
        session.deviceId = device.deviceId;
        return { device: toDeviceDto(device, true), reuseToken };
      });
    },

    revokeDevice({ userId, sessionId, deviceId, record }) {
      return userRepository.withAccountLock(userId, async (user) => {
        const session = sessionsById.get(sessionId);
        if (user?.accountStatus !== 'ACTIVE' || !isActive(session) || session.userId !== String(userId)) {
          return { code: 'UNAUTHENTICATED' };
        }
        const device = devices.get(deviceId);
        if (device?.userId !== session.userId || device.revokedAt !== null) return { revoked: false };
        await record?.();
        device.revokedAt = new Date().toISOString();
        device.tokenHash = null;
        for (const linked of sessionsById.values()) {
          if (linked.userId === device.userId && linked.deviceId === deviceId && linked.revokedAt === null) {
            linked.revokedAt = device.revokedAt;
            linked.revokeReason = 'DEVICE_REVOKED';
          }
        }
        return { revoked: true, currentSessionRevoked: session.deviceId === deviceId };
      });
    },

    async findActiveSessionWithUserByTokenHash(tokenHash) {
      const sessionId = sessionIdByTokenHash.get(tokenHash);
      if (!sessionId) return null;
      const session = sessionsById.get(sessionId);
      if (!session || session.revokedAt !== null || Date.parse(session.expiresAt) <= Date.now()) {
        return null;
      }
      const user = await userRepository.findById(session.userId);
      if (!user || !isActive(session)) return null;
      return {
        session: {
          sessionId: session.sessionId,
          deviceId: session.deviceId,
          userId: session.userId,
          csrfTokenHash: session.csrfTokenHash,
          reauthenticatedAt: session.reauthenticatedAt,
          expiresAt: session.expiresAt,
          revokedAt: session.revokedAt,
          revokeReason: session.revokeReason,
          createdAt: session.createdAt,
          lastSeenAt: session.lastSeenAt,
        },
        user,
      };
    },

    async touchLastSeen(sessionId) {
      const session = sessionsById.get(sessionId);
      if (!session || session.revokedAt !== null) return false;
      session.lastSeenAt = new Date().toISOString();
      const device = devices.get(session.deviceId);
      if (device?.revokedAt === null) device.lastActiveAt = session.lastSeenAt;
      return true;
    },

    async updateCsrfTokenHash(sessionId, csrfTokenHash) {
      const session = sessionsById.get(sessionId);
      if (!session || session.revokedAt !== null) return false;
      session.csrfTokenHash = csrfTokenHash;
      return true;
    },

    async updateReauthenticatedAt(sessionId) {
      const session = sessionsById.get(sessionId);
      if (!session || session.revokedAt !== null || Date.parse(session.expiresAt) <= Date.now()) {
        return null;
      }
      session.reauthenticatedAt = new Date().toISOString();
      return { reauthenticatedAt: session.reauthenticatedAt };
    },

    async revokeSessionByTokenHash(tokenHash, reason) {
      const sessionId = sessionIdByTokenHash.get(tokenHash);
      if (!sessionId) return { revoked: false };
      const session = sessionsById.get(sessionId);
      if (!session || session.revokedAt !== null) {
        return { revoked: false };
      }
      session.revokedAt = new Date().toISOString();
      session.revokeReason = reason;
      return {
        revoked: true,
        sessionId: session.sessionId,
        userId: session.userId,
      };
    },

    async revokeUserSessions(userId, reason, keepSessionId = null) {
      const targetUserId = String(userId);
      const nowIso = new Date().toISOString();
      let count = 0;
      for (const session of sessionsById.values()) {
        if (session.userId === targetUserId && session.revokedAt === null && session.sessionId !== keepSessionId) {
          session.revokedAt = nowIso;
          session.revokeReason = reason;
          count += 1;
        }
      }
      return count;
    },

    async inspectSession(sessionId) {
      const session = sessionsById.get(sessionId);
      return session ? structuredClone(session) : null;
    },
  };
}

module.exports = { createInMemorySessionRepository };
