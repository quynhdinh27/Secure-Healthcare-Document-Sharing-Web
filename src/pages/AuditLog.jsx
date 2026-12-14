import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/endpoints';
import { nEvent } from '../api/normalize';
import { Button, ErrorState, LoadOlderEvents, Loading, PageHeader, StatusBadge, Table } from '../components/ui';
import { Icon } from '../components/Icons';
import { fmtDateTime } from '../utils/format';
import { useSlidingTabIndicator } from '../utils/useSlidingTabIndicator';

const SCOPE_FILTERS = [
  { key: 'ALL', label: 'All', shortLabel: 'All' },
  { key: 'DOC', label: 'Documents & folders', shortLabel: 'Documents & folders', regex: /^(DOCUMENT_|FOLDER_|MEMBER_|CIPHERTEXT_)/ },
  { key: 'AUTH', label: 'Sign-in', shortLabel: 'Sign-in', regex: /^AUTH_/ },
];

export default function AuditLog() {
  const [filter, setFilter] = useState('ALL');
  const [reloadTick, setReloadTick] = useState(0);
  const [state, setState] = useState({
    rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null,
  });
  const seqRef = useRef(0);
  const { listRef: tabListRef, indRef: tabIndRef, setItemRef, ind: tabInd } = useSlidingTabIndicator({
    activeKey: filter,
  });

  useEffect(() => {
    const seq = ++seqRef.current;
    setState({ rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null });
    api.listAuditEventsPage({ limit: 50 }).then(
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
      const p = await api.listAuditEventsPage({ limit: 50, before: cursor });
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

  const filtered = useMemo(() => {
    const rule = SCOPE_FILTERS.find((f) => f.key === filter);
    if (!rule?.regex) return state.rows;
    return state.rows.filter((e) => rule.regex.test(e.type ?? ''));
  }, [state.rows, filter]);
  const accessDenied = state.error?.status === 403;

  return (
    <>
      <PageHeader title="Audit log" sub="Review activity recorded for your account.">
        <Button to="/security/rotation-audit">
          <Icon name="refresh" size={15} />
          <span>Key rotation log</span>
        </Button>
      </PageHeader>

      <div ref={tabListRef} className="tabs m-has-ind" role="group" aria-label="Filter audit category">
        <span
          ref={tabIndRef}
          className={`m-tab-ind${tabInd.jump ? ' is-jump' : ''}`}
          aria-hidden="true"
          style={{
            width: tabInd.w,
            height: tabInd.h,
            transform: `translate3d(${tabInd.x}px, ${tabInd.y}px, 0) scale(${tabInd.sx}, ${tabInd.sy})`,
            opacity: tabInd.ready ? 1 : 0,
          }}
        />
        {SCOPE_FILTERS.map((f) => (
          <button
            key={f.key}
            ref={setItemRef(f.key)}
            type="button"
            aria-pressed={filter === f.key}
            className={filter === f.key ? 'on' : ''}
            onClick={() => setFilter(f.key)}
          >
            <span className="tab-lbl-full">{f.label}</span>
            <span className="tab-lbl-short">{f.shortLabel}</span>
          </button>
        ))}
      </div>

      {state.loading ? (
        <Loading label="Loading audit log…" />
      ) : accessDenied ? null : state.error ? (
        <ErrorState error={state.error} onRetry={() => setReloadTick((t) => t + 1)} />
      ) : (
        <>
          <p className="muted-note gap-b-sm">Times shown in {Intl.DateTimeFormat().resolvedOptions().timeZone}.</p>
          <Table
            caption="Personal audit log"
            rows={filtered}
            empty={state.nextCursor && filter !== 'ALL'
              ? { title: 'No matching events in the events loaded so far', description: 'Load older events to keep looking.' }
              : { title: filter === 'ALL' ? 'No activity recorded yet' : 'No matching events' }}
            columns={[
              { key: 'label', label: 'Activity', width: '24%', wrap: true },
              { key: 'item', label: 'Target', width: '22%', wrap: true, render: (r) => r.item || '—' },
              { key: 'at', label: 'Date & time', width: '22%', render: (r) => <span className="tabular">{fmtDateTime(r.at)}</span> },
              { key: 'detail', label: 'Details', width: '20%', wrap: true, render: (r) => (r.detail || r.folder) ? (
                <details className="audit-event">
                  <summary>Event details</summary>
                  {r.folder && <p>Folder · <span className="mono">{r.folder}</span></p>}
                  {r.detail && <p>{r.detail}</p>}
                </details>
              ) : '—' },
              { key: 'result', label: 'Result', width: '12%', render: (r) => <StatusBadge status={r.result} /> },
            ]}
          />
        </>
      )}
      <LoadOlderEvents hasMore={!!state.nextCursor} loading={state.loadingMore} error={state.moreError} onLoad={loadOlder}
        unavailableMessage={accessDenied ? 'You do not have permission to view this audit log.' : undefined} />
    </>
  );
}
