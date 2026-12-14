import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/endpoints';
import { nEvent, nRotation } from '../../api/normalize';
import { Async, Button, ErrorState, LoadOlderEvents, Loading, PageHeader, Pagination, Progress, SearchInput, StatusBadge, Table } from '../../components/ui';
import { Icon } from '../../components/Icons';
import { fmtDateTime } from '../../utils/format';
import { useAsync } from '../../utils/hooks';
import { useSlidingTabIndicator } from '../../utils/useSlidingTabIndicator';
import { normalizeSearch } from '../../utils/search';

const KEY_EVENT_FILTERS = [
  { key: 'ALL', label: 'All' },
  { key: 'ROTATION', label: 'DEK rotations', regex: /^ROTATION_/ },
  { key: 'COMPROMISE', label: 'Compromises', regex: /^KEY_(COMPROMISE|RETIRED|ROTATED)/ },
];

export default function AdminSecurityLog() {
  const [tab, setTab] = useState('rotations');
  const [rotationQuery, setRotationQuery] = useState('');
  const [eventFilter, setEventFilter] = useState('ALL');
  const [eventQuery, setEventQuery] = useState('');
  const [jobPage, setJobPage] = useState(1);
  const [reloadTick, setReloadTick] = useState(0);
  const [eventState, setEventState] = useState({
    rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null,
  });
  const seqRef = useRef(0);

  const rotations = useAsync(
    () => api.listAdminRotationsPage(jobPage).then((p) => ({
      rows: p.items.map(nRotation),
      nextPage: p.nextPage,
    })),
    [jobPage, reloadTick],
  );

  useEffect(() => {
    const seq = ++seqRef.current;
    setEventState({ rows: [], nextCursor: null, loading: true, error: null, loadingMore: false, moreError: null });
    api.listAuditEventsPage({ scope: 'admin', category: 'KEY', limit: 50 }).then(
      (p) => {
        if (seqRef.current !== seq) return;
        setEventState({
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
        setEventState({ rows: [], nextCursor: null, loading: false, error, loadingMore: false, moreError: null });
      },
    );
  }, [reloadTick]);

  async function loadOlderEvents() {
    if (!eventState.nextCursor || eventState.loadingMore) return;
    const seq = seqRef.current;
    const cursor = eventState.nextCursor;
    setEventState((prev) => ({ ...prev, loadingMore: true, moreError: null }));
    try {
      const p = await api.listAuditEventsPage({ scope: 'admin', category: 'KEY', limit: 50, before: cursor });
      if (seqRef.current !== seq) return;
      setEventState((prev) => ({
        ...prev,
        rows: [...prev.rows, ...p.items.map(nEvent)],
        nextCursor: p.nextCursor,
        loadingMore: false,
        moreError: null,
      }));
    } catch (error) {
      if (seqRef.current !== seq) return;
      setEventState((prev) => ({ ...prev, loadingMore: false, moreError: error }));
    }
  }

  const { listRef: tabListRef, indRef: tabIndRef, setItemRef, ind: tabInd } = useSlidingTabIndicator({
    activeKey: tab,
    deps: [rotations.data, eventState.rows.length],
  });

  const rotationRows = rotations.data?.rows ?? [];
  const filteredRotations = useMemo(() => {
    const q = rotationQuery.trim().toLowerCase();
    if (!q) return rotationRows;
    return rotationRows.filter((r) => [r.folderCode, r.keySessionId, r.reasonLabel, r.status]
      .some((v) => String(v || '').toLowerCase().includes(q)));
  }, [rotationRows, rotationQuery]);

  const filteredEvents = useMemo(() => {
    const rule = KEY_EVENT_FILTERS.find((f) => f.key === eventFilter);
    const q = normalizeSearch(eventQuery.trim());
    return eventState.rows.filter((e) => {
      if (rule?.regex && !rule.regex.test(e.type ?? '')) return false;
      if (!q) return true;
      return [e.label, e.type, e.actor, e.keyId, e.item, e.detail]
        .some((v) => normalizeSearch(v).includes(q));
    });
  }, [eventState.rows, eventFilter, eventQuery]);

  const completedCount = rotationRows.filter((r) => r.status === 'COMPLETED').length;
  const activeCount = rotationRows.filter((r) => !['COMPLETED', 'CANCELLED', 'SUPERSEDED'].includes(r.status)).length;
  const compromiseCount = eventState.rows.filter((e) => /^KEY_COMPROMISE/.test(e.type ?? '')).length;

  return (
    <>
      <PageHeader title="Security log" />

      <section aria-label="Key security summary" className="metric-strip metric-strip--three">
        <div className="metric-cell metric-cell--static">
          <span className="metric-cell__label">Completed DEK rotations</span>
          <strong className="metric-cell__val tabular">{rotations.loading && !rotations.data ? '…' : completedCount}</strong>
        </div>
        <div className={`metric-cell metric-cell--static${activeCount > 0 ? ' metric-cell--warn' : ''}`}>
          <span className="metric-cell__label">Active key rotations</span>
          <strong className="metric-cell__val tabular">{rotations.loading && !rotations.data ? '…' : activeCount}</strong>
        </div>
        <div className={`metric-cell metric-cell--static${compromiseCount > 0 ? ' metric-cell--danger' : ''}`}>
          <span className="metric-cell__label">Compromise incidents</span>
          <strong className="metric-cell__val tabular">{eventState.loading ? '…' : compromiseCount}</strong>
        </div>
      </section>

      <div ref={tabListRef} className="tabs m-has-ind" role="tablist" aria-label="Security log sections">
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
        {[
          { key: 'rotations', icon: 'refresh', label: 'Key sessions & DEK rotations', short: 'DEK rotations' },
          { key: 'events', icon: 'key', label: 'Key compromise & rotation events', short: 'Key events' },
        ].map((t) => (
          <button
            key={t.key}
            ref={setItemRef(t.key)}
            id={`sec-tab-${t.key}`}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            aria-controls={`sec-panel-${t.key}`}
            className={tab === t.key ? 'on' : ''}
            onClick={() => setTab(t.key)}
          >
            <Icon name={t.icon} size={15} />
            <span className="tab-lbl-full">{t.label}</span>
            <span className="tab-lbl-short">{t.short}</span>
          </button>
        ))}
      </div>

      <div id="sec-panel-rotations" role="tabpanel" aria-labelledby="sec-tab-rotations" hidden={tab !== 'rotations'}>
        {tab === 'rotations' && (
          <>
            <section className="worklist-panel" aria-label="Key sessions and DEK rotations">
              <div className="worklist-bar">
                <SearchInput
                  value={rotationQuery}
                  onChange={setRotationQuery}
                  placeholder="Search folder ref, key session, or trigger…"
                  ariaLabel="Search key session rotations"
                />
                {rotationQuery && (
                  <Button size="sm" onClick={() => setRotationQuery('')}>Clear</Button>
                )}
              </div>
              <Async state={rotations}>
                {() => (
                  <>
                    <Table
                      caption="Key session and DEK rotations"
                      compact
                      rows={filteredRotations}
                      empty={rotationQuery ? 'No matching key rotations.' : 'No key rotations recorded yet.'}
                      columns={[
                        {
                          key: 'folder',
                          label: 'Folder ref',
                          width: '23%',
                          wrap: true,
                          render: (j) => (
                            <>
                              <strong className="mono">{j.folderCode || j.folder || '—'}</strong>
                              <span className="tbl-subline mono">Policy v{j.policyVersion ?? '—'}</span>
                            </>
                          ),
                        },
                        {
                          key: 'keySessionId',
                          label: 'Key session',
                          width: '18%',
                          wrap: true,
                          secondary: true,
                          render: (j) => <span className="mono">{j.keySessionId || '—'}</span>,
                        },
                        { key: 'reasonLabel', label: 'Trigger', width: '15%', wrap: true },
                        {
                          key: 'p',
                          label: 'DEK versions',
                          width: '14%',
                          secondary: true,
                          render: (j) => <Progress done={j.status === 'COMPLETED' ? j.total : j.done} total={j.total} label="DEK rotation progress" />,
                        },
                        { key: 'status', label: 'Status', width: '12%', render: (j) => <StatusBadge status={j.status} /> },
                        {
                          key: 'at',
                          label: 'Updated',
                          width: '18%',
                          render: (j) => <span className="tabular">{fmtDateTime(j.completedAt || j.createdAt)}</span>,
                        },
                      ]}
                    />
                    {filteredRotations.length > 0 && (
                      <div className="worklist-foot tabular">
                        <span>{filteredRotations.length} rotation{filteredRotations.length === 1 ? '' : 's'}</span>
                      </div>
                    )}
                  </>
                )}
              </Async>
            </section>
            <Pagination
              page={jobPage}
              nextPage={rotations.data?.nextPage}
              busy={rotations.loading}
              onPageChange={setJobPage}
              label="Key rotation pages"
            />
          </>
        )}
      </div>

      <div id="sec-panel-events" role="tabpanel" aria-labelledby="sec-tab-events" hidden={tab !== 'events'}>
        {tab === 'events' && (
          <>
            <section className="worklist-panel" aria-label="Key compromise and rotation events">
              <div className="worklist-bar">
                <SearchInput
                  value={eventQuery}
                  onChange={setEventQuery}
                  placeholder="Search key/session ID, actor, or details…"
                  ariaLabel="Search key security events"
                />
                <div className="filter-pills" role="group" aria-label="Filter key security events">
                  {KEY_EVENT_FILTERS.map((f) => (
                    <button
                      key={f.key}
                      type="button"
                      className={`filter-pill${eventFilter === f.key ? ' is-active' : ''}`}
                      aria-pressed={eventFilter === f.key}
                      onClick={() => setEventFilter(f.key)}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
                {(eventFilter !== 'ALL' || eventQuery) && (
                  <Button size="sm" onClick={() => { setEventFilter('ALL'); setEventQuery(''); }}>Clear</Button>
                )}
              </div>

              {eventState.loading ? (
                <div className="worklist-state"><Loading label="Loading key security log…" /></div>
              ) : eventState.error ? (
                <div className="worklist-state"><ErrorState error={eventState.error} onRetry={() => setReloadTick((t) => t + 1)} /></div>
              ) : (
                <>
                  <Table
                    caption="Key security events"
                    compact
                    rows={filteredEvents}
                    empty={(eventFilter === 'ALL' && !eventQuery) ? 'No key security events recorded yet.' : 'No matching key events.'}
                    columns={[
                      { key: 'at', label: 'Time', width: '18%', render: (r) => <span className="tabular">{fmtDateTime(r.at)}</span> },
                      {
                        key: 'label',
                        label: 'Event',
                        width: '22%',
                        wrap: true,
                        render: (r) => (
                          <strong>{r.label}</strong>
                        ),
                      },
                      { key: 'actor', label: 'Actor', width: '14%', wrap: true, render: (r) => r.actor || 'System' },
                      {
                        key: 'keyId',
                        label: 'Key / Session',
                        width: '18%',
                        wrap: true,
                        secondary: true,
                        render: (r) => <span className="mono">{r.keyId || r.item || '—'}</span>,
                      },
                      { key: 'detail', label: 'Details', width: '17%', wrap: true, secondary: true, render: (r) => r.detail || '—' },
                      { key: 'result', label: 'Result', width: '11%', render: (r) => <StatusBadge status={r.result || 'NOT_RECORDED'} /> },
                    ]}
                  />
                  {filteredEvents.length > 0 && (
                    <div className="worklist-foot tabular">
                      <span>{filteredEvents.length} key event{filteredEvents.length === 1 ? '' : 's'}</span>
                    </div>
                  )}
                </>
              )}
            </section>

            <LoadOlderEvents
              hasMore={!!eventState.nextCursor}
              loading={eventState.loadingMore}
              error={eventState.moreError}
              onLoad={loadOlderEvents}
            />
          </>
        )}
      </div>
    </>
  );
}
