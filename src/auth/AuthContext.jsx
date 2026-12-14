import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { api } from '../api/endpoints';
import { clearClientAuthState, getAuthEpoch, setCsrfToken, setUnauthorizedHandler, USE_MOCK } from '../api/client';
import { nUser } from '../api/normalize';
import { registerKeyBootstrap } from '../components/deviceAccess';
import { episodePath, readHisHandoff } from '../components/HospitalSuite';
import { Loading } from '../components/ui';
import { bootstrapSessionKeys } from '../services/vault';

const Ctx = createContext(null);
export const useAuth = () => useContext(Ctx);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [ready, setReady] = useState(false);
  const [explicitLogout, setExplicitLogout] = useState(false);
  const [sessionNotice, setSessionNotice] = useState('');
  const authGenRef = useRef(0);
  const loginInFlightRef = useRef(false);
  const sessionChannel = useRef(null);

  const resetSession = useCallback((message = '', explicit = Boolean(message)) => {
    authGenRef.current += 1;
    loginInFlightRef.current = false;
    setExplicitLogout(explicit);
    setSessionNotice(message);
    setUser(null);
    setReady(true);
  }, []);

  const endSession = useCallback((message) => {
    clearClientAuthState();
    sessionChannel.current?.postMessage('session-changed');
    resetSession(message);
  }, [resetSession]);

  useEffect(() => {
    // Real sessions share a cookie. A mock session belongs to its own tab.
    if (!USE_MOCK && typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('medkey-auth');
      sessionChannel.current = channel;
      channel.onmessage = ({ data }) => {
        if (data !== 'session-changed') return;
        clearClientAuthState();
        resetSession('Your hospital session changed in another tab. Sign in again to continue.');
      };
    }
    const onHide = () => clearClientAuthState();
    const onShow = (event) => { if (event.persisted) window.location.reload(); };
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    return () => {
      sessionChannel.current?.close();
      sessionChannel.current = null;
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onShow);
    };
  }, [resetSession]);

  const refreshUser = useCallback(async () => {
    const gen = authGenRef.current;
    const r = await api.getCurrentUser();
    const u = nUser(r.user ?? r);
    if (authGenRef.current === gen) setUser(u);
    return u;
  }, []);

  useEffect(() => {
    const initGen = ++authGenRef.current;
    setUnauthorizedHandler((message) => {
      // Ignore unrelated background 401s while an interactive sign-in is establishing a fresh session.
      if (loginInFlightRef.current) return;
      resetSession(message ?? 'Your hospital session has ended. Sign in again to continue.', Boolean(message));
    });
    api.getCurrentUser()
      .then((r) => {
        if (authGenRef.current === initGen) setUser(nUser(r.user ?? r));
      })
      .catch(() => {
        if (authGenRef.current === initGen) setUser(null);
      })
      .finally(() => {
        if (authGenRef.current === initGen) setReady(true);
      });
  }, [resetSession]);

  const login = async (email, password) => {
    const myGen = ++authGenRef.current;
    loginInFlightRef.current = true;
    clearClientAuthState();
    setExplicitLogout(false);
    setSessionNotice('');
    try {
      const loginRes = await api.login(email, password);
      if (authGenRef.current !== myGen) return null;
      sessionChannel.current?.postMessage('session-changed');
      if (loginRes?.csrfToken) setCsrfToken(loginRes.csrfToken);
      const rawUser = loginRes?.user ?? (await api.getCurrentUser()).user;
      if (authGenRef.current !== myGen) return null;
      const u = nUser(rawUser);
      if (u?.id && !u.isAdmin) {
        const postLoginEpoch = getAuthEpoch();
        const isActive = () => authGenRef.current === myGen && getAuthEpoch() === postLoginEpoch;
        const bootstrap = registerKeyBootstrap(
          u.id,
          postLoginEpoch,
          bootstrapSessionKeys({ userId: u.id, password, isActive }),
        );
        await bootstrap;
        if (!isActive()) return null;
      }
      setUser(u);
      setReady(true);
      return u;
    } finally {
      if (authGenRef.current === myGen) {
        loginInFlightRef.current = false;
      }
    }
  };

  const logout = async () => {
    try {
      await api.logout();
    } catch (err) {
      // ONLY treat 401 (server confirmed session already expired/missing) as logged out.
      // Never treat 403 (e.g. CSRF_INVALID) or network/5xx failures as logged out — server session may still be active!
      if (err?.status !== 401) {
        throw err;
      }
    }
    clearClientAuthState();
    sessionChannel.current?.postMessage('session-changed');
    resetSession('', true);
  };

  return (
    <Ctx.Provider value={{ user, ready, explicitLogout, sessionNotice, login, logout, endSession, refreshUser }}>
      {children}
    </Ctx.Provider>
  );
}

export function unauthenticatedLoginRedirect(loc, explicitLogout, sessionNotice = '') {
  const handoff = !explicitLogout && loc?.pathname === '/folders'
    ? readHisHandoff(new URLSearchParams(loc.search || ''), loc.state)
    : null;
  const from = explicitLogout
    ? ''
    : (handoff ? episodePath(handoff) : `${loc?.pathname || ''}${loc?.search || ''}${loc?.hash || ''}`);
  const to = handoff ? `/login?from=${encodeURIComponent(from)}` : '/login';
  const state = {
    ...(from ? { from } : {}),
    ...(sessionNotice ? { notice: sessionNotice } : {}),
  };
  return { to, state };
}

export function RequireAuth({ admin, staffOnly, children }) {
  const { user, ready, explicitLogout, sessionNotice } = useAuth();
  const loc = useLocation();
  if (!ready) return <Loading label="Verifying session…" />;
  if (!user) {
    const { to, state } = unauthenticatedLoginRedirect(loc, explicitLogout, sessionNotice);
    return <Navigate to={to} replace state={state} />;
  }
  if (admin && !user.isAdmin) return <Navigate to="/folders" replace />;
  if (staffOnly && user.isAdmin) return <Navigate to="/admin/accounts" replace />;
  return children;
}
