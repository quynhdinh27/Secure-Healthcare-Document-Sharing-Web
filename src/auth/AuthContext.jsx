import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { api } from '../api/endpoints';
import { clearClientAuthState, setCsrfToken, setUnauthorizedHandler } from '../api/client';
import { nUser } from '../api/normalize';
import { Loading } from '../components/ui';

const Ctx = createContext(null);
export const useAuth = () => useContext(Ctx);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [ready, setReady] = useState(false);
  const [explicitLogout, setExplicitLogout] = useState(false);
  const authGenRef = useRef(0);
  const loginInFlightRef = useRef(false);

  const refreshUser = useCallback(async () => {
    const gen = authGenRef.current;
    const r = await api.getCurrentUser();
    const u = nUser(r.user ?? r);
    if (authGenRef.current === gen) setUser(u);
    return u;
  }, []);

  useEffect(() => {
    const initGen = ++authGenRef.current;
    setUnauthorizedHandler(() => {
      // Ignore unrelated background 401s while an interactive sign-in is establishing a fresh session.
      if (loginInFlightRef.current) return;
      authGenRef.current += 1;
      clearClientAuthState();
      setUser(null);
      setReady(true);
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
  }, []);

  const login = async (email, password) => {
    const myGen = ++authGenRef.current;
    loginInFlightRef.current = true;
    clearClientAuthState();
    setExplicitLogout(false);
    try {
      const loginRes = await api.login(email, password);
      if (authGenRef.current !== myGen) return null;
      if (loginRes?.csrfToken) setCsrfToken(loginRes.csrfToken);
      if (loginRes?.user) {
        const u = nUser(loginRes.user);
        setUser(u);
        setReady(true);
        return u;
      }
      const u = await refreshUser();
      if (authGenRef.current !== myGen) return null;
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
    authGenRef.current += 1;
    clearClientAuthState();
    setExplicitLogout(true);
    setUser(null);
  };

  return (
    <Ctx.Provider value={{ user, ready, explicitLogout, login, logout, refreshUser }}>
      {children}
    </Ctx.Provider>
  );
}

export function RequireAuth({ admin, children }) {
  const { user, ready, explicitLogout } = useAuth();
  const loc = useLocation();
  if (!ready) return <Loading label="Verifying secure session…" />;
  if (!user) return <Navigate to="/login" replace state={explicitLogout ? null : { from: loc.pathname + loc.search + loc.hash }} />;
  if (admin && !user.isAdmin) return <Navigate to="/dashboard" replace />;
  return children;
}
