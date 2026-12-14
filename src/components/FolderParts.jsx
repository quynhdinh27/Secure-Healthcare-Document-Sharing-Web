import { useEffect, useRef, useState } from 'react';
import { api } from '../api/endpoints';
import { USE_MOCK } from '../api/client';
import { nEvent, nMember, nRotation, asList } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { signFolderPolicy } from '../crypto';
import { signBackendPolicyContext } from '../services/backend-crypto';
import { commitRotationAsOwner, findFolderRotation, runRotation } from '../services/rotation';
import { loadSigner } from '../services/vault';
import { getFolderCapabilities } from '../utils/permissions';
import { fmtDateTime } from '../utils/format';
import { useAsync } from '../utils/hooks';
import { useDeviceAccess } from './DeviceAccessProvider';
import RotationAction from './RotationAction';
import { Button, ErrorState, Field, LoadOlderEvents, Loading, Modal, Notice, RestrictedButton, RoleBadge, StatusBadge, Table } from './ui';
import { Icon } from './Icons';
import { useToast } from './Providers';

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

/* Folder Activity tab (Owner only) */
export function ActivityPanel({ folderId }) {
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
        const cleanRows = p.items
          .map(nEvent)
          .filter((e) => !/^(KEY_|ROTATION_|DEVICE_)/.test(e.type ?? ''));
        setState({
          scope: folderId,
          rows: cleanRows,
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
      const cleanRows = p.items
        .map(nEvent)
        .filter((e) => !/^(KEY_|ROTATION_|DEVICE_)/.test(e.type ?? ''));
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

/* Transparent rotation completion helper run immediately after Owner updates membership */
async function settleRotationTransparently(rotationId, userId, onStatus, caps) {
  if (!rotationId) return { settled: true };
  try {
    const job = nRotation(await api.getRotation(rotationId));
    if (job.status === 'COMPLETED' || job.status === 'WAITING_FOR_KEY') {
      return { settled: job.status === 'COMPLETED', waitingForKey: job.status === 'WAITING_FOR_KEY' };
    }
    if (caps.canPrepareRotation && job.canClaim) {
      onStatus?.('Updating folder access…');
      await runRotation({ rotationId, userId, onProgress: () => onStatus?.('Updating folder access…') });
    }
    const refreshed = nRotation(await api.getRotation(rotationId));
    if (refreshed.status === 'COMPLETED') return { settled: true };
    if (caps.canCommitRotation && refreshed.canCommit) {
      onStatus?.('Finalizing folder access…');
      await commitRotationAsOwner({ rotationId, userId, onProgress: () => onStatus?.('Finalizing folder access…') });
      return { settled: true };
    }
    return { settled: false };
  } catch {
    // Non-fatal: the folder banner lets the Owner finish syncing cleanly if interrupted.
    return { settled: false };
  }
}

/* Members management tab — role-personalized controls + transparent rotation settlement */
export function MembersPanel({ folder, members, reload }) {
  const { user } = useAuth();
  const toast = useToast();
  const { ensureDeviceAccess } = useDeviceAccess();
  const caps = getFolderCapabilities(folder, { isAdmin: user.isAdmin });
  const [modal, setModal] = useState(null);

  async function signedChange(action, target, call, successMessage, onStatus) {
    if (action === 'ADD_MEMBER' ? !caps.canAddMember : !caps.canManageMembers) {
      throw new Error(action === 'ADD_MEMBER' ? caps.addMemberReason : caps.manageMembersReason);
    }
    if (!(await ensureDeviceAccess())) {
      throw new Error('This action is unavailable on this workstation. Sign in again or contact Hospital IT.');
    }
    const signer = await loadSigner(user.id);
    let response;
    if (USE_MOCK) {
      const mockTarget = action === 'ADD_MEMBER' ? { targetUserId: target.userId, role: target.role } : target;
      const ctx = await api.createPolicyContext(folder.id, { action, ...mockTarget });
      const signedPolicy = await signFolderPolicy({ context: ctx, signer });
      response = await call({ contextId: ctx.contextId, signedPolicy });
    } else {
      const ctx = await api.createPolicyContext(folder.id, { action, ...target });
      const ownerSignature = await signBackendPolicyContext({ context: ctx, signer, signingKeyId: signer.keyId });
      try {
        response = await call({ policyContextId: ctx.contextId, ownerSignature, signingKeyId: signer.keyId });
      } catch (error) {
        if (error.code === 'SIGNING_CERTIFICATE_REQUIRED' || error.code === 'SIGNING_CERTIFICATE_INVALID') {
          throw new Error('Ask your hospital operator to verify that your signing key has a valid certificate.');
        }
        if (error.code === 'SIGNING_CA_UNAVAILABLE') {
          throw new Error('The hospital signing certificate authority is unavailable.');
        }
        throw error;
      }
    }
    const rotationId = response?.rotationId;
    const outcome = await settleRotationTransparently(rotationId, user.id, onStatus, caps);
    toast(outcome.settled ? successMessage : `${successMessage} Sync pending.`);
    setModal(null);
    reload();
  }

  const cols = [
    {
      key: 'name', label: 'Member', width: '44%', wrap: true,
      render: (m) => (
        <>
          <strong>{m.name}</strong>
          <span className="tbl-subline">{m.email}</span>
          {m.status !== 'ACTIVE' && <span className="tbl-subline tbl-mobile-only"><StatusBadge status={m.status} /></span>}
        </>
      ),
    },
    { key: 'role', label: 'Role', width: '16%', wrap: true, render: (m) => <RoleBadge role={m.role} /> },
    { key: 'status', label: 'Status', width: '14%', wrap: true, secondary: true, render: (m) => <StatusBadge status={m.status} /> },
    {
      key: 'a',
      label: 'Actions',
      width: '26%',
      wrap: true,
      render: (m) => {
        if (m.role === 'OWNER') return <span className="muted-cell">Owner</span>;
        if (caps.canManageMembers) {
          return (
            <span className="row-actions">
              <button type="button" className="linkbtn" onClick={() => setModal({ type: 'role', member: m })}>Change role</button>
              <button type="button" className="linkbtn danger" onClick={() => setModal({ type: 'revoke', member: m })}>Revoke</button>
            </span>
          );
        }
        return (
          <span className="row-actions row-actions--restricted">
            <RestrictedButton allowed={false} reason={caps.manageMembersReason} size="sm">Change role</RestrictedButton>
            <RestrictedButton allowed={false} reason={caps.manageMembersReason} size="sm">Revoke</RestrictedButton>
          </span>
        );
      },
    },
  ];

  return (
    <>
      <section className="worklist-panel" aria-label="Folder members">
        <div className="worklist-bar worklist-bar--between">
          <span className="panel-count tabular">{members.length} member{members.length === 1 ? '' : 's'}</span>
          <RestrictedButton
            allowed={caps.canAddMember}
            reason={caps.addMemberReason}
            variant="primary"
            size="sm"
            onClick={async () => {
              if (await ensureDeviceAccess()) setModal({ type: 'add' });
            }}
          >
            <Icon name="plus" size={15} />
            <span>Add member</span>
          </RestrictedButton>
        </div>

        <Table compact caption="Folder members" rows={members} columns={cols} empty="No members yet." />
      </section>

      {modal?.type === 'add' && caps.canAddMember && (
        <AddMember
          members={members}
          onClose={() => setModal(null)}
          onSubmit={(u, role, onStatus) => signedChange(
            'ADD_MEMBER',
            { userId: String(u.userId), role },
            (p) => api.addFolderMember(folder.id, USE_MOCK ? { ...p, userId: u.userId, role } : p),
            'Member added.',
            onStatus,
          )}
        />
      )}
      {modal?.type === 'role' && caps.canManageMembers && (
        <ChangeRole
          member={modal.member}
          onClose={() => setModal(null)}
          onSubmit={(role, onStatus) => signedChange(
            'CHANGE_ROLE',
            { membershipId: String(modal.member.id), role },
            (p) => api.changeFolderMemberRole(folder.id, modal.member.id, USE_MOCK ? { ...p, role } : p),
            'Role updated.',
            onStatus,
          )}
        />
      )}
      {modal?.type === 'revoke' && caps.canManageMembers && (
        <Revoke
          member={modal.member}
          onClose={() => setModal(null)}
          onSubmit={(onStatus) => signedChange(
            'REVOKE_MEMBER',
            { membershipId: String(modal.member.id) },
            (p) => api.revokeFolderMember(folder.id, modal.member.id, p),
            'Access revoked.',
            onStatus,
          )}
        />
      )}
    </>
  );
}

function useSubmit(fn) {
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [err, setErr] = useState('');
  const run = async (...a) => {
    setBusy(true);
    setStatusText('');
    setErr('');
    try {
      await fn(...a, setStatusText);
    } catch (e) {
      setErr(e.message);
      setBusy(false);
      setStatusText('');
    }
  };
  return { busy, statusText, err, run };
}

function AddMember({ members, onClose, onSubmit }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState(null);
  const [searchErr, setSearchErr] = useState('');
  const [pick, setPick] = useState(null);
  const [role, setRole] = useState('VIEWER');
  const [searching, setSearching] = useState(false);
  const sub = useSubmit(async (onStatus) => {
    if (!pick?.hasKeys) return;
    try {
      await onSubmit(pick, role, onStatus);
    } catch (error) {
      if (error.code !== 'MEMBER_KEYS_UNAVAILABLE') throw error;
      setFound((list) => list.map((staff) => String(staff.userId ?? staff.id) === pick.userId
        ? { ...staff, hasKeys: false } : staff));
      setPick(null);
      throw new Error('This colleague must sign in to the hospital portal at least once before being added.');
    }
  });

  async function search(e) {
    e.preventDefault();
    if (searching || sub.busy || !q.trim()) return;
    setSearching(true);
    setSearchErr('');
    setPick(null);
    try {
      const results = await api.searchStaff(q.trim());
      setFound(results.filter((u) => !members.some((m) => String(m.userId) === String(u.userId ?? u.id))));
    } catch (err) {
      setSearchErr(err.message || 'Unable to search hospital staff.');
      setFound(null);
    } finally {
      setSearching(false);
    }
  }

  return (
    <Modal title="Add member" busy={sub.busy} onClose={onClose}>
      <form onSubmit={search} className="search-inline">
        <input
          className="input"
          aria-label="Name or hospital email"
          placeholder="Search by name or hospital email"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoFocus
        />
        <Button type="submit" disabled={!q.trim() || searching || sub.busy}>
          <Icon name="search" size={15} />
          <span>{searching ? 'Searching…' : 'Search'}</span>
        </Button>
      </form>
      {searchErr && <Notice tone="danger">{searchErr}</Notice>}
      {found && (found.length === 0 ? (
        <p className="muted-note gap-b-md">No matching hospital staff found.</p>
      ) : (
        <div role="radiogroup" aria-label="Search results" className="staff-pick-list">
          {found.map((u) => {
            const uid = String(u.userId ?? u.id);
            const selected = pick && String(pick.userId) === uid;
            return (
              <label
                key={uid}
                className={`staff-pick-row${selected ? ' is-selected' : ''}${u.hasKeys !== true ? ' is-disabled' : ''}`}
              >
                <input
                  type="radio"
                  name="staff"
                  checked={!!selected}
                  disabled={u.hasKeys !== true || searching || sub.busy}
                  onChange={() => setPick({ ...u, userId: uid })}
                />
                <span>
                  <b>{u.fullName ?? u.name}</b>{' '}
                  <span className="muted">{u.email}</span>
                  {u.departmentName && <span className="muted"> · {u.departmentName}</span>}
                  {u.hasKeys === false && <span className="warn-flag">Awaiting first portal sign-in</span>}
                  {u.hasKeys == null && <span className="warn-flag">Status unavailable</span>}
                </span>
              </label>
            );
          })}
        </div>
      ))}
      <Field label="Role" htmlFor="role">
        <select id="role" className="select" value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="VIEWER">Viewer</option>
          <option value="EDITOR">Editor</option>
        </select>
      </Field>
      {sub.err && <Notice tone="danger">{sub.err}</Notice>}
      {sub.busy && (
        <div className="step-bar" role="status" aria-live="polite">
          <span className="spinner" />
          <span>{sub.statusText || 'Adding member…'}</span>
        </div>
      )}
      <div className="form-actions">
        <Button disabled={sub.busy} onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!pick || searching || sub.busy} onClick={() => sub.run()}>
          <span>{sub.busy ? 'Saving…' : 'Add member'}</span>
        </Button>
      </div>
    </Modal>
  );
}

function ChangeRole({ member, onClose, onSubmit }) {
  const [role, setRole] = useState(member.role === 'EDITOR' ? 'VIEWER' : 'EDITOR');
  const sub = useSubmit((onStatus) => onSubmit(role, onStatus));
  return (
    <Modal title="Change role" lead={`${member.name} · ${member.email}`} busy={sub.busy} onClose={onClose}>
      <Field label="Role" htmlFor="nr">
        <select id="nr" className="select" value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="EDITOR">Editor</option>
          <option value="VIEWER">Viewer</option>
        </select>
      </Field>
      {sub.err && <Notice tone="danger">{sub.err}</Notice>}
      {sub.busy && (
        <div className="step-bar" role="status" aria-live="polite">
          <span className="spinner" />
          <span>{sub.statusText || 'Updating role…'}</span>
        </div>
      )}
      <div className="form-actions">
        <Button disabled={sub.busy} onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={sub.busy} onClick={() => sub.run()}>
          {sub.busy ? 'Saving…' : 'Save role'}
        </Button>
      </div>
    </Modal>
  );
}

function Revoke({ member, onClose, onSubmit }) {
  const sub = useSubmit((onStatus) => onSubmit(onStatus));
  return (
    <Modal
      title="Revoke folder access"
      lead={`Remove ${member.name} (${member.email}) from this treatment folder?`}
      busy={sub.busy}
      onClose={onClose}
    >
      {sub.err && <Notice tone="danger">{sub.err}</Notice>}
      {sub.busy && (
        <div className="step-bar" role="status" aria-live="polite">
          <span className="spinner" />
          <span>{sub.statusText || 'Revoking access…'}</span>
        </div>
      )}
      <div className="form-actions">
        <Button disabled={sub.busy} onClick={onClose}>Cancel</Button>
        <Button variant="danger solid" disabled={sub.busy} onClick={() => sub.run()}>
          {sub.busy ? 'Revoking…' : 'Revoke access'}
        </Button>
      </div>
    </Modal>
  );
}

export const loadMembers = (folderId) => api.listFolderMembers(folderId).then((l) => asList(l).map(nMember));
