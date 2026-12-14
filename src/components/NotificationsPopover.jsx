import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api/endpoints';
import { nNotification } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { fmtDateTime } from '../utils/format';
import { emitNotificationsChanged, subscribeNotifications } from '../utils/notificationsBus';
import { Icon } from './Icons';
import { useToast } from './Providers';

export default function NotificationsPopover() {
  const { user } = useAuth();
  const nav = useNavigate();
  const { pathname } = useLocation();
  const toast = useToast();
  const wrapRef = useRef(null);
  const reqSeqRef = useRef(0);
  const listAbortRef = useRef(null);
  const activeUserRef = useRef(user?.id ?? null);
  activeUserRef.current = user?.id ?? null;

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busyAll, setBusyAll] = useState(false);
  const [items, setItems] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);

  const loadNotifications = useCallback(async () => {
    const reqUserId = activeUserRef.current;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
    if (!reqUserId) {
      setItems([]);
      setUnreadCount(0);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    listAbortRef.current = ctrl;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const res = await api.listNotifications({ limit: 8 }, { signal: ctrl.signal });
      if (ctrl.signal.aborted || reqSeqRef.current !== seq || activeUserRef.current !== reqUserId) return;
      setItems((res?.notifications ?? []).map(nNotification));
      setUnreadCount(Number(res?.unreadCount ?? 0));
    } catch (err) {
      if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
      // Non-blocking topbar badge fetch.
    } finally {
      if (!ctrl.signal.aborted && reqSeqRef.current === seq && activeUserRef.current === reqUserId) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    reqSeqRef.current += 1;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
    setItems([]);
    setUnreadCount(0);
    setOpen(false);
    setBusyAll(false);
  }, [user?.id]);

  useEffect(() => {
    loadNotifications();
    return () => {
      listAbortRef.current?.abort();
      listAbortRef.current = null;
    };
  }, [loadNotifications, pathname, user?.id]);

  useEffect(() => subscribeNotifications(() => {
    loadNotifications();
  }), [loadNotifications]);

  useEffect(() => {
    if (!open) return undefined;
    const onMouseDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  function togglePopover() {
    const next = !open;
    setOpen(next);
    if (next) loadNotifications();
  }

  function handleSelect(item) {
    setOpen(false);
    // R2-06: Navigate immediately on selection; fire read acknowledgement in the background
    // so a delayed acknowledgement can never redirect the clinician back to an earlier chart.
    if (item.folderId && item.documentId) {
      nav(`/folders/${item.folderId}/documents/${item.documentId}`);
    } else if (item.folderId) {
      nav(`/folders/${item.folderId}`);
    }
    if (!item.isRead) {
      const reqUserId = activeUserRef.current;
      reqSeqRef.current += 1;
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, isRead: true } : x)));
      setUnreadCount((c) => Math.max(0, c - 1));
      api.markNotificationRead(item.id)
        .then(() => {
          if (activeUserRef.current !== reqUserId) return;
          emitNotificationsChanged({ action: 'read', notificationId: item.id });
        })
        .catch((err) => {
          if (activeUserRef.current !== reqUserId) return;
          toast(err?.message || 'Could not mark notification as read.', 'error');
          loadNotifications();
        });
    }
  }

  async function handleMarkAllRead() {
    if (busyAll || unreadCount === 0) return;
    const reqUserId = activeUserRef.current;
    reqSeqRef.current += 1;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
    setBusyAll(true);
    try {
      await api.markAllNotificationsRead();
      if (activeUserRef.current !== reqUserId) return;
      setItems((prev) => prev.map((x) => ({ ...x, isRead: true })));
      setUnreadCount(0);
      emitNotificationsChanged({ action: 'read-all' });
    } catch (err) {
      if (activeUserRef.current !== reqUserId) return;
      toast(err?.message || 'Could not mark notifications as read.', 'error');
      loadNotifications();
    } finally {
      if (activeUserRef.current === reqUserId) {
        setBusyAll(false);
      }
    }
  }

  return (
    <div ref={wrapRef} className="notif-wrap">
      <button
        type="button"
        className={`notif-btn${open ? ' is-open' : ''}`}
        aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={togglePopover}
      >
        <Icon name="bell" size={17} />
        {unreadCount > 0 && (
          <span className="notif-badge tabular" aria-hidden="true">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div className="notif-popover" role="dialog" aria-label="Clinical updates">
          <header className="notif-popover__head">
            <strong>Updates</strong>
            {unreadCount > 0 && (
              <button
                type="button"
                className="linkbtn linkbtn--compact"
                disabled={busyAll}
                onClick={handleMarkAllRead}
              >
                {busyAll ? 'Marking…' : 'Mark all read'}
              </button>
            )}
          </header>

          <div className="notif-popover__list">
            {loading && items.length === 0 ? (
              <div className="notif-empty">Loading updates…</div>
            ) : items.length === 0 ? (
              <div className="notif-empty">No updates yet.</div>
            ) : (
              items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`notif-item${item.isRead ? '' : ' is-unread'}`}
                  onClick={() => handleSelect(item)}
                >
                  <span className="notif-dot" aria-hidden="true" />
                  <span className="notif-item__body">
                    <strong>{item.title}</strong>
                    {item.detail && <span className="notif-item__detail">{item.detail}</span>}
                    <span className="notif-item__time tabular">{fmtDateTime(item.createdAt)}</span>
                  </span>
                </button>
              ))
            )}
          </div>

          <footer className="notif-popover__foot">
            <Link to="/home" className="linkbtn linkbtn--compact" onClick={() => setOpen(false)}>
              View overview
            </Link>
          </footer>
        </div>
      )}
    </div>
  );
}
