const listeners = new Set();

export function subscribeNotifications(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitNotificationsChanged(detail = {}) {
  for (const listener of listeners) {
    try {
      listener(detail);
    } catch {
      // Ignore subscriber errors so other listeners still sync.
    }
  }
}
