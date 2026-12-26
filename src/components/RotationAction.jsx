import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch } from '../api/client';
import { nRotation } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { StagedVerificationError } from '../crypto/rotation/staged-verification-error';
import { ellipsisId } from '../utils/format';
import { commitRotationAsOwner, rejectStagedRotation, retryFailedRotation, runRotation } from '../services/rotation';
import { useDeviceAccess } from './DeviceAccessProvider';
import { Button, Field, Modal } from './ui';
import { Icon } from './Icons';
import { useReauth, useRouteGuard, useToast } from './Providers';

/** Single-click plain-language folder access sync (runs staging and Owner commit transparently). */
export default function RotationAction({ job, caps, onDone, onBusyChange, size = 'sm' }) {
  const { user } = useAuth();
  const loc = useLocation();
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const { ensureDeviceAccess } = useDeviceAccess();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [failure, setFailure] = useState(null);
  const [rejecting, setRejecting] = useState(false);
  const scopeKey = `${user?.id ?? ''}:${job?.id ?? ''}:${job?.generation ?? ''}:${loc.key}:${loc.pathname}:${loc.search}`;
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const opSeqRef = useRef(0);
  const abortRef = useRef(null);

  useLayoutEffect(() => {
    opSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy('');
    setError('');
    setFailure(null);
    setRejecting(false);
    onBusyChange?.(false);
  }, [scopeKey, onBusyChange]);

  useLayoutEffect(() => () => {
    opSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  if (job.status === 'WAITING_FOR_KEY') {
    return (
      <span className="muted rotation-wait-note">
        Waiting for {job.waitingFor.join(', ') || 'a team member'} to activate access
      </span>
    );
  }

  const retry = job.status === 'FAILED' && caps.canCommitRotation && job.canRetry;
  const commit = caps.canCommitRotation && job.canCommit;
  const claim = caps.canPrepareRotation && job.canClaim;
  const kind = job.status === 'FAILED' ? null : commit ? 'commit' : claim ? 'run' : null;
  if (!kind && !retry) {
    if (job.status === 'FAILED') return <span className="muted">Waiting for the folder owner to retry.</span>;
    if (job.awaitingOwner) return <span className="muted">Waiting for the folder owner to finish.</span>;
    return null;
  }

  const canReject = caps.canCommitRotation && failure?.rotationId === job.id;

  async function go(reason) {
    const reject = reason !== undefined;
    if (busy || (reject && !canReject)) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const reqScope = scopeKey;
    const seq = ++opSeqRef.current;
    const sessionEpoch = getAuthEpoch();
    const routeIsActive = captureRoute();
    const isCurrent = () => !ctrl.signal.aborted
      && activeScopeRef.current === reqScope
      && opSeqRef.current === seq
      && routeIsActive();
    const request = { signal: ctrl.signal, authEpoch: sessionEpoch, isActive: isCurrent };
    const operation = { rotationId: job.id, userId: user.id, signal: ctrl.signal, authEpoch: sessionEpoch };

    setError('');
    if (!reject) setFailure(null);
    onBusyChange?.(true);
    setBusy(reject ? 'Confirming rejection…' : 'Syncing folder access…');
    try {
      if (!(await ensureDeviceAccess()) || !isCurrent()) return;
      let shouldPrepare = kind === 'run';
      if (retry || reject) {
        if (!(await reauth(isCurrent)) || !isCurrent()) return;
        if (reject) {
          await rejectStagedRotation(failure, reason, request);
          if (!isCurrent()) return;
          setRejecting(false);
          setFailure(null);
          toast('Prepared copies discarded. Sync access to prepare new copies.');
          onDone?.('retry');
          return;
        }
        await retryFailedRotation(job.id, request);
        if (!isCurrent()) return;
        const refreshed = nRotation(await api.getRotation(job.id, request));
        if (!isCurrent()) return;
        shouldPrepare = caps.canPrepareRotation && refreshed.canClaim;
        if (!shouldPrepare) {
          toast('Access update queued.');
          onDone?.('retry');
          return;
        }
      }

      if (shouldPrepare) {
        try {
          await runRotation(operation);
        } catch (e) {
          if (e.code !== 'ROTATION_AWAITING_OWNER') throw e;
          if (!isCurrent()) return;
          if (!caps.canCommitRotation) {
            toast('Waiting for the folder owner to finish.');
            onDone?.('awaiting-owner');
            return;
          }
        }
        if (!isCurrent()) return;
        if (!caps.canCommitRotation) {
          toast('Access update prepared for owner confirmation.');
          onDone?.('run');
          return;
        }
      }

      setBusy('Finalizing access…');
      await commitRotationAsOwner(operation);
      if (!isCurrent()) return;
      toast('Folder access updated.');
      onDone?.('commit');
    } catch (e) {
      if (e?.name === 'AbortError' || !isCurrent()) return;
      if (e instanceof StagedVerificationError && caps.canCommitRotation && e.rotationId === job.id) {
        setFailure(e);
        setError('The prepared copy failed verification. The original is unchanged.');
        return;
      }
      if (reject && ['LEASE_EXPIRED', 'ROTATION_ITEM_NOT_FOUND', 'ROTATION_NOT_RETRYABLE', 'ROTATION_NOT_CURRENT'].includes(e.code)) {
        setRejecting(false);
        setFailure(null);
        toast('The update changed. Review the current copies before trying again.', 'error');
        onDone?.('refresh');
        return;
      }
      if (e.code === 'ROTATION_RESULT_STALE') {
        setRejecting(false);
        setFailure(null);
        toast('Member access changed. Please sync again.', 'error');
        onDone?.('stale');
        return;
      }
      const messages = {
        ROTATION_SOURCE_UNAVAILABLE: 'This browser cannot complete the update. Contact hospital IT if access remains unavailable.',
        ROTATION_NOT_CURRENT: 'A newer access change is active. Refresh to view the latest status.',
        ROTATION_NOT_RETRYABLE: 'This update is no longer marked as failed. Refresh to check status.',
        REAUTHENTICATION_REQUIRED: 'Your confirmation expired. Confirm your password again.',
        INVALID_ROTATION_REJECTION: 'Check the reason and refresh the update before trying again.',
      };
      setError(messages[e.code] || e.message || 'Could not update folder access.');
    } finally {
      if (activeScopeRef.current === reqScope && opSeqRef.current === seq && getAuthEpoch() === sessionEpoch) {
        setBusy('');
        onBusyChange?.(false);
      }
    }
  }

  const label = retry ? 'Retry sync' : 'Sync access';
  return (
    <>
      <span className="rotation-action">
        <Button size={size} variant="primary" disabled={!!busy} onClick={() => go()}>
          <Icon name="refresh" size={14} />
          <span>{busy || label}</span>
        </Button>
        {error && !rejecting && <span className="field-err" role="alert">{error}</span>}
        {canReject && (
          <Button size={size} variant="danger" disabled={!!busy} onClick={() => { setError(''); setRejecting(true); }}>
            Reject update
          </Button>
        )}
        <span className="sr-only" role="status" aria-live="polite">{busy}</span>
      </span>
      {canReject && rejecting && (
        <RejectUpdate failure={failure} busy={!!busy} error={error} onSubmit={go} onClose={() => setRejecting(false)} />
      )}
    </>
  );
}

export function RejectUpdate({ failure, busy, error, onSubmit, onClose }) {
  const [reason, setReason] = useState('');
  const id = useId();
  return (
    <Modal
      title="Reject this access update?"
      lead="This discards all prepared copies in this update. Original documents and their versions stay intact. You’ll need to sync access again."
      busy={busy}
      onClose={onClose}
    >
      <p className="muted-note gap-b-md">Version {ellipsisId(failure.itemId)} failed verification in generation #{failure.generation}.</p>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!busy && reason.trim()) onSubmit(reason.trim());
      }}>
        <Field label="Reason for rejection" htmlFor={id} help="Up to 500 characters. Omit patient details.">
          <textarea
            id={id}
            data-initial-focus
            className="textarea"
            rows={3}
            value={reason}
            maxLength={500}
            required
            readOnly={busy}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
        {error && <p className="field-err" role="alert">{error}</p>}
        <div className="form-actions">
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="danger solid" type="submit" disabled={busy || !reason.trim()}>
            {busy ? 'Confirming…' : 'Reject and requeue'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
