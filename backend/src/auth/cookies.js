// Cookies share a host across ports. Keep the local release separate from Vite.
const cookiePrefix = process.env.MEDKEY_LOCAL_RELEASE === '1' ? 'medkey_local' : 'medshare';
const SESSION_COOKIE_NAME = `${cookiePrefix}_sid`;
const DEVICE_COOKIE_NAME = `${cookiePrefix}_device`;
const CSRF_COOKIE_NAME = `${cookiePrefix}_csrf`;
const DEVICE_COOKIE_LIMIT = 8;
const validDeviceToken = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const validDeviceUser = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

function parseCookies(header) {
  const cookies = Object.create(null);
  if (typeof header !== 'string' || header.length === 0) {
    return cookies;
  }
  const parts = header.split(';');
  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const name = part.slice(0, eqIndex).trim();
    if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    if (Object.prototype.hasOwnProperty.call(cookies, name)) continue;
    const rawValue = part.slice(eqIndex + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

function serializeSessionCookie(token, { maxAgeSeconds, cookieSecure = true } = {}) {
  const maxAge = Math.max(0, Math.floor(Number(maxAgeSeconds) || 0));
  const secureFlag = cookieSecure === true ? '; Secure' : '';
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureFlag}`;
}

function serializeClearSessionCookie({ cookieSecure = true } = {}) {
  const secureFlag = cookieSecure === true ? '; Secure' : '';
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
}

function serializeCsrfCookie(token, { maxAgeSeconds, cookieSecure = true } = {}) {
  const maxAge = Math.max(0, Math.floor(Number(maxAgeSeconds) || 0));
  const secureFlag = cookieSecure === true ? '; Secure' : '';
  return `${CSRF_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; SameSite=Lax; Max-Age=${maxAge}${secureFlag}`;
}

function readDeviceCookie(header) {
  const value = parseCookies(header)[DEVICE_COOKIE_NAME];
  if (validDeviceToken(value)) return { accounts: new Map(), legacy: value };
  const accounts = new Map();
  let legacy = null;
  if (value?.startsWith('v1.') && value.length <= 1024) {
    for (const entry of value.slice(3).split('.')) {
      const [userId, token, extra] = entry.split(':');
      if (extra !== undefined || !validDeviceToken(token)) continue;
      if (userId === '') legacy = token;
      else if (accounts.size < DEVICE_COOKIE_LIMIT && validDeviceUser(userId)) accounts.set(userId, token);
    }
  }
  return { accounts, legacy };
}

function serializeDeviceCookie({ accounts, legacy }, userId, token, { cookieSecure = true } = {}) {
  userId = String(userId);
  const secureFlag = cookieSecure === true ? '; Secure' : '';
  if (!legacy || legacy === token) {
    const remaining = [...accounts].filter(([id, accountToken]) => id !== userId && accountToken !== token)
      .slice(0, DEVICE_COOKIE_LIMIT);
    const value = remaining.length
      ? `v1.${remaining.map((entry) => entry.join(':')).join('.')}.:${token}`
      : token;
    return `${DEVICE_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secureFlag}`;
  }
  const entries = [[userId, token], ...[...accounts].filter(([id]) => id !== userId)]
    .slice(0, DEVICE_COOKIE_LIMIT);
  // Keep a legacy token until its owner registers again. Repositories always scope lookups to the owner.
  if (legacy && legacy !== token) entries.push(['', legacy]);
  const value = `v1.${entries.map((entry) => entry.join(':')).join('.')}`;
  return `${DEVICE_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secureFlag}`;
}

module.exports = {
  readDeviceCookie,
  serializeDeviceCookie,
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  parseCookies,
  serializeSessionCookie,
  serializeClearSessionCookie,
  serializeCsrfCookie,
};
