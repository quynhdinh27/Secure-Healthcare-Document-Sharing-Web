import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api/endpoints';
import { nFolder, nNotification } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { Icon } from '../components/Icons';
import { useToast } from '../components/Providers';
import { Async, Button } from '../components/ui';
import { RecentDocuments } from '../components/RecentDocuments';
import { FolderRow } from '../components/FolderBrowser';
import { Initials } from '../components/MedKey';
import { fmtDateTime } from '../utils/format';
import { useAsync } from '../utils/hooks';
import { emitNotificationsChanged, subscribeNotifications } from '../utils/notificationsBus';

export default function Dashboard() {
  const { user } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const [notifBusy, setNotifBusy] = useState(false);

  const notifSeqRef = useRef(0);
  const notifAbortRef = useRef(null);
  const activeUserRef = useRef(user?.id ?? null);
  activeUserRef.current = user?.id ?? null;

  const [notifs, setNotifs] = useState({ loading: true, error: null, data: null });

  const sum = useAsync(() => api.getDashboardSummary(), [user.id]);

  const loadNotifs = useCallback(async () => {
    const reqUserId = activeUserRef.current;
    notifAbortRef.current?.abort();
    notifAbortRef.current = null;
    if (!reqUserId) {
      setNotifs({ loading: false, error: null, data: { items: [], unreadCount: 0 } });
      return;
    }
    const ctrl = new AbortController();
    notifAbortRef.current = ctrl;
    const seq = ++notifSeqRef.current;
    setNotifs((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const res = await api.listNotifications({ limit: 6 }, { signal: ctrl.signal });
      if (ctrl.signal.aborted || notifSeqRef.current !== seq || activeUserRef.current !== reqUserId) return;
      setNotifs({
        loading: false,
        error: null,
        data: {
          items: (res?.notifications ?? []).map(nNotification),
          unreadCount: Number(res?.unreadCount ?? 0),
        },
      });
    } catch (err) {
      if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
      if (notifSeqRef.current !== seq || activeUserRef.current !== reqUserId) return;
      setNotifs((prev) => ({ ...prev, loading: false, error: err }));
    }
  }, []);

  useEffect(() => {
    notifSeqRef.current += 1;
    notifAbortRef.current?.abort();
    notifAbortRef.current = null;
    setNotifBusy(false);
    setNotifs({ loading: true, error: null, data: null });
    loadNotifs();
    return () => {
      notifAbortRef.current?.abort();
      notifAbortRef.current = null;
    };
  }, [user.id, loadNotifs]);

  useEffect(() => subscribeNotifications(() => {
    loadNotifs();
  }), [loadNotifs]);

  const recentFolders = (sum.data?.recentFolders ?? []).slice(0, 5);
  const unreadCount = notifs.data?.unreadCount ?? 0;
  const notifItems = notifs.data?.items ?? [];

  function metricValue(state, value) {
    if (state.loading && !state.data) return '…';
    if (state.error) return '—';
    return value ?? 0;
  }

  async function markOneRead(item, e) {
    if (e) e.stopPropagation();
    if (item.isRead) return;
    const reqUserId = activeUserRef.current;
    notifSeqRef.current += 1;
    notifAbortRef.current?.abort();
    notifAbortRef.current = null;
    setNotifs((prev) => (prev.data ? {
      ...prev,
      data: {
        items: prev.data.items.map((x) => (x.id === item.id ? { ...x, isRead: true } : x)),
        unreadCount: Math.max(0, prev.data.unreadCount - 1),
      },
    } : prev));
    try {
      await api.markNotificationRead(item.id);
      if (activeUserRef.current !== reqUserId) return;
      emitNotificationsChanged({ action: 'read', notificationId: item.id });
    } catch (err) {
      if (activeUserRef.current !== reqUserId) return;
      toast(err?.message || 'Could not mark notification as read.', 'error');
      loadNotifs();
    }
  }

  async function markAllRead() {
    if (notifBusy || unreadCount === 0) return;
    const reqUserId = activeUserRef.current;
    notifSeqRef.current += 1;
    notifAbortRef.current?.abort();
    notifAbortRef.current = null;
    setNotifBusy(true);
    try {
      await api.markAllNotificationsRead();
      if (activeUserRef.current !== reqUserId) return;
      setNotifs((prev) => (prev.data ? {
        ...prev,
        data: {
          items: prev.data.items.map((x) => ({ ...x, isRead: true })),
          unreadCount: 0,
        },
      } : prev));
      emitNotificationsChanged({ action: 'read-all' });
    } catch (err) {
      if (activeUserRef.current !== reqUserId) return;
      toast(err?.message || 'Could not mark notifications as read.', 'error');
      loadNotifs();
    } finally {
      if (activeUserRef.current === reqUserId) {
        setNotifBusy(false);
      }
    }
  }

  function openNotification(item) {
    // R2-06: Navigate immediately on selection; mark-read runs in the background so a slow
    // acknowledgement can never redirect the clinician back to an earlier patient's chart.
    if (!item.isRead) {
      void markOneRead(item);
    }
    if (item.folderId && item.documentId) {
      nav(`/folders/${item.folderId}/documents/${item.documentId}`);
    } else if (item.folderId) {
      nav(`/folders/${item.folderId}`);
    }
  }

  return (
    <>
      <header className="mk-welcome">
        <h1>Welcome, {user.name}</h1>
        <p>
          {notifs.loading && !notifs.data ? 'Checking for updates…' : notifs.error
            ? 'Unable to load team updates.'
            : unreadCount ? `You have ${unreadCount} unread update${unreadCount === 1 ? '' : 's'} from your care team.`
              : 'You’re up to date with your care team.'}
        </p>
      </header>
      <div className="mk-overview">
        <aside className="home-side" aria-labelledby="recent-updates-h">
          <section className="worklist-panel">
            <div className="panel-head">
              <h2 id="recent-updates-h">Team updates</h2>
              {unreadCount > 0 && (
                <button
                  type="button"
                  className="linkbtn linkbtn--compact"
                  disabled={notifBusy}
                  onClick={markAllRead}
                >
                  {notifBusy ? 'Marking…' : 'Mark all read'}
                </button>
              )}
            </div>
            <Async state={{ ...notifs, reload: loadNotifs }}>
              {() => (
                notifItems.length === 0 ? (
                  <div className="updates-empty">No recent updates.</div>
                ) : (
                  <ul className="updates-list">
                    {notifItems.map((item) => (
                      <li key={item.id} className={`updates-row${item.isRead ? '' : ' is-unread'}`}>
                        <button
                          type="button"
                          className="updates-row__main"
                          onClick={() => openNotification(item)}
                        >
                          {item.actorName ? <Initials name={item.actorName} /> : <Icon name="bell" />}
                          <span className="updates-row__copy">
                            <strong>{item.title}</strong>
                            {item.detail && <span className="updates-row__detail">{item.detail}</span>}
                            <span className="updates-row__time tabular">{fmtDateTime(item.createdAt)}</span>
                          </span>
                        </button>
                        {!item.isRead && (
                          <button
                            type="button"
                            className="linkbtn linkbtn--compact updates-row__mark"
                            onClick={(e) => markOneRead(item, e)}
                          >
                            Mark read
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )
              )}
            </Async>
          </section>
        </aside>
        <section aria-labelledby="recent-folders-h" className="worklist-panel">
          <div className="panel-head">
            <h2 id="recent-folders-h">Recent folders</h2>
            <Link className="linkbtn linkbtn--compact" to="/folders">View all <Icon name="chevron-right" size={15} /></Link>
          </div>
          <Async state={sum}>
            {() => (
              <div className="mk-recent-folders">
                {recentFolders.length ? recentFolders.map((f) => (
                  <FolderRow key={f.folderId} folder={nFolder(f)} recent />
                )) : <p className="muted">No treatment folders yet</p>}
                <Button variant="primary" size="sm" to="/folders" state={{ create: true }}>
                  <Icon name="plus" size={16} /> New folder
                </Button>
              </div>
            )}
          </Async>
        </section>
      </div>
      <section className="metric-strip" aria-label="Workspace summary">
        <Link to="/folders" className="metric-cell">
          <span className="metric-cell__label">Assigned folders</span>
          <strong className="metric-cell__val tabular">{metricValue(sum, sum.data?.folderCount)}</strong>
        </Link>
        <Link to="/folders" className="metric-cell">
          <span className="metric-cell__label">Documents</span>
          <strong className="metric-cell__val tabular">{metricValue(sum, sum.data?.documentCount)}</strong>
        </Link>
        <Link to="/folders?role=OWNER" className="metric-cell">
          <span className="metric-cell__label">Owned folders</span>
          <strong className="metric-cell__val tabular">
            {metricValue(sum, sum.data?.ownedCount ?? recentFolders.filter((f) => f.role === 'OWNER').length)}
          </strong>
        </Link>
        <div className="metric-cell metric-cell--static">
          <span className="metric-cell__label">Unread updates</span>
          <strong className="metric-cell__val tabular">{metricValue(notifs, unreadCount)}</strong>
        </div>
      </section>

      <RecentDocuments summary={sum} />
    </>
  );
}
