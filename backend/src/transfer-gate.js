// An upload or download keeps the whole encrypted file in memory. This caps how many
// run at once for the entire API, so a burst waits in line instead of using up all RAM.
function createTransferGate({ maxActive = 12, maxWaiting = 100, maxPerUser = 20, waitMs = 30_000 } = {}) {
  const slots = new WeakMap();
  const countByUser = new Map();
  const queue = [];
  let active = 0;

  function leave(slot) {
    if (slot.left) return;
    slot.left = true;
    clearTimeout(slot.timer);
    const remaining = countByUser.get(slot.user) - 1;
    if (remaining > 0) countByUser.set(slot.user, remaining);
    else countByUser.delete(slot.user);
    if (slot.start) {
      queue.splice(queue.indexOf(slot), 1);
      return;
    }
    active -= 1;
    queue[0]?.start();
  }

  function busy(response) {
    response.set('Retry-After', '5').status(503).json({ code: 'TRANSFERS_BUSY' });
  }

  // Waits for a free slot. The slot stays taken until the response closes and,
  // if the client left early, until the handler wrapped by hold() has finished too.
  function enter(request, response, next) {
    if (response.destroyed) return;
    const user = String(request.user.id);
    const mine = countByUser.get(user) ?? 0;
    if (mine >= maxPerUser) {
      response.status(429).json({ code: 'TOO_MANY_CONCURRENT_TRANSFERS' });
      return;
    }
    if (active >= maxActive && queue.length >= maxWaiting) {
      busy(response);
      return;
    }
    countByUser.set(user, mine + 1);
    const slot = { user, closed: false, running: false, left: false };
    slots.set(request, slot);
    response.once('close', () => {
      slot.closed = true;
      if (!slot.running) leave(slot);
    });
    if (active < maxActive) {
      active += 1;
      next();
      return;
    }
    slot.start = () => {
      queue.shift();
      slot.start = null;
      clearTimeout(slot.timer);
      active += 1;
      next();
    };
    slot.timer = setTimeout(() => {
      leave(slot);
      busy(response);
    }, waitMs);
    queue.push(slot);
  }

  function hold(handler) {
    return async (request, response, next) => {
      const slot = slots.get(request);
      if (!slot) return handler(request, response, next);
      slot.running = true;
      try {
        return await handler(request, response, next);
      } finally {
        slot.running = false;
        if (slot.closed) leave(slot);
      }
    };
  }

  return { enter, hold, stats: () => ({ active, waiting: queue.length, users: countByUser.size }) };
}

module.exports = { createTransferGate };
