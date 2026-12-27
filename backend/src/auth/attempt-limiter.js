// Stops password guessing against one account from one network address.
// Kept in memory: a single API process serves the app, and a restart only resets the counts.
function createAttemptLimiter({ maxFailures = 10, windowMs = 15 * 60 * 1000, maxEntries = 10_000, now = Date.now } = {}) {
  const failures = new Map();

  function current(key) {
    const entry = failures.get(key);
    if (entry && entry.resetAt <= now()) {
      failures.delete(key);
      return undefined;
    }
    return entry;
  }

  return {
    isBlocked(key) {
      return (current(key)?.count ?? 0) >= maxFailures;
    },
    recordFailure(key) {
      const entry = current(key);
      if (entry) {
        entry.count += 1;
        return;
      }
      if (failures.size >= maxEntries) {
        for (const known of [...failures.keys()]) current(known);
        // Still full of live entries: forget the oldest one.
        if (failures.size >= maxEntries) failures.delete(failures.keys().next().value);
      }
      failures.set(key, { count: 1, resetAt: now() + windowMs });
    },
    clear(key) {
      failures.delete(key);
    },
  };
}

module.exports = { createAttemptLimiter };
