import { useEffect, useRef, useState } from 'react';
import { api } from '../../api/endpoints';
import { nEvent } from '../../api/normalize';
import { ErrorState, LoadOlderEvents, Loading, PageHeader, StatusBadge, Table } from '../../components/ui';
import { fmtDateTime } from '../../utils/format';

export default function AdminActivity() {
  const [reloadTick, setReloadTick] = useState(0);
  const [state, setState] = useState({
    rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null,
  });
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    setState({ rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null });
    api.listAuditEventsPage({ scope: 'admin', limit: 50 }).then(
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
      const p = await api.listAuditEventsPage({ scope: 'admin', limit: 50, before: cursor });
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

  const accessDenied = state.error?.status === 403;
  return (
    <>
      <PageHeader title="Admin activity" sub="Audit trail of hospital account provisioning, profile changes, password resets, and account status." />
      {state.loading ? (
        <Loading label="Loading administrative activity…" />
      ) : accessDenied ? null : state.error ? (
        <ErrorState error={state.error} onRetry={() => setReloadTick((t) => t + 1)} />
      ) : (
        <>
          <p className="muted-note gap-b-sm">Times shown in {Intl.DateTimeFormat().resolvedOptions().timeZone}.</p>
          <Table
            caption="Administrative account activity"
            rows={state.rows}
            empty="No administrative account events recorded yet."
            columns={[
              { key: 'label', label: 'Event', width: '23%', wrap: true },
              { key: 'actor', label: 'Administrator', width: '18%', wrap: true },
              { key: 'staffId', label: 'Target ID', width: '14%', render: (r) => <span className="mono">{r.staffId || '—'}</span> },
              { key: 'at', label: 'Date & time', width: '22%', render: (r) => <span className="tabular">{fmtDateTime(r.at)}</span> },
              { key: 'detail', label: 'Details', width: '14%', wrap: true, render: (r) => r.detail || (r.item !== r.staffId ? r.item : undefined) || '—' },
              { key: 'result', label: 'Result', width: '14%', render: (r) => <StatusBadge status={r.result} /> },
            ]}
          />
        </>
      )}
      <LoadOlderEvents hasMore={!!state.nextCursor} loading={state.loadingMore} error={state.moreError} onLoad={loadOlder}
        unavailableMessage={accessDenied ? 'Hospital Administrator permission is required to view administrative activity.' : undefined} />
    </>
  );
}
