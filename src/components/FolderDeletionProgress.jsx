import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch } from '../api/client';
import { fmtDateTime } from '../utils/format';
import { Button, StatusBadge } from './ui';

const storageKey = (userId) => `medshare.folderDeletion.${userId}`;
const steps = ['Access revoked', 'Cleaning up files', 'Completed'];

function writeDeletions(userId, operations) {
  try {
    if (operations.length) sessionStorage.setItem(storageKey(userId), JSON.stringify(operations));
    else sessionStorage.removeItem(storageKey(userId));
    return true;
  } catch {
    return false;
  }
}

function readDeletions(userId) {
  try {
    const value = JSON.parse(sessionStorage.getItem(storageKey(userId)));
    return (Array.isArray(value) ? value : [value]).filter((entry) => typeof entry?.operationId === 'string');
  } catch {
    return [];
  }
}

export function rememberDeletion(userId, deletion) {
  const earlier = readDeletions(userId).filter(({ operationId }) => operationId !== deletion.operationId);
  return writeDeletions(userId, [deletion, ...earlier]);
}

export function FolderDeletionProgress({ userId }) {
  const location = useLocation();
  const navigate = useNavigate();
  const carried = location.state?.deletionOwner === userId ? location.state.deletion : null;
  const [deletions, setDeletions] = useState(() => {
    const stored = readDeletions(userId);
    return carried && !stored.some(({ operationId }) => operationId === carried.operationId) ? [carried, ...stored] : stored;
  });

  function dismiss(operationId) {
    writeDeletions(userId, readDeletions(userId).filter((entry) => entry.operationId !== operationId));
    setDeletions((entries) => entries.filter((entry) => entry.operationId !== operationId));
    if (carried?.operationId === operationId) {
      const { deletion, deletionOwner, ...rest } = location.state;
      navigate(location.pathname + location.search + location.hash, { replace: true, state: rest });
    }
    document.getElementById('main-content')?.focus({ preventScroll: true });
  }

  return deletions.map((deletion) => (
    <DeletionOperation key={deletion.operationId} deletion={deletion} onDismiss={dismiss} />
  ));
}

function DeletionOperation({ deletion, onDismiss }) {
  const [progress, setProgress] = useState({});
  const [expanded, setExpanded] = useState(true);
  const { operationId } = deletion;
  const titleId = `deletion-progress-${operationId}`;

  useEffect(() => {
    if (!operationId) return undefined;
    const controller = new AbortController();
    const authEpoch = getAuthEpoch();
    const active = () => !controller.signal.aborted && authEpoch === getAuthEpoch();
    let timer;
    let polls = 0;

    async function poll() {
      if (!active()) return;
      let delay = polls++ < 5 ? 1800 : 7000;
      try {
        const operation = await api.getOperation(operationId, { signal: controller.signal, authEpoch });
        if (!active()) return;
        setProgress({ operation });
        if (operation.status === 'COMPLETED') return;
        const untilRetry = Date.parse(operation.nextRetryAt) - Date.now();
        if (untilRetry > 0) delay = Math.min(30000, Math.max(delay, untilRetry));
      } catch (error) {
        if (!active()) return;
        if (error.status === 404 || error.status === 403) {
          setProgress({ unavailable: true });
          return;
        }
        setProgress((current) => ({ ...current, reconnecting: true }));
        delay = 12000;
      }
      timer = setTimeout(poll, delay);
    }

    poll();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [operationId]);

  const { operation, unavailable, reconnecting } = progress;
  const completed = operation?.status === 'COMPLETED';
  const statusText = unavailable ? 'Deletion status is no longer available.'
    : reconnecting ? 'Checking status…'
      : completed ? 'Folder and files have been deleted.'
        : operation?.status === 'FAILED' ? 'Cleanup was interrupted and will retry.'
          : 'Removing folder and files…';
  return (
    <section className="card deletion-progress" aria-labelledby={titleId}>
      <div className="card-head-row">
        <div>
          <h2 id={titleId}>Folder deletion progress</h2>
          <p className="muted-note">{deletion.folderName}</p>
        </div>
        {completed || unavailable ? (
          <Button size="sm" onClick={() => onDismiss(operationId)}>Dismiss progress</Button>
        ) : (
          <Button size="sm" aria-expanded={expanded} aria-controls={`${titleId}-steps`} onClick={() => setExpanded((value) => !value)}>
            {expanded ? 'Hide steps' : 'Show steps'}
          </Button>
        )}
      </div>
      <ol className="deletion-steps" id={`${titleId}-steps`} hidden={!expanded}>
        {steps.map((step, index) => (
          <li key={step} aria-current={!unavailable && (completed ? index === 2 : index === 1) ? 'step' : undefined}>
            {step}{(index === 0 || completed) && <span className="sr-only"> (done)</span>}
          </li>
        ))}
      </ol>
      <p className="muted-note" role="status">
        {statusText}
        {!completed && operation?.nextRetryAt && <> Next retry <span className="tabular">{fmtDateTime(operation.nextRetryAt)}</span>.</>}
      </p>
      {operation?.status && <StatusBadge status={operation.status} />}
    </section>
  );
}
