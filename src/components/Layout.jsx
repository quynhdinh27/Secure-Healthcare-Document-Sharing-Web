import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useNavigationType } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { USE_MOCK } from '../api/client';
import { Icon } from './Icons';
import { Initials, MedKeyLogo } from './MedKey';
import { useToast } from './Providers';
import { Notice, useSuspendToasts } from './ui';
import { RecoveryDialog } from './DocumentRecovery';
import { useDeviceAccess } from './DeviceAccessProvider';
import GlobalSearchModal from './GlobalSearchModal';
import NotificationsPopover from './NotificationsPopover';

const STAFF_NAV = [
  { to: '/home', label: 'Overview', icon: 'dashboard', on: (p) => p === '/home' },
  { to: '/folders', label: 'Treatment folders', icon: 'folder', on: (p) => p.startsWith('/folders') },
  { to: '/history', label: 'History', icon: 'clock', on: (p) => p.startsWith('/history') },
];

const ADMIN_NAV = [
  { to: '/admin/overview', label: 'Overview', icon: 'dashboard', on: (p) => p === '/admin/overview' },
  { to: '/admin/accounts', label: 'Accounts', icon: 'users', on: (p) => p.startsWith('/admin/accounts') },
  { to: '/admin/audit', label: 'Audit log', icon: 'activity', on: (p) => p.startsWith('/admin/audit') },
  { to: '/admin/security', label: 'Security log', icon: 'shield', on: (p) => p.startsWith('/admin/security') },
];

const FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function Layout({ children }) {
  const { user, logout } = useAuth();
  const { status, independent, refresh } = useDeviceAccess();
  const [dismissed, setDismissed] = useState(false);
  const [unlockCount, setUnlockCount] = useState(0);
  const toast = useToast();
  const suspendToasts = useSuspendToasts();
  const { pathname, search, hash, key: locKey } = useLocation();
  const navType = useNavigationType();
  const locked = !user.isAdmin && pathname !== '/account' && ['MISSING_LOCAL', 'NOT_SET_UP'].includes(status);
  const setup = status === 'NOT_SET_UP';
  const locSig = `${locKey}|${pathname}|${search}|${hash}`;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= 960 : false));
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

  useEffect(() => {
    const initialNavType = navType;
    scheduleHandoff(() => {
      if (initialNavType === 'POP') mainRef.current?.focus({ preventScroll: true });
      else focusMainAtTop();
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      if (isPop) mainRef.current?.focus({ preventScroll: true });
      else if (pathChanged || wasDrawerOpen) focusMainAtTop();
    });
    return undefined;
  }, [locSig, pathname, navType, drawerOpen, focusMainAtTop, scheduleHandoff]);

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
          scheduleHandoff(() => mainRef.current?.focus({ preventScroll: true }));
        } else if (reason === 'navigate') {
          scheduleHandoff(() => focusMainAtTop());
        }
      }
      return undefined;
    }

    wasOpenRef.current = true;
    const resumeToasts = suspendToasts();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusRaf = requestAnimationFrame(() => {
      if (closeBtnRef.current) closeBtnRef.current.focus();
      else sidebarRef.current?.querySelector(FOCUSABLE_SEL)?.focus();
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

  async function handleLogout() {
    if (signingOut) return;
    setSigningOut(true);
    signoutErrorRef.current = '';
    setSignoutError('');
    try {
      await logout();
    } catch (e) {
      const msg = e?.status
        ? 'Sign-out failed. Please try again.'
        : 'Could not reach server to sign out. Please try again.';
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

  useEffect(() => {
    const onGlobalKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => {
          const next = !prev;
          // R2-16: Close mobile navigation drawer before opening search so only one modal owns keyboard focus.
          if (next) setDrawerOpen(false);
          return next;
        });
      }
    };
    document.addEventListener('keydown', onGlobalKey);
    return () => document.removeEventListener('keydown', onGlobalKey);
  }, []);

  const navItems = user.isAdmin ? ADMIN_NAV : STAFF_NAV;
  const homePath = user.isAdmin ? '/admin/overview' : '/home';
  const unitLabel = user.isAdmin ? 'Hospital IT · Administration' : (user.department ? `${user.department} Department` : 'Clinical Care');
  const navigation = navItems.map((item) => (
    <Link key={item.to} to={item.to} className={item.on(pathname) ? 'active' : ''}
      aria-current={item.on(pathname) ? 'page' : undefined} onClick={onDrawerNavClick}>
      <Icon name={item.icon} size={17} />
      <span>{item.label}</span>
    </Link>
  ));
  const profile = (
    <>
      <Initials name={user.name} />
      <span className="mk-text">
        <b>{user.name}</b>
        <small>{[user.staffId, user.isAdmin ? 'Administrator' : (user.department || 'Clinical Staff')].filter(Boolean).join(' · ')}</small>
      </span>
    </>
  );

  return (
    <div className="mk-shell">
      <a
        href="#main-content"
        className="skip-link"
        tabIndex={mobileModalOpen ? -1 : undefined}
        aria-hidden={mobileModalOpen || undefined}
        inert={mobileModalOpen ? '' : undefined}
      >
        Skip to content
      </a>
      <div
        className={drawerOpen ? 'drawer-backdrop open' : 'drawer-backdrop'}
        onClick={dismissDrawer}
        aria-hidden="true"
      />

      {isMobile && (
        <aside
          id="workspace-sidebar"
          ref={sidebarRef}
          className={drawerOpen ? 'sidebar open' : 'sidebar'}
          role={mobileModalOpen ? 'dialog' : undefined}
          aria-modal={mobileModalOpen ? 'true' : undefined}
          aria-label="Hospital portal navigation"
          aria-hidden={!drawerOpen || undefined}
          inert={!drawerOpen ? '' : undefined}
        >
          <div className="brand">
            <Link to={homePath} className="brand-link" onClick={onDrawerNavClick}>
              <MedKeyLogo dark />
            </Link>
            <button
              ref={closeBtnRef}
              type="button"
              className="drawer-close-btn"
              aria-label="Close navigation menu"
              onClick={dismissDrawer}
            >
              <Icon name="x" size={18} />
            </button>
          </div>

          <div className="sidebar-unit">
            <Icon name="building" size={14} />
            <span>{unitLabel}</span>
          </div>

          <div className="nav-section-label">
            {user.isAdmin ? 'System Administration' : 'Clinical Records'}
          </div>

          <nav className="nav" aria-label={user.isAdmin ? 'Administration' : 'Clinical workspace'}>
            {navigation}
          </nav>

          <div className="sidebar-foot">
            {user.isAdmin ? (
              <div className="user-chip">{profile}</div>
            ) : (
              <Link to="/account" className={`user-chip user-chip--link${pathname.startsWith('/account') ? ' active' : ''}`}
                onClick={onDrawerNavClick}>{profile}</Link>
            )}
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
      )}

      <div inert={mobileModalOpen ? '' : undefined}>
        <header className="mk-header">
          <div className="mk-bar">
            <Link className="mk-brand" to={homePath}><MedKeyLogo /></Link>
            {!isMobile && (
              <nav className="mk-nav" ref={sidebarRef} aria-label={user.isAdmin ? 'Administration' : 'Clinical workspace'}>
                {navigation}
              </nav>
            )}
            <div className="mk-tools">
              {USE_MOCK && <span className="demo-label">Demo</span>}
              <button type="button" className="mk-search"
                onClick={() => { setDrawerOpen(false); setSearchOpen(true); }}
                aria-label={user.isAdmin ? 'Search hospital accounts' : 'Search clinical records'}>
                <Icon name="search" size={17} />
                <span>{user.isAdmin ? 'Search accounts' : 'Search records'}</span>
                <kbd>Ctrl K</kbd>
              </button>
              {!user.isAdmin && <NotificationsPopover />}
              {isMobile ? (
                <button ref={menuBtnRef} type="button" className="mk-square" aria-label="Open navigation menu"
                  aria-expanded={drawerOpen} aria-controls="workspace-sidebar" onClick={() => setDrawerOpen(true)}>
                  <Icon name="menu" size={21} />
                </button>
              ) : (
                <>
                  {user.isAdmin ? <div className="mk-profile">{profile}</div> : (
                    <Link to="/account" aria-label={`${user.name} · Account & workstations`} title="Account & workstations" className="mk-profile"
                      aria-current={pathname.startsWith('/account') ? 'page' : undefined}>{profile}</Link>
                  )}
                  <button type="button" className="mk-square" disabled={signingOut} onClick={handleLogout}
                    title="Sign out" aria-label={signingOut ? 'Signing out…' : 'Sign out'}>
                    <Icon name="logout" />
                  </button>
                </>
              )}
            </div>
          </div>
        </header>
        <main ref={mainRef} id="main-content" tabIndex={-1} className="main mk-main">
          {locked && (
            <Notice tone="warn">
              {status === 'MISSING_LOCAL' ? 'Document keys are locked in this tab.' : 'Document access setup is incomplete.'}
              {' '}<Link to="/account" state={{ returnTo: pathname + search + hash }}>{setup ? 'Set up document access' : 'Restore document access'}</Link>
            </Notice>
          )}
          {children ?? <Outlet key={unlockCount} context={{ isMobile }} />}
        </main>
      </div>

      {locked && !dismissed && (
        <RecoveryDialog
          key={locKey}
          title={setup ? 'Set up document access' : 'Unlock document access'}
          userId={user.id}
          setup={setup}
          independent={independent}
          onClose={() => { setDismissed(true); refresh(); }}
          onDone={() => {
            setDismissed(true);
            refresh();
            setUnlockCount(count => count + 1);
            toast('Document access unlocked in this tab.');
          }}
        />
      )}
      <GlobalSearchModal open={searchOpen} onClose={() => setSearchOpen(false)} isAdmin={user.isAdmin} />
    </div>
  );
}
