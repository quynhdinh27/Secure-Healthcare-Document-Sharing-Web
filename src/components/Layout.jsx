import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useNavigationType } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { USE_MOCK } from '../api/client';
import { KEYS_CHANGED_EVENT } from '../services/vault';
import { getDeviceAccess, SECURITY_ACTION } from './deviceAccess';
import { Icon } from './Icons';
import { MedShareLogo } from './MedShareLogo';
import { useToast } from './Providers';
import { useSuspendToasts } from './ui';

const STAFF = [
  { to: '/dashboard', label: 'Dashboard', icon: 'dashboard', on: (p) => p.startsWith('/dashboard') },
  { to: '/folders', label: 'Treatment folders', icon: 'folder', on: (p) => p.startsWith('/folders') && !p.endsWith('/members') },
  { to: '/members', label: 'Members', icon: 'users', on: (p) => p === '/members' || p.endsWith('/members') },
  { to: '/security', label: 'Security & keys', icon: 'key', on: (p) => p.startsWith('/security') },
  { to: '/audit', label: 'Audit log', icon: 'activity', on: (p) => p.startsWith('/audit') },
];

const ADMIN = [
  { to: '/admin/accounts', label: 'Hospital accounts', icon: 'users', on: (p) => p.startsWith('/admin/accounts') },
  { to: '/admin/activity', label: 'Admin activity', icon: 'activity', on: (p) => p.startsWith('/admin/activity') },
];

function initials(name) {
  const cleaned = String(name || 'U').trim().replace(/^(dr\.?|nurse|prof\.?|mr\.?|mrs\.?|ms\.?)\s+/i, '');
  const parts = (cleaned || String(name || 'U').trim()).split(/\s+/);
  return (parts[0]?.[0] || '') + (parts.length > 1 ? parts[parts.length - 1]?.[0] || '' : '');
}

const FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function Layout({ children }) {
  const { user, logout } = useAuth();
  const toast = useToast();
  const suspendToasts = useSuspendToasts();
  const { pathname, search, hash, key: locKey } = useLocation();
  const navType = useNavigationType();
  const locSig = `${locKey}|${pathname}|${search}|${hash}`;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= 960 : false));
  const [keyStatus, setKeyStatus] = useState(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signoutError, setSignoutError] = useState('');

  const menuBtnRef = useRef(null);
  const closeBtnRef = useRef(null);
  const sidebarRef = useRef(null);
  const mainRef = useRef(null);
  const wasOpenRef = useRef(false);
  const closeReasonRef = useRef('dismiss');
  const prevPathRef = useRef(pathname);
  const prevLocSigRef = useRef(locSig);
  const handoffRafRef = useRef(0);
  const hadDrawerFocusRef = useRef(false);
  const mountedRef = useRef(true);
  const mobileModalOpenRef = useRef(false);
  const signoutErrorRef = useRef('');
  const keyCheckSeqRef = useRef(0);

  const inAdmin = pathname.startsWith('/admin');
  const mobileModalOpen = isMobile && drawerOpen;
  mobileModalOpenRef.current = mobileModalOpen;

  const scheduleHandoff = useCallback((fn) => {
    cancelAnimationFrame(handoffRafRef.current);
    handoffRafRef.current = requestAnimationFrame(() => {
      handoffRafRef.current = 0;
      fn();
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mobileModalOpenRef.current = false;
      cancelAnimationFrame(handoffRafRef.current);
      handoffRafRef.current = 0;
      if (signoutErrorRef.current) {
        const pendingErr = signoutErrorRef.current;
        signoutErrorRef.current = '';
        toast(pendingErr, 'error');
      }
    };
  }, [toast]);

  const focusMainAtTop = useCallback(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
    mainRef.current?.focus();
  }, []);

  const dismissDrawer = useCallback(() => {
    if (signoutErrorRef.current) {
      const pendingErr = signoutErrorRef.current;
      signoutErrorRef.current = '';
      setSignoutError('');
      toast(pendingErr, 'error');
    }
    closeReasonRef.current = 'dismiss';
    setDrawerOpen(false);
  }, [toast]);

  const onDrawerNavClick = useCallback((e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (isMobile && drawerOpen) {
      closeReasonRef.current = 'navigate';
      setDrawerOpen(false);
    }
  }, [isMobile, drawerOpen]);

  // Track mobile breakpoint and auto-close drawer when returning to desktop
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mq = window.matchMedia('(max-width: 960px)');
    let previousMobile = mq.matches;
    let lastFocused = document.activeElement;
    const trackFocus = (event) => { lastFocused = event.target; };
    const sync = () => {
      const mobile = mq.matches;
      setIsMobile(mobile);
      const active = document.activeElement === document.body ? lastFocused : document.activeElement;
      if (!mobile) {
        hadDrawerFocusRef.current = Boolean(sidebarRef.current?.contains(active));
        if (signoutErrorRef.current) {
          const pendingErr = signoutErrorRef.current;
          signoutErrorRef.current = '';
          setSignoutError('');
          toast(pendingErr, 'error');
        }
        closeReasonRef.current = 'resize';
        setDrawerOpen(false);
      }
      if (mobile !== previousMobile && !mobileModalOpenRef.current) {
        const hidden = mobile ? sidebarRef.current?.contains(active) : menuBtnRef.current === active;
        if (hidden) {
          scheduleHandoff(() => {
            if (document.activeElement !== document.body && document.activeElement !== active) return;
            const target = mobile ? menuBtnRef.current : sidebarRef.current?.querySelector('a.active');
            (target || mainRef.current)?.focus({ preventScroll: true });
          });
        }
      }
      previousMobile = mobile;
    };
    sync();
    document.addEventListener('focusin', trackFocus);
    mq.addEventListener('change', sync);
    return () => {
      document.removeEventListener('focusin', trackFocus);
      mq.removeEventListener('change', sync);
    };
  }, [scheduleHandoff, toast]);

  // Initial workspace entry focus handoff (e.g. redirect after /login); preserve POP scroll restoration
  useEffect(() => {
    const initialNavType = navType;
    scheduleHandoff(() => {
      if (initialNavType === 'POP') {
        mainRef.current?.focus({ preventScroll: true });
      } else {
        focusMainAtTop();
      }
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Close drawer on any history/location transition; preserve browser scroll restoration on POP
  useEffect(() => {
    if (prevLocSigRef.current === locSig) return undefined;
    prevLocSigRef.current = locSig;
    const pathChanged = prevPathRef.current !== pathname;
    prevPathRef.current = pathname;
    const isPop = navType === 'POP';
    const wasDrawerOpen = drawerOpen;
    if (wasDrawerOpen) {
      closeReasonRef.current = isPop ? 'pop' : 'navigate';
      setDrawerOpen(false);
    }
    scheduleHandoff(() => {
      if (isPop) {
        mainRef.current?.focus({ preventScroll: true });
      } else if (pathChanged || wasDrawerOpen) {
        focusMainAtTop();
      }
    });
    return undefined;
  }, [locSig, pathname, navType, drawerOpen, focusMainAtTop, scheduleHandoff]);

  // Modal focus trap, body scroll lock, toast inerting, and Escape/restore handling on mobile drawer
  useEffect(() => {
    if (!mobileModalOpen) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        if (signoutErrorRef.current) {
          const pendingErr = signoutErrorRef.current;
          signoutErrorRef.current = '';
          setSignoutError('');
          toast(pendingErr, 'error');
        }
        const reason = closeReasonRef.current;
        closeReasonRef.current = 'dismiss';
        if (reason === 'dismiss') {
          menuBtnRef.current?.focus();
        } else if (reason === 'resize') {
          const shouldRestore = hadDrawerFocusRef.current;
          hadDrawerFocusRef.current = false;
          scheduleHandoff(() => {
            if (shouldRestore || !document.activeElement || document.activeElement === document.body) {
              (sidebarRef.current?.querySelector('a.active') || mainRef.current)?.focus({ preventScroll: true });
            }
          });
        } else if (reason === 'pop') {
          scheduleHandoff(() => {
            mainRef.current?.focus({ preventScroll: true });
          });
        } else if (reason === 'navigate') {
          scheduleHandoff(() => {
            focusMainAtTop();
          });
        }
      }
      return undefined;
    }

    wasOpenRef.current = true;
    const resumeToasts = suspendToasts();

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusRaf = requestAnimationFrame(() => {
      if (closeBtnRef.current) {
        closeBtnRef.current.focus();
      } else {
        sidebarRef.current?.querySelector(FOCUSABLE_SEL)?.focus();
      }
    });

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissDrawer();
        return;
      }
      if (e.key === 'Tab' && sidebarRef.current) {
        const focusable = Array.from(sidebarRef.current.querySelectorAll(FOCUSABLE_SEL)).filter(
          (el) => el.offsetParent !== null,
        );
        if (!focusable.length) return;
        const firstEl = focusable[0];
        const lastEl = focusable[focusable.length - 1];
        if (e.shiftKey && (document.activeElement === firstEl || !sidebarRef.current.contains(document.activeElement))) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && (document.activeElement === lastEl || !sidebarRef.current.contains(document.activeElement))) {
          e.preventDefault();
          firstEl.focus();
        }
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(focusRaf);
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKeyDown);
      resumeToasts();
    };
  }, [mobileModalOpen, dismissDrawer, suspendToasts, focusMainAtTop, scheduleHandoff, toast]);

  const checkKeyStatus = useCallback(() => {
    const seq = ++keyCheckSeqRef.current;
    if (user?.isAdmin && inAdmin) {
      setKeyStatus(null);
      return;
    }
    getDeviceAccess(user?.id)
      .then((res) => { if (keyCheckSeqRef.current === seq) setKeyStatus(res); })
      .catch(() => { if (keyCheckSeqRef.current === seq) setKeyStatus('UNAVAILABLE'); });
  }, [user?.id, user?.isAdmin, inAdmin]);

  useEffect(() => {
    checkKeyStatus();
    return () => { keyCheckSeqRef.current += 1; };
  }, [checkKeyStatus, pathname]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeysChanged = () => { checkKeyStatus(); };
    window.addEventListener(KEYS_CHANGED_EVENT, onKeysChanged);
    return () => window.removeEventListener(KEYS_CHANGED_EVENT, onKeysChanged);
  }, [checkKeyStatus]);

  async function handleLogout() {
    if (signingOut) return;
    setSigningOut(true);
    signoutErrorRef.current = '';
    setSignoutError('');
    try {
      await logout();
    } catch (e) {
      const msg = e?.status
        ? 'Sign-out failed. Your server session may still be active. Try signing out again.'
        : 'Couldn’t confirm sign-out on the server. Your session may still be active. Reconnect and try again.';
      if (mountedRef.current && mobileModalOpenRef.current) {
        signoutErrorRef.current = msg;
        setSignoutError(msg);
      } else {
        signoutErrorRef.current = '';
        if (mountedRef.current) setSignoutError('');
        toast(msg, 'error');
      }
      if (mountedRef.current) setSigningOut(false);
    }
  }

  const navItems = inAdmin ? ADMIN : STAFF;
  const sidebarHiddenOnMobile = isMobile && !drawerOpen;

  return (
    <div className="shell">
      <a
        href="#main-content"
        className="skip-link"
        tabIndex={mobileModalOpen ? -1 : undefined}
        aria-hidden={mobileModalOpen || undefined}
        inert={mobileModalOpen ? '' : undefined}
      >
        Skip to workspace content
      </a>
      <div
        className={drawerOpen ? 'drawer-backdrop open' : 'drawer-backdrop'}
        onClick={dismissDrawer}
        aria-hidden="true"
      />

      <aside
        id="workspace-sidebar"
        ref={sidebarRef}
        className={drawerOpen ? 'sidebar open' : 'sidebar'}
        role={mobileModalOpen ? 'dialog' : undefined}
        aria-modal={mobileModalOpen ? 'true' : undefined}
        aria-label="Workspace navigation"
        aria-hidden={sidebarHiddenOnMobile || undefined}
        inert={sidebarHiddenOnMobile ? '' : undefined}
      >
        <div className="brand">
          <Link to="/" state={{ fromWorkspace: true }} className="brand-link" aria-label="MedShare overview" onClick={onDrawerNavClick}>
            <MedShareLogo size={34} tone="light" />
          </Link>
          {isMobile && (
            <button
              ref={closeBtnRef}
              type="button"
              className="drawer-close-btn"
              aria-label="Close navigation menu"
              onClick={dismissDrawer}
            >
              <Icon name="x" size={18} />
            </button>
          )}
        </div>

        <div className="nav-section">{inAdmin ? 'Hospital administration' : 'Clinical workspace'}</div>
        <nav className="nav" aria-label="Main">
          {navItems.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              className={item.on(pathname) ? 'active' : ''}
              aria-current={item.on(pathname) ? 'page' : undefined}
              onClick={onDrawerNavClick}
            >
              <Icon name={item.icon} size={18} />
              <span>{item.label}</span>
            </Link>
          ))}
        </nav>

        {user.isAdmin && (
          <>
            <div className="nav-section nav-section--spaced">Workspace mode</div>
            <nav className="nav" aria-label="Workspace switch">
              {inAdmin ? (
                <Link to="/dashboard" onClick={onDrawerNavClick}>
                  <Icon name="dashboard" size={18} />
                  <span>Staff workspace</span>
                </Link>
              ) : (
                <Link to="/admin/accounts" onClick={onDrawerNavClick}>
                  <Icon name="admin" size={18} />
                  <span>Admin console</span>
                </Link>
              )}
            </nav>
          </>
        )}

        <div className="sidebar-foot">
          <div className="user-chip">
            <div className="avatar" aria-hidden="true">{initials(user.name).toUpperCase()}</div>
            <div className="user-chip-info">
              <b>{user.name}</b>
              <span>{user.isAdmin ? 'Hospital Administrator' : (user.department || 'Clinical staff')}</span>
            </div>
          </div>
          {signoutError && (
            <div role="alert" className="sidebar-signout-alert">
              <Icon name="x-circle" size={15} />
              <span>{signoutError}</span>
            </div>
          )}
          <button type="button" className="signout-btn" disabled={signingOut} onClick={handleLogout}>
            <Icon name="logout" size={15} />
            <span>{signingOut ? 'Signing out…' : 'Sign out'}</span>
          </button>
        </div>
      </aside>

      <div className="workspace-col" inert={mobileModalOpen ? '' : undefined}>
        <header className={inAdmin && !USE_MOCK ? 'topbar topbar--mobile-only' : 'topbar'}>
          <div className="topbar-left">
            <button
              ref={menuBtnRef}
              type="button"
              className="menu-btn"
              aria-label="Open navigation menu"
              aria-expanded={drawerOpen}
              aria-controls="workspace-sidebar"
              onClick={() => setDrawerOpen(true)}
            >
              <Icon name="menu" size={20} />
            </button>
            {USE_MOCK && <span className="demo-label">Demo mode</span>}
          </div>
          {!inAdmin && (
            <div className="topbar-right">
              {keyStatus === 'READY' && <span className="device-ready">Device ready</span>}
              {SECURITY_ACTION[keyStatus] && (pathname === '/security' ? (
                <span className="device-ready">{keyStatus === 'MISSING_LOCAL' ? 'Restore needed' : keyStatus === 'NOT_SET_UP' ? 'Setup needed' : 'Status unavailable'}</span>
              ) : (
                <Link className="device-action" to="/security" state={{ returnTo: pathname + search + hash }}>
                  {keyStatus === 'MISSING_LOCAL' ? 'Restore access' : SECURITY_ACTION[keyStatus]}
                </Link>
              ))}
              {!keyStatus && <span className="device-ready">Checking device…</span>}
            </div>
          )}
        </header>

        <main ref={mainRef} id="main-content" tabIndex={-1} className="main">{children ?? <Outlet />}</main>
      </div>
    </div>
  );
}
