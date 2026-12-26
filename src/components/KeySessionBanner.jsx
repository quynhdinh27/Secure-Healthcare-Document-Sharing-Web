import { nRotation } from '../api/normalize';
import { findFolderRotation } from '../services/rotation';
import { useAsync } from '../utils/hooks';
import RotationAction from './RotationAction';
import { Button, Notice } from './ui';

/* Quiet plain-language access-sync banner — invisible whenever folder is READY */
export function KeySessionBanner({ folderId, policyVersion, caps, cryptoState, refreshing, onChanged, onRefreshFolder }) {
  const canViewJob = caps.canPrepareRotation || caps.canCommitRotation;
  const state = String(cryptoState || 'READY').toUpperCase();
  const s = useAsync(async () => {
    if (!canViewJob || state === 'READY') return null;
    const job = await findFolderRotation(folderId, policyVersion);
    return job && nRotation(job);
  }, [folderId, policyVersion, canViewJob, state]);

  if (state === 'READY') return null;
  const job = s.data;
  const message = {
    WAITING_FOR_OWNER: caps.canCommitRotation ? 'Confirm pending access update to resume document access.' : 'Waiting for the folder owner to finish updating access.',
    WAITING_FOR_KEY: `Waiting for ${job?.waitingFor?.join(', ') || 'a member'} to activate access.`,
    WAITING_FOR_CLIENT: canViewJob ? 'Sync access to apply the latest permission change.' : 'Access update in progress.',
    IN_PROGRESS: 'Access update in progress.',
    PENDING: canViewJob ? 'Sync access to apply the latest permission change.' : 'Access update in progress.',
    FAILED: caps.canCommitRotation ? 'Access update could not complete. Retry to resume.' : 'Access update interrupted. Contact the folder owner.',
  }[job?.status ?? state] || 'Access update in progress.';

  const handleDone = () => {
    s.reload();
    onChanged?.();
  };

  return (
    <Notice
      tone="warn"
      action={canViewJob && job && job.status !== 'WAITING_FOR_KEY' ? (
        <RotationAction job={job} caps={caps} onDone={handleDone} size="sm" />
      ) : (
        <Button
          size="sm"
          aria-disabled={refreshing || (canViewJob && s.loading)}
          onClick={() => {
            if (refreshing || (canViewJob && s.loading)) return;
            onRefreshFolder();
            if (canViewJob) s.reload();
          }}
        >
          Refresh
        </Button>
      )}
    >
      <span>{canViewJob && s.loading ? 'Checking folder status…' : message}</span>
    </Notice>
  );
}
