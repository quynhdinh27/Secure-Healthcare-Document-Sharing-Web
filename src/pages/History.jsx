import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/endpoints';
import { describeDetails, nEvent } from '../api/normalize';
import { Button, Empty, ErrorState, LoadOlderEvents, Loading, PageHeader, SearchInput } from '../components/ui';
import { Icon } from '../components/Icons';
import { fmtDate } from '../utils/format';
import { normalizeSearch } from '../utils/search';

const FILTERS = [
  { key: 'ALL', label: 'All' },
  { key: 'DOCS', label: 'Documents', regex: /^(DOCUMENT_|CIPHERTEXT_)/ },
  { key: 'ACCESS', label: 'Permissions', regex: /^MEMBER_/ },
  { key: 'FOLDERS', label: 'Folders', regex: /^FOLDER_/ },
];

function fmtClockTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function dayBucket(iso) {
  if (!iso) return { key: 'unknown', label: 'Recorded activity' };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { key: 'unknown', label: 'Recorded activity' };
  const now = new Date();
  const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yestKey = `${yest.getFullYear()}-${yest.getMonth()}-${yest.getDate()}`;
  const rowKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  if (rowKey === todayKey) return { key: rowKey, label: 'Today' };
  if (rowKey === yestKey) return { key: rowKey, label: 'Yesterday' };
  return { key: rowKey, label: fmtDate(iso) };
}

function eventVisual(type = '') {
  if (type === 'DOCUMENT_UPLOADED' || type === 'DOCUMENT_VERSION_UPLOADED') {
    return { icon: 'upload', tone: 'primary' };
  }
  if (type === 'DOCUMENT_DOWNLOADED' || type === 'CIPHERTEXT_SERVED') {
    return { icon: 'download', tone: 'info' };
  }
  if (type === 'DOCUMENT_DELETED' || type === 'FOLDER_DELETED' || type === 'FOLDER_DELETION_REQUESTED' || type === 'MEMBER_REVOKED') {
    return { icon: 'trash', tone: 'danger' };
  }
  if (type.startsWith('MEMBER_')) {
    return { icon: 'users', tone: 'teal' };
  }
  if (type.startsWith('DOCUMENT_')) {
    return { icon: 'edit', tone: 'neutral' };
  }
  return { icon: 'folder', tone: 'neutral' };
}

export default function History() {
  const [filter, setFilter] = useState('ALL');
  const [query, setQuery] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [state, setState] = useState({
    rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null,
  });
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    setState({ rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null });
    api.listAuditEventsPage({ scope: 'history', limit: 50 }).then(
      (p) => {
        if (seqRef.current !== seq) return;
        setState({
          rows: p.items.map(nEvent),
          nextCursor: p.nextCursor,
          loading: false,
          error: null,
          loadingMore: false,
          moreError: null,
        });
      },
      (error) => {
        if (seqRef.current !== seq) return;
        setState({ rows: [], nextCursor: null, loading: false, error, loadingMore: false, moreError: null });
      },
    );
  }, [reloadTick]);

  async function loadOlder() {
    if (!state.nextCursor || state.loadingMore) return;
    const seq = seqRef.current;
    const cursor = state.nextCursor;
    setState((prev) => ({ ...prev, loadingMore: true, moreError: null }));
    try {
      const p = await api.listAuditEventsPage({ scope: 'history', limit: 50, before: cursor });
      if (seqRef.current !== seq) return;
      setState((prev) => ({
        ...prev,
        rows: [...prev.rows, ...p.items.map(nEvent)],
        nextCursor: p.nextCursor,
        loadingMore: false,
        moreError: null,
      }));
    } catch (error) {
      if (seqRef.current !== seq) return;
      setState((prev) => ({ ...prev, loadingMore: false, moreError: error }));
    }
  }

  const filtered = useMemo(() => {
    const rule = FILTERS.find((f) => f.key === filter);
    const q = normalizeSearch(query.trim());
    return state.rows.filter((e) => {
      if (rule?.regex && !rule.regex.test(e.type ?? '')) return false;
      if (!q) return true;
      return [e.label, e.item, e.folderName, e.detail, e.folderCode]
        .some((v) => normalizeSearch(v).includes(q));
    });
  }, [state.rows, filter, query]);

  const groups = useMemo(() => {
    const out = [];
    for (const row of filtered) {
      const bucket = dayBucket(row.at);
      const last = out[out.length - 1];
      if (!last || last.key !== bucket.key) {
        out.push({ key: bucket.key, label: bucket.label, rows: [row] });
      } else {
        last.rows.push(row);
      }
    }
    return out;
  }, [filtered]);

  const hasFilters = filter !== 'ALL' || Boolean(query.trim());

  return (
    <>
      <PageHeader title="History" />

      <section className="worklist-panel" aria-label="Activity history">
        <div className="worklist-bar">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="Search documents, members, or folders…"
            ariaLabel="Search activity history"
          />
          <div className="filter-pills" role="group" aria-label="Filter history">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                className={`filter-pill${filter === f.key ? ' is-active' : ''}`}
                aria-pressed={filter === f.key}
                onClick={() => setFilter(f.key)}
              >
                {f.label}
              </button>
            ))}
          </div>
          {hasFilters && (
            <Button size="sm" onClick={() => { setFilter('ALL'); setQuery(''); }}>Clear</Button>
          )}
        </div>

        {state.loading ? (
          <div className="worklist-state"><Loading label="Loading history…" /></div>
        ) : state.error ? (
          <div className="worklist-state"><ErrorState error={state.error} onRetry={() => setReloadTick((t) => t + 1)} /></div>
        ) : groups.length === 0 ? (
          <Empty
            title={hasFilters ? 'No matching activity' : 'No activity recorded yet'}
            action={hasFilters ? <Button size="sm" onClick={() => { setFilter('ALL'); setQuery(''); }}>Clear filters</Button> : undefined}
          />
        ) : (
          <div className="history-ledger">
            {groups.map((group) => (
              <section key={group.key} className="ledger-day" aria-label={group.label}>
                <header className="ledger-day__head">
                  <h3>{group.label}</h3>
                  <span className="tabular">{group.rows.length} {group.rows.length === 1 ? 'entry' : 'entries'}</span>
                </header>
                <ul className="ledger-list">
                  {group.rows.map((r) => {
                    const vis = eventVisual(r.type);
                    const cleanDetail = r.detailsObj ? describeDetails(r.detailsObj, { staff: true }) : r.detail;
                    const folderContext = r.folderName && r.item !== r.folderName ? r.folderName : '';
                    return (
                      <li key={r.id} className="ledger-row">
                        <time className="ledger-time mono" dateTime={r.at || undefined}>
                          {fmtClockTime(r.at)}
                        </time>
                        <span className={`ledger-icon ledger-icon--${vis.tone}`} aria-hidden="true">
                          <Icon name={vis.icon} size={14} />
                        </span>
                        <div className="ledger-body">
                          <div className="ledger-primary">
                            <span className="ledger-action">{r.label}</span>
                            {r.item && <strong className="ledger-target">{r.item}</strong>}
                          </div>
                          {(folderContext || cleanDetail) && (
                            <div className="ledger-meta">
                              {folderContext && <span className="ledger-chip">{folderContext}</span>}
                              {cleanDetail && <span>{cleanDetail}</span>}
                            </div>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}

        {!state.loading && !state.error && filtered.length > 0 && (
          <div className="worklist-foot tabular">
            <span>{filtered.length} {filtered.length === 1 ? 'activity' : 'activities'}</span>
          </div>
        )}
      </section>

      <LoadOlderEvents
        hasMore={!!state.nextCursor}
        loading={state.loadingMore}
        error={state.moreError}
        onLoad={loadOlder}
      />
    </>
  );
}
