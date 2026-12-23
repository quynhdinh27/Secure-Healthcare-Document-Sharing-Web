import { useEffect, useRef, useState } from 'react';
import { api } from '../api/endpoints';
import { nEvent } from '../api/normalize';
import { fmtDateTime } from '../utils/format';
import { ErrorState, LoadOlderEvents, Loading, Table } from './ui';

function folderActivityRows(items) {
  return items.map(nEvent).filter((event) => !/^(KEY_|ROTATION_|DEVICE_)/.test(event.type ?? ''));
}

/* Folder Activity tab (Owner only) */
export function FolderActivityPanel({ folderId }) {
  const [state, setState] = useState({
    scope: folderId, rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null,
  });
  const [reloadTick, setReloadTick] = useState(0);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    setState({
      scope: folderId, rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null,
    });
    api.listAuditEventsPage({ folderId, limit: 50 }).then(
      (p) => {
        if (seqRef.current !== seq) return;
        setState({
          scope: folderId,
          rows: folderActivityRows(p.items),
          nextCursor: p.nextCursor,
          loading: false,
          error: null,
          loadingMore: false,
          moreError: null,
        });
      },
      (error) => {
        if (seqRef.current !== seq) return;
        setState({
          scope: folderId, rows: [], nextCursor: null, loading: false, error, loadingMore: false, moreError: null,
        });
      },
    );
  }, [folderId, reloadTick]);

  async function loadOlder() {
    if (state.scope !== folderId || !state.nextCursor || state.loadingMore) return;
    const seq = seqRef.current;
    const cursor = state.nextCursor;
    setState((prev) => ({ ...prev, loadingMore: true, moreError: null }));
    try {
      const p = await api.listAuditEventsPage({ folderId, limit: 50, before: cursor });
      if (seqRef.current !== seq) return;
      const cleanRows = folderActivityRows(p.items);
      setState((prev) => ({
        ...prev,
        rows: [...prev.rows, ...cleanRows],
        nextCursor: p.nextCursor,
        loadingMore: false,
        moreError: null,
      }));
    } catch (error) {
      if (seqRef.current !== seq) return;
      if (error?.status === 403) {
        setState({
          scope: folderId, rows: [], nextCursor: null, loading: false, error, loadingMore: false, moreError: null,
        });
        return;
      }
      setState((prev) => ({ ...prev, loadingMore: false, moreError: error }));
    }
  }

  if (state.scope !== folderId || state.loading) return <Loading label="Loading folder activity…" />;
  const accessDenied = state.error?.status === 403;
  if (state.error && !accessDenied) {
    return <ErrorState error={state.error} onRetry={() => setReloadTick((t) => t + 1)} />;
  }
  return (
    <section className="worklist-panel" aria-label="Folder activity">
      {!accessDenied && (
        <Table
          caption="Folder activity"
          compact
          rows={state.rows}
          empty="No activity yet."
          columns={[
            { key: 'at', label: 'Time', width: '22%', render: (r) => <span className="tabular">{fmtDateTime(r.at)}</span> },
            { key: 'label', label: 'Activity', width: '28%', wrap: true },
            { key: 'actor', label: 'Member', width: '24%', wrap: true },
            { key: 'item', label: 'Item', width: '26%', wrap: true, render: (r) => r.item || '—' },
          ]}
        />
      )}
      <LoadOlderEvents
        hasMore={!!state.nextCursor}
        loading={state.loadingMore}
        error={state.moreError}
        onLoad={loadOlder}
        unavailableMessage={accessDenied ? 'Folder activity is visible to the folder owner only.' : undefined}
      />
    </section>
  );
}
