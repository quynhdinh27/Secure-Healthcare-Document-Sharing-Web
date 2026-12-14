function createInMemoryAuditRepository() {
  let nextLogId = 1n;
  const entries = [];

  return {
    async record(entry) {
      const stored = {
        logId: String(nextLogId++),
        actorId: entry.actorId ?? null,
        actionType: entry.actionType,
        targetType: entry.targetType,
        targetId: entry.targetId == null ? null : String(entry.targetId).slice(0, 64),
        folderId: entry.folderId ?? null,
        documentId: entry.documentId ?? null,
        versionId: entry.versionId ?? null,
        result: entry.result,
        details: entry.details ? structuredClone(entry.details) : null,
        ipAddress: entry.ipAddress == null ? null : String(entry.ipAddress).slice(0, 45),
        deviceId: entry.deviceId ?? null,
        createdAt: new Date().toISOString(),
      };
      entries.push(stored);
      return structuredClone(stored);
    },

    async list() {
      return entries.map((entry) => structuredClone(entry));
    },

    async query({
      actorId = null, folderId = null, actionPrefixes = null, actionTypes = null, limit = 100, before = null,
    } = {}) {
      const matched = [];
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
      const typeSet = Array.isArray(actionTypes) && actionTypes.length > 0 ? new Set(actionTypes) : null;
      for (let i = entries.length - 1; i >= 0 && matched.length < safeLimit + 1; i -= 1) {
        const entry = entries[i];
        if (actorId != null && String(entry.actorId) !== String(actorId)) continue;
        if (folderId != null && entry.folderId !== folderId) continue;
        if (Array.isArray(actionPrefixes) && actionPrefixes.length > 0) {
          if (!actionPrefixes.some((prefix) => String(entry.actionType || '').startsWith(prefix))) continue;
        }
        if (typeSet && !typeSet.has(entry.actionType)) continue;
        if (before) {
          const cmpTime = String(entry.createdAt).localeCompare(String(before.createdAt));
          if (cmpTime > 0) continue;
          if (cmpTime === 0 && BigInt(entry.logId) >= BigInt(before.logId)) continue;
        }
        matched.push(structuredClone(entry));
      }
      return matched;
    },
  };
}

module.exports = { createInMemoryAuditRepository };
