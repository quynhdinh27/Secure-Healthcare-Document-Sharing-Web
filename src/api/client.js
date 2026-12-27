import { clearSessionKeys } from '../crypto/keys/storage.js';
import { ApiError } from './errors.js';

export const USE_MOCK = import.meta.env?.VITE_USE_MOCK === 'true';
const BASE = import.meta.env?.VITE_API_BASE || '/api/v1';
const CSRF_HEADER = import.meta.env?.VITE_CSRF_HEADER || 'X-CSRF-Token';

let csrfToken = null;
let csrfInFlight = null;
let authEpoch = 0;
let onUnauthorized = () => {};

export const getAuthEpoch = () => authEpoch;
export const setUnauthorizedHandler = (fn) => { onUnauthorized = fn; };
export const setCsrfToken = (token) => { csrfToken = token || null; };
export const clearClientAuthState = () => {
  authEpoch += 1;
  clearSessionKeys();
  csrfToken = null;
  csrfInFlight = null;
  try {
    sessionStorage.removeItem('medshare.lastFolder');
  } catch { /* ignore storage errors */ }
};

function abortError() {
  return typeof DOMException !== 'undefined'
    ? new DOMException('The operation was aborted.', 'AbortError')
    : Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function loadCsrf(force = false, signal = undefined) {
  if (signal?.aborted) throw abortError();
  if (csrfToken && !force) return csrfToken;
  const epoch = authEpoch;
  if (csrfInFlight && csrfInFlight.epoch === epoch) {
    return raceWithSignal(csrfInFlight.promise, signal);
  }
  // Never bind an individual caller's AbortSignal to the shared single-flight CSRF fetch,
  // otherwise one caller navigating away would abort unrelated concurrent mutations.
  const promise = (async () => {
    const res = await fetch(`${BASE}/auth/csrf`, { credentials: 'include' });
    const body = await res.json().catch(() => ({}));
    const token = body.csrfToken ?? body.token ?? null;
    if (authEpoch === epoch) csrfToken = token;
    return token;
  })();
  csrfInFlight = { epoch, promise };
  const clearInFlight = () => {
    if (csrfInFlight?.promise === promise) csrfInFlight = null;
  };
  promise.then(clearInFlight, clearInFlight);
  return raceWithSignal(promise, signal);
}

/**
 * request(method, path, { query, body, raw, headers, signal, isActive, authEpoch, sessionEndedMessage })
 *  - body: object (JSON) hoặc FormData (multipart)
 *  - raw: 'blob' | 'response' để lấy dữ liệu nhị phân / multipart
 *  - isActive: optional guard checked again before dispatch after a CSRF refresh
 *  - authEpoch: optional session epoch pin; aborts before sending if session changed
 */
export async function request(method, path, { query, body, raw, headers, signal, isActive = () => true, authEpoch: pinnedEpoch, sessionEndedMessage } = {}) {
  const active = () => !signal?.aborted && (pinnedEpoch == null || pinnedEpoch === authEpoch) && isActive();
  if (!active()) throw abortError();
  if (USE_MOCK) {
    const { mockHandle } = await import('./mock.js');
    const epoch = authEpoch;
    try {
      const out = await mockHandle(method, path, { query, body, headers, isActive: active });
      if (!active()) throw abortError();
      if (path === '/auth/login' || path === '/auth/logout') clearClientAuthState();
      return out;
    } catch (error) {
      if (error.status === 401 && error.code === 'UNAUTHENTICATED'
        && path !== '/auth/me' && active() && epoch === authEpoch) {
        clearClientAuthState();
        onUnauthorized(sessionEndedMessage);
      }
      throw error;
    }
  }
  return doFetch(method, path, { query, body, raw, headers, signal, isActive, sessionEndedMessage }, true, pinnedEpoch ?? authEpoch, pinnedEpoch != null);
}

async function doFetch(method, path, { query, body, raw, headers: extra, signal, isActive, sessionEndedMessage }, canRetry, reqEpoch, isPinned = false) {
  const isAuthTransition = path === '/auth/login' || path === '/auth/logout';
  const checkStale = () => {
    if (signal?.aborted || !isActive() || (isPinned && !isAuthTransition && authEpoch !== reqEpoch)) {
      throw abortError();
    }
  };
  checkStale();
  const qs = query ? '?' + new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== '')) : '';
  const headers = { ...extra };
  const init = { method, credentials: 'include', headers, signal };
  if (method !== 'GET' && method !== 'HEAD') {
    const token = await loadCsrf(false, signal);
    checkStale();
    if (token) headers[CSRF_HEADER] = token;
  }
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const res = await fetch(`${BASE}${path}${qs}`, init);
  if (res.ok) {
    checkStale();
    if (raw === 'response') return res;
    if (raw === 'blob') {
      const blob = await res.blob();
      checkStale();
      return blob;
    }
    if (path === '/auth/logout') clearClientAuthState();
    if (res.status === 204) return null;
    const isJson = (res.headers.get('content-type') || '').includes('json');
    const data = isJson ? await res.json() : await res.text();
    checkStale();
    if (path === '/auth/login') {
      clearClientAuthState();
      setCsrfToken(data?.csrfToken);
    }
    const maxBytesHeader = res.headers.get('x-max-upload-bytes');
    if (maxBytesHeader && data && typeof data === 'object' && !Array.isArray(data)) {
      const parsed = Number(maxBytesHeader);
      if (Number.isFinite(parsed) && parsed > 0) data.maxCiphertextBytes = parsed;
    }
    return data;
  }
  const errBody = await res.json().catch(() => ({}));
  checkStale();
  const err = new ApiError(res.status, errBody);
  if (res.status === 403 && /csrf/i.test(err.code || err.message) && canRetry && authEpoch === reqEpoch) {
    await loadCsrf(true, signal);
    if (signal?.aborted || authEpoch !== reqEpoch) throw isPinned ? abortError() : err;
    return doFetch(method, path, { query, body, raw, headers: extra, signal, isActive, sessionEndedMessage }, false, reqEpoch, isPinned);
  }
  const isCredentialOrBootstrapCheck = path.startsWith('/auth/login')
    || path === '/auth/me'
    || (['/auth/reauthenticate', '/auth/change-password'].includes(path) && err.code !== 'UNAUTHENTICATED');
  if (res.status === 401 && !isCredentialOrBootstrapCheck && !signal?.aborted && authEpoch === reqEpoch) {
    clearClientAuthState();
    onUnauthorized(sessionEndedMessage);
  }
  if (isPinned && authEpoch !== reqEpoch) {
    throw abortError();
  }
  throw err;
}

/** Health nằm ở root, không có prefix /api/v1 */
export async function rootGet(path) {
  if (USE_MOCK) return { status: 'ok' };
  const res = await fetch(path, { credentials: 'include' });
  if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => ({})));
  return res.json();
}
