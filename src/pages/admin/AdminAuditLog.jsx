import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/endpoints';
import { nEvent } from '../../api/normalize';
import { Button, ErrorState, LoadOlderEvents, Loading, PageHeader, SearchInput, StatusBadge, Table } from '../../components/ui';
import { fmtDateTime } from '../../utils/format';
import { normalizeSearch } from '../../utils/search';

const SYSTEM_FILTERS = [
  { key: 'ALL', label: 'All' },
  { key: 'ACCOUNTS', label: 'Accounts', regex: /^(ADMIN_|ACCOUNT_)/ },
  { key: 'AUTH', label: 'Sign-ins', regex: /^AUTH_/ },
  { key: 'FILES', label: 'Folders & files', regex: /^(FOLDER_|DOCUMENT_|CIPHERTEXT_|UNPUBLISHED_|UNSTAGED_)/ },
  { key: 'ACCESS', label: 'Permissions', regex: /^MEMBER_/ },
];

export default function AdminAuditLog() {
  const [filter, setFilter] = useState('ALL');
  const [resultFilter, setResultFilter] = useState('ALL');
  const [query, setQuery] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [state, setState] = useState({
    rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null,
  });
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    setState({ rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null });
    api.listAuditEventsPage({ scope: 'admin', category: 'SYSTEM', limit: 50 }).then(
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
      const p = await api.listAuditEventsPage({ scope: 'admin', category: 'SYSTEM', limit: 50, before: cursor });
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
      if (error?.status === 403) {
        setState({ rows: [], nextCursor: null, loading: false, error, loadingMore: false, moreError: null });
        return;
      }
      setState((prev) => ({ ...prev, loadingMore: false, moreError: error }));
    }
  }

  const metrics = useMemo(() => {
    const rows = state.rows;
    return {
      total: rows.length,
      iam: rows.filter((e) => /^(ADMIN_|ACCOUNT_|AUTH_)/.test(e.type ?? '')).length,
      clinical: rows.filter((e) => /^(FOLDER_|DOCUMENT_|CIPHERTEXT_|MEMBER_)/.test(e.type ?? '')).length,
      failures: rows.filter((e) => String(e.result || '').toUpperCase() === 'FAILURE').length,
    };
  }, [state.rows]);

  const filtered = useMemo(() => {
    const rule = SYSTEM_FILTERS.find((f) => f.key === filter);
    const q = normalizeSearch(query.trim());
    return state.rows.filter((e) => {
      if (rule?.regex && !rule.regex.test(e.type ?? '')) return false;
      if (resultFilter !== 'ALL' && String(e.result || '').toUpperCase() !== resultFilter) return false;
      if (!q) return true;
      return [e.label, e.type, e.actor, e.item, e.staffId, e.detail, e.folderCode]
        .some((v) => normalizeSearch(v).includes(q));
    });
  }, [state.rows, filter, resultFilter, query]);

  const accessDenied = state.error?.status === 403;
  const hasFilters = filter !== 'ALL' || resultFilter !== 'ALL' || Boolean(query.trim());

  return (
    <>
      <PageHeader title="Audit log" />

      {!accessDenied && (
        <section className="metric-strip" aria-label="System audit summary">
          <div className="metric-cell metric-cell--static">
            <span className="metric-cell__label">Loaded events</span>
            <strong className="metric-cell__val tabular">{state.loading ? '…' : metrics.total}</strong>
          </div>
          <div className="metric-cell metric-cell--static">
            <span className="metric-cell__label">Accounts &amp; sign-ins</span>
            <strong className="metric-cell__val tabular">{state.loading ? '…' : metrics.iam}</strong>
          </div>
          <div className="metric-cell metric-cell--static">
            <span className="metric-cell__label">Folders &amp; permissions</span>
            <strong className="metric-cell__val tabular">{state.loading ? '…' : metrics.clinical}</strong>
          </div>
          <div className={`metric-cell metric-cell--static${metrics.failures > 0 ? ' metric-cell--danger' : ''}`}>
            <span className="metric-cell__label">Failed events</span>
            <strong className="metric-cell__val tabular">{state.loading ? '…' : metrics.failures}</strong>
          </div>
        </section>
      )}

      <section className="worklist-panel" aria-label="System audit log">
        <div className="worklist-bar">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="Search event, actor, or target…"
            ariaLabel="Search system audit log"
          />
          <div className="filter-pills" role="group" aria-label="Filter system events">
            {SYSTEM_FILTERS.map((f) => (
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
          <select
            className="select"
            aria-label="Filter by result"
            value={resultFilter}
            onChange={(e) => setResultFilter(e.target.value)}
          >
            <option value="ALL">All results</option>
            <option value="SUCCESS">Success</option>
            <option value="FAILURE">Failure</option>
          </select>
          {hasFilters && (
            <Button size="sm" onClick={() => { setFilter('ALL'); setResultFilter('ALL'); setQuery(''); }}>Clear</Button>
          )}
        </div>

        {state.loading ? (
          <div className="worklist-state"><Loading label="Loading audit log…" /></div>
        ) : accessDenied ? null : state.error ? (
          <div className="worklist-state"><ErrorState error={state.error} onRetry={() => setReloadTick((t) => t + 1)} /></div>
        ) : (
          <>
            <Table
              caption="System audit log"
              compact
              rows={filtered}
              empty={!hasFilters ? 'No system events recorded yet.' : 'No matching system events.'}
              columns={[
                { key: 'at', label: 'Time', width: '19%', render: (r) => <span className="tabular">{fmtDateTime(r.at)}</span> },
                {
                  key: 'label',
                  label: 'Event',
                  width: '26%',
                  wrap: true,
                  render: (r) => (
                    <>
                      <strong>{r.label}</strong>
                      <span className="tbl-subline tbl-mobile-only"><StatusBadge status={r.result || 'NOT_RECORDED'} /></span>
                    </>
                  ),
                },
                {
                  key: 'actor',
                  label: 'Actor',
                  width: '18%',
                  wrap: true,
                  render: (r) => r.actor || (String(r.type || '').startsWith('AUTH_') ? 'Unidentified' : 'System'),
                },
                {
                  key: 'item',
                  label: 'Target',
                  width: '25%',
                  wrap: true,
                  render: (r) => (
                    <>
                      <span>{r.item || r.staffId || '—'}</span>
                      {r.detail && <span className="tbl-subline">{r.detail}</span>}
                    </>
                  ),
                },
                {
                  key: 'result',
                  label: 'Result',
                  width: '12%',
                  secondary: true,
                  render: (r) => <StatusBadge status={r.result || 'NOT_RECORDED'} />,
                },
              ]}
            />
            {filtered.length > 0 && (
              <div className="worklist-foot tabular">
                <span>
                  {filtered.length === state.rows.length
                    ? `${filtered.length} event${filtered.length === 1 ? '' : 's'}`
                    : `${filtered.length} of ${state.rows.length} events`}
                </span>
              </div>
            )}
          </>
        )}
      </section>

      <LoadOlderEvents
        hasMore={!!state.nextCursor}
        loading={state.loadingMore}
        error={state.moreError}
        onLoad={loadOlder}
        unavailableMessage={accessDenied ? 'Administrator permission is required.' : undefined}
      />
    </>
  );
}
