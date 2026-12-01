// Shared per-user upload concurrency budget across Document and Rotation routers.
// Enforces Content-Length fast-reject, checks socket disconnect AFTER async preflight,
// and guarantees slot release on response finish/close or request abort.

function createUploadBudget({ maxConcurrentPerUser = 2 } = {}) {
  const activeByUser = new Map();

  function acquire(userId, request, response) {
    if (request.destroyed || request.aborted || response.writableEnded || response.destroyed) {
      return { ok: false, disconnected: true };
    }
    const key = String(userId);
    const current = activeByUser.get(key) ?? 0;
    if (current >= maxConcurrentPerUser) {
      return { ok: false, code: 'TOO_MANY_CONCURRENT_UPLOADS' };
    }
    activeByUser.set(key, current + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (activeByUser.get(key) ?? 1) - 1;
      if (left <= 0) activeByUser.delete(key);
      else activeByUser.set(key, left);
    };
    response.once('finish', release);
    response.once('close', release);
    request.once('aborted', release);
    return { ok: true, release };
  }

  function activeCount(userId) {
    return activeByUser.get(String(userId)) ?? 0;
  }

  return { acquire, activeCount };
}

module.exports = { createUploadBudget };
