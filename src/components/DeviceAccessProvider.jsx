import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { getAuthEpoch } from '../api/client';
import { awaitKeyBootstrap, inspectDeviceAccess } from './deviceAccess';
import { KEYS_CHANGED_EVENT } from '../services/vault';
import { useToast } from './Providers';

const DeviceAccessCtx = createContext({
  status: null,
  ready: false,
  refresh: () => Promise.resolve(null),
  ensureDeviceAccess: async () => false,
  openAccessModal: () => Promise.resolve(false),
});

export const useDeviceAccess = () => useContext(DeviceAccessCtx);

const WORKSTATION_UNAVAILABLE_TOAST = 'This action is unavailable on this workstation. Use a previously used workstation or contact Hospital IT.';

export function DeviceAccessProvider({ children }) {
  const { user } = useAuth();
  const toast = useToast();
  const [access, setAccess] = useState(null);
  const status = user && access?.userId === user.id ? access.status : null;
  const checkSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++checkSeqRef.current;
    if (!user || user.isAdmin) {
      setAccess(null);
      return null;
    }
    try {
      await awaitKeyBootstrap(user.id, getAuthEpoch());
      const next = await inspectDeviceAccess(user.id);
      if (checkSeqRef.current === seq) setAccess({ ...next, userId: user.id });
      return next.status;
    } catch {
      if (checkSeqRef.current === seq) setAccess({ status: 'UNAVAILABLE', userId: user.id });
      return 'UNAVAILABLE';
    }
  }, [user]);

  useEffect(() => {
    refresh();
    return () => { checkSeqRef.current += 1; };
  }, [user?.id, user?.isAdmin, refresh]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onChanged = () => { refresh(); };
    window.addEventListener(KEYS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(KEYS_CHANGED_EVENT, onChanged);
  }, [refresh]);

  const ensureDeviceAccess = useCallback(async ({ quiet = false } = {}) => {
    if (!user || user.isAdmin) return false;
    if (status === 'READY') return true;
    const current = await refresh();
    if (current === 'READY') return true;
    if (!quiet) toast(current === 'MISSING_LOCAL' || current === 'NOT_SET_UP'
      ? 'Open Account & workstations to restore document access.'
      : WORKSTATION_UNAVAILABLE_TOAST, 'error');
    return false;
  }, [user, status, refresh, toast]);

  const openAccessModal = useCallback(async () => ensureDeviceAccess(), [ensureDeviceAccess]);

  return (
    <DeviceAccessCtx.Provider
      value={{
        status,
        independent: access?.independent,
        ready: status === 'READY',
        refresh,
        ensureDeviceAccess,
        openAccessModal,
      }}
    >
      {children}
    </DeviceAccessCtx.Provider>
  );
}
