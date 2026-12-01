import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch } from '../api/client';
import { Button, Field, Modal, ToastInertContext } from './ui';
import { Icon } from './Icons';

/* ---- Toast ---- */
const ToastCtx = createContext(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }) {
  const [list, setList] = useState([]);
  const [inertLayers, setInertLayers] = useState(0);
  const suspendToasts = useCallback(() => {
    setInertLayers((count) => count + 1);
    return () => setInertLayers((count) => count - 1);
  }, []);
  const toastsInert = inertLayers > 0;
  const dismiss = useCallback((id) => setList((l) => l.filter((t) => t.id !== id)), []);
  const toast = useCallback((message, tone) => {
    const id = `${Date.now()}-${Math.random()}`;
    setList((l) => [...l, { id, message, tone }]);
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), 5000);
  }, []);

  return (
    <ToastCtx.Provider value={toast}>
      <ToastInertContext.Provider value={suspendToasts}>
        {children}
        <div
          className="toasts"
          aria-live="polite"
          aria-hidden={toastsInert || undefined}
          inert={toastsInert ? '' : undefined}
        >
          {list.map((t) => (
            <div key={t.id} className={`toast ${t.tone || ''}`} role={t.tone === 'error' ? 'alert' : 'status'}>
              <Icon name={t.tone === 'error' ? 'x-circle' : 'check'} size={17} />
              <span className="toast-msg">{t.message}</span>
              <button
                type="button"
                className="toast-dismiss"
                aria-label="Dismiss notification"
                onClick={() => dismiss(t.id)}
              >
                <Icon name="x" size={15} />
              </button>
            </div>
          ))}
        </div>
      </ToastInertContext.Provider>
    </ToastCtx.Provider>
  );
}

/* ---- Reauthenticate: await reauth() → true nếu xác thực lại thành công ---- */
const ReauthCtx = createContext(async () => false);

export function useRouteGuard() {
  const { key, pathname, search, hash } = useLocation();
  const route = useRef(null);
  useLayoutEffect(() => {
    route.current = {};
    return () => { route.current = null; };
  }, [key, pathname, search, hash]);

  return useCallback(() => {
    const current = route.current;
    const href = window.location.href;
    const historyKey = window.history.state?.key;
    const epoch = getAuthEpoch();
    return () => current !== null && route.current === current && getAuthEpoch() === epoch
      && window.location.href === href && window.history.state?.key === historyKey;
  }, []);
}

export const useReauth = () => useContext(ReauthCtx);

export function ReauthProvider({ children }) {
  const captureRoute = useRouteGuard();
  const { key, pathname, search, hash } = useLocation();
  const pending = useRef(null);
  const passwordRef = useRef(null);
  const [req, setReq] = useState(null);
  const [pw, setPw] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const settle = useCallback((request, ok) => {
    if (!request || pending.current !== request) return;
    pending.current = null;
    request.controller.abort();
    request.resolve(ok && request.isActive());
  }, []);

  const close = useCallback((ok = false) => {
    settle(pending.current, ok);
    setReq(null);
    setPw('');
    setBusy(false);
  }, [settle]);

  useLayoutEffect(() => {
    close();
    const onPop = () => close();
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      settle(pending.current, false);
    };
  }, [close, settle, key, pathname, search, hash]);

  const ask = useCallback((callerIsActive = () => true) => new Promise((resolve) => {
    const routeIsActive = captureRoute();
    const isActive = () => routeIsActive() && callerIsActive();
    if (!isActive() || pending.current) {
      resolve(false);
      return;
    }
    const request = { resolve, isActive, controller: new AbortController(), epoch: getAuthEpoch() };
    pending.current = request;
    setPw('');
    setShowPw(false);
    setErr('');
    setReq(request);
  }), [captureRoute]);

  async function submit(e) {
    e.preventDefault();
    if (busy || !req || pending.current !== req || !req.isActive()) return;
    setBusy(true);
    setErr('');
    try {
      await api.reauthenticate(pw, { signal: req.controller.signal, authEpoch: req.epoch, isActive: req.isActive });
      if (pending.current === req) close(true);
    } catch (x) {
      if (pending.current !== req) return;
      if (!req.isActive()) {
        close();
        return;
      }
      if (x.status === 401 && x.code === 'UNAUTHENTICATED') {
        setPw('');
        close(false);
        return;
      }
      setErr(
        x.code === 'INVALID_CREDENTIALS'
          ? 'Incorrect password. Your current session remains active.'
          : (x.message || 'Verification failed. Please try again.'),
      );
      passwordRef.current?.focus();
    } finally {
      if (pending.current === req) setBusy(false);
    }
  }

  return (
    <ReauthCtx.Provider value={ask}>
      {children}
      {req && (
        <Modal
          title="Confirm your identity"
          lead="Enter your hospital account password to continue."
          busy={busy}
          onClose={() => close(false)}
        >
          <form onSubmit={submit}>
            <Field label="Account password" htmlFor="reauth-pw" error={err}>
              <div className="input-wrap">
                <input
                  id="reauth-pw"
                  ref={passwordRef}
                  className="input"
                  type={showPw ? 'text' : 'password'}
                  autoFocus
                  data-initial-focus
                  value={pw}
                  onChange={(e) => setPw(e.target.value)}
                  autoComplete="current-password"
                  readOnly={busy}
                  placeholder="Enter your password"
                />
                <button
                  type="button"
                  className="input-toggle"
                  aria-label={showPw ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPw((s) => !s)}
                >
                  <Icon name={showPw ? 'eye-off' : 'eye'} size={17} />
                </button>
              </div>
            </Field>
            <div className="form-actions form-actions--tight">
              <Button disabled={busy} onClick={() => close(false)}>Cancel</Button>
              <Button variant="primary" type="submit" disabled={!pw || busy}>
                <Icon name="lock" size={15} />
                <span>{busy ? 'Verifying…' : 'Confirm'}</span>
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </ReauthCtx.Provider>
  );
}
