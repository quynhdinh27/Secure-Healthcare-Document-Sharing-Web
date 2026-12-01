import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { nEvent, nRotation } from '../api/normalize';
import RotationAction from '../components/RotationAction';
import { Async, Button, Modal, Notice, PageHeader, Pagination, Progress, StatusBadge, Table } from '../components/ui';
import { Icon } from '../components/Icons';
import { ellipsisId, fmtDateTime } from '../utils/format';
import { useAsync } from '../utils/hooks';

const keyTypeLabel = (t) => (String(t).toUpperCase().startsWith('ENC') ? 'Encryption key' : t ? 'Signing key' : '—');

export default function KeyRotationLog() {
  const [open, setOpen] = useState(null);
  const [params, setParams] = useSearchParams();
  const selected = params.get('update');
  const closeUpdate = () => {
    if (open) setOpen(null);
    if (selected) setParams((current) => {
      const next = new URLSearchParams(current);
      next.delete('update');
      return next;
    }, { replace: true });
  };
  const [jobPage, setJobPage] = useState(1);
  const [eventPage, setEventPage] = useState(1);
  const [eventCursors, setEventCursors] = useState([undefined]);
  const before = eventCursors[eventPage - 1];
  const jobs = useAsync(
    () => api.listRotationsPage(jobPage).then((p) => ({ rows: p.items.map(nRotation), nextPage: p.nextPage })),
    [jobPage],
  );
  const events = useAsync(
    () => api.listAuditEventsPage({ category: 'KEY', before })
      .then((page) => ({ rows: page.items.map(nEvent), nextCursor: page.nextCursor })),
    [before],
  );
  const changeEventPage = (page) => {
    if (page > eventPage) {
      setEventCursors((cursors) => [...cursors.slice(0, eventPage), events.data.nextCursor]);
    }
    setEventPage(page);
  };
  const reload = () => { jobs.reload(); events.reload(); };

  return (
    <>
      <PageHeader
        title="Key rotation log"
        sub="Tracks folder key session rotations, client re-encryption progress, Owner commits, and cryptographic key events."
      >
        <Button to="/security">
          <Icon name="arrow-left" size={15} />
          <span>Back to Security & keys</span>
        </Button>
      </PageHeader>

      <h2 className="section-title section-title--first">Document key updates</h2>
      <Async state={jobs}>
        {(pageData) => (
          <Table
              caption="Document key rotation jobs"
              compact
              rows={pageData.rows}
              onRowClick={(j) => setOpen(j.id)}
              empty="No document key updates yet. Rotations start automatically after a membership change or key compromise."
              columns={[
                { key: 'createdAt', label: 'Started', width: '15%', wrap: true, secondary: true, render: (j) => <span className="tabular">{fmtDateTime(j.createdAt)}</span> },
                { key: 'folder', label: 'Folder', width: '24%', wrap: true },
                { key: 'reasonLabel', label: 'Trigger', width: '16%', wrap: true, secondary: true },
                { key: 'p', label: 'Progress', width: '12%', wrap: true, render: (j) => <Progress done={j.status === 'COMPLETED' ? j.total : j.done} total={j.total} /> },
                { key: 's', label: 'Status', width: '18%', wrap: true, render: (j) => <StatusBadge status={j.status} /> },
                { key: 'action', label: 'Action', width: '15%', wrap: true, render: (j) => <Button size="sm" onClick={() => setOpen(j.id)}>View update</Button> },
              ]}
          />
        )}
      </Async>
      <Pagination page={jobPage} nextPage={jobs.data?.nextPage} busy={jobs.loading}
        onPageChange={setJobPage} label="Key update pages" />

      <h2 className="section-title">Key lifecycle events</h2>
      {events.error ? (
        <Notice tone="danger" action={<Button size="sm" onClick={events.reload}>Retry</Button>}>
          Couldn’t load key events. {events.error.status === 403 ? 'Your account does not have access to this page of events.' : 'Check your connection and try again.'}
        </Notice>
      ) : <Async state={events}>
        {({ rows }) => (
          <Table
            rows={rows}
            empty="No key events recorded yet."
            columns={[
              { key: 'at', label: 'Date & time', width: '22%', render: (r) => <span className="tabular">{fmtDateTime(r.at)}</span> },
              { key: 'keyType', label: 'Key type', width: '16%', render: (r) => keyTypeLabel(r.keyType) },
              { key: 'keyId', label: 'Key ID', width: '24%', render: (r) => <span className="mono">{ellipsisId(r.keyId)}</span> },
              { key: 'label', label: 'Event', width: '24%' },
              { key: 'result', label: 'Result', width: '14%', render: (r) => <StatusBadge status={r.result} /> },
            ]}
          />
        )}
      </Async>}
      <Pagination page={eventPage} nextPage={events.data?.nextCursor ? eventPage + 1 : null} busy={events.loading}
        onPageChange={changeEventPage} label="Key event pages" />
      <p className="tbl-foot">Private key material and plaintext DEKs are never stored or displayed here.</p>
      {(open || selected) && <JobDetail key={open || selected} id={open || selected} onClose={closeUpdate} onChanged={reload} />}
    </>
  );
}

function JobDetail({ id, onClose, onChanged }) {
  const st = useAsync(() => api.getRotation(id).then(nRotation), [id]);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState('');
  const refresh = (action) => {
    setOutcome(action || '');
    st.reload();
    onChanged();
  };

  return (
    <Modal title="Document key update" wide busy={busy} onClose={onClose}>
      {outcome === 'retry' && <Notice tone="ok">Key update queued for re-encryption.</Notice>}
      {outcome === 'stale' && (
        <Notice tone="warn">
          Device keys changed before activation. Prepare this folder’s versions again before activating.
        </Notice>
      )}
      {outcome === 'awaiting-owner' && <Notice>Versions are already prepared for Owner review.</Notice>}
      <Async state={st}>
        {(j) => (
          <>
            <dl className="kv-compact kv-narrow gap-b-md">
              {[
                ['Folder', j.folder],
                ['Trigger', j.reasonLabel],
                ['Started', fmtDateTime(j.createdAt)],
                ['Finished', j.completedAt ? fmtDateTime(j.completedAt) : '—'],
                ['Prepared by', j.executor ?? '—'],
                ['Activated by', j.committedBy ?? '—'],
                ['Recipients', j.recipients.length ? j.recipients.join(', ') : '—'],
                ['Generation', j.generation && j.generation !== '0' ? `#${j.generation}` : '—'],
              ].map(([k, v]) => (
                <div className="kv" key={k}><dt>{k}</dt><dd>{v}</dd></div>
              ))}
              <div className="kv">
                <dt>Versions prepared</dt>
                <dd><Progress done={j.status === 'COMPLETED' ? j.total : j.done} total={j.total} /></dd>
              </div>
              <div className="kv">
                <dt>Status</dt>
                <dd><StatusBadge status={j.status} /></dd>
              </div>
            </dl>
            <Table
              compact
              rows={j.items}
              empty={j.total === 0 ? 'No document versions needed re-encryption.'
                : j.status === 'COMPLETED' ? 'This key update completed. Version details are unavailable.'
                  : 'Version details are unavailable for this update.'}
              columns={[
                { key: 'title', label: 'Document version', wrap: true, width: '45%', render: (i) => `${i.title ?? 'Document'} · v${i.versionNumber ?? '?'}` },
                { key: 'status', label: 'Preparation', width: '30%', render: (i) => <StatusBadge status={i.status} /> },
                { key: 'error', label: 'Note', wrap: true, width: '25%', render: (i) => (i.sample ? 'Sample data' : i.error ?? '—') },
              ]}
            />
            {j.items.length === 100 && <p className="tbl-foot">The version list is limited to 100 entries. The count above covers all versions.</p>}
            <div className="form-actions">
              <RotationAction job={j} onDone={refresh} onBusyChange={setBusy} size="" />
              <Button disabled={busy} onClick={onClose}>Close</Button>
            </div>
          </>
        )}
      </Async>
    </Modal>
  );
}
