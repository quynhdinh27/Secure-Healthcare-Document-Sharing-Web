const itemId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// An empty request retries a FAILED job. A rejected review must name the
// generation and affected items. Neither client can supply the caller's role.
export function parseRotationRetry(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const fields = Object.keys(body);
  if (fields.length === 0) return {};
  const { generation, rejectedItemIds, reason } = body;
  if (fields.length !== 3 || !Number.isInteger(generation) || generation < 1 || generation > 4294967295
      || !Array.isArray(rejectedItemIds) || rejectedItemIds.length < 1 || rejectedItemIds.length > 100
      || !rejectedItemIds.every((id) => typeof id === 'string' && itemId.test(id))
      || new Set(rejectedItemIds).size !== rejectedItemIds.length
      || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500) return null;
  return { generation, rejectedItemIds, reason: reason.trim() };
}
