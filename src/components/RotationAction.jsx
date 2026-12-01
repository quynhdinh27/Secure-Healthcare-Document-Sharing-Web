import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { getAuthEpoch } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { commitRotationAsOwner, retryFailedRotation, runRotation } from '../services/rotation';
import { Button } from './ui';
import { Icon } from './Icons';
import { useReauth, useRouteGuard, useToast } from './Providers';

/** Nút hành động đúng theo trạng thái job + quyền: tiếp tục re-encrypt / duyệt & kích hoạt / thử lại. */
export default function RotationAction({ job, onDone, onBusyChange, size = 'sm' }) {
  const { user } = useAuth();
  const loc = useLocation();
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const scopeKey = `${user?.id ?? ''}:${job?.id ?? ''}:${loc.key}:${loc.pathname}:${loc.search}`;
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
        Waiting for {job.waitingFor.join(', ') || 'a member'} to set up new keys
      </span>
    );
  }

  const retry = job.status === 'FAILED' && job.canRetry;
  const kind = job.status === 'FAILED' ? null : job.canCommit ? 'commit' : job.canClaim ? 'run' : null;
  if (!kind && !retry) {
    if (job.status === 'FAILED') return <span className="muted">The folder owner can retry the current update.</span>;
    if (job.awaitingOwner) return <span className="muted">Waiting for the folder owner.</span>;
    return null;
  }

  async function go() {
    if (busy) return;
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
    const setBusySafe = (msg) => { if (isCurrent()) setBusy(msg); };

    setError('');
    onBusyChange?.(true);
    setBusy(retry ? 'Authorizing retry…' : kind === 'commit' ? 'Preparing verification…' : 'Claiming rotation…');
    try {
      if (retry) {
        if (!(await reauth(isCurrent)) || !isCurrent()) return;
        setBusySafe('Retrying update…');
        await retryFailedRotation(job.id, { signal: ctrl.signal, authEpoch: sessionEpoch, isActive: isCurrent });
      } else if (kind === 'run') {
        await runRotation({
          rotationId: job.id,
          userId: user.id,
          onProgress: setBusySafe,
          signal: ctrl.signal,
          authEpoch: sessionEpoch,
        });
      } else {
        await commitRotationAsOwner({
          rotationId: job.id,
          userId: user.id,
          onProgress: setBusySafe,
          signal: ctrl.signal,
          authEpoch: sessionEpoch,
        });
      }
      if (!isCurrent()) return;
      toast(retry ? 'Key update queued for re-encryption.' : kind === 'commit'
        ? 'Key update verified and activated.'
        : 'Versions prepared for Owner review.');
      onDone?.(retry ? 'retry' : kind);
    } catch (e) {
      if (e?.name === 'AbortError' || !isCurrent()) return;
      if (e.code === 'ROTATION_AWAITING_OWNER') {
        toast('Versions are already prepared for Owner review.');
        onDone?.('awaiting-owner');
        return;
      }
      if (e.code === 'ROTATION_RESULT_STALE') {
        toast('Device keys changed. The folder needs a new preparation run.', 'error');
        onDone?.('stale');
        return;
      }
      const messages = {
        ROTATION_SOURCE_UNAVAILABLE: 'The current device keys cannot open every source version. Contact hospital support to recover access.',
        ROTATION_NOT_CURRENT: 'This key update is no longer current. Check the folder for the latest update.',
        ROTATION_NOT_RETRYABLE: 'This key update is no longer marked as failed. Refresh its status and try again if needed.',
      };
      setError(messages[e.code] || e.message || 'The key update could not be completed.');
    } finally {
      if (activeScopeRef.current === reqScope && opSeqRef.current === seq && getAuthEpoch() === sessionEpoch) {
        setBusy('');
        onBusyChange?.(false);
      }
    }
  }

  const label = retry ? 'Retry update' : kind === 'run' ? 'Continue re-encryption' : 'Verify and activate';
  return (
    <span className="rotation-action">
      <Button size={size} variant="primary" disabled={!!busy} onClick={go}>
        <Icon name={kind === 'commit' ? 'shield' : 'refresh'} size={14} />
        <span>{busy || label}</span>
      </Button>
      {error && <span className="field-err" role="alert">{error}</span>}
      <span className="sr-only" role="status" aria-live="polite">
        {busy}
      </span>
    </span>
  );
}
