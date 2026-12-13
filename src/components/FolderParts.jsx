import { useEffect, useRef, useState } from 'react';
import { api } from '../api/endpoints';
import { USE_MOCK } from '../api/client';
import { nEvent, nMember, nRotation, asList } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { signFolderPolicy } from '../crypto';
import { signBackendPolicyContext } from '../services/backend-crypto';
import { findFolderRotation } from '../services/rotation';
import { loadSigner } from '../services/vault';
import RotationAction from './RotationAction';
import { fmtDateTime } from '../utils/format';
import { useAsync } from '../utils/hooks';
import { Async, Button, ErrorState, Field, LoadOlderEvents, Loading, Modal, Notice, Progress, RoleBadge, StatusBadge, Table } from './ui';
import { Icon } from './Icons';
import { useToast } from './Providers';

/* Banner trạng thái key session / rotation của folder */
export function KeySessionBanner({ folderId, policyVersion, role, cryptoState, refreshing, onChanged, onRefreshFolder }) {
  const canViewJob = role === 'OWNER' || role === 'EDITOR';
  const state = String(cryptoState || 'READY').toUpperCase();
  const s = useAsync(async () => {
    if (!canViewJob || state === 'READY') return null;
    const job = await findFolderRotation(folderId, policyVersion);
    return job && nRotation(job);
  }, [folderId, policyVersion, canViewJob, state]);

  if (state === 'READY') return null;
  const job = s.data;
  const actor = {
    WAITING_FOR_OWNER: 'Waiting for the folder owner to verify and activate the update.',
    WAITING_FOR_KEY: `Waiting for ${job?.waitingFor?.join(', ') || 'a member'} to set up new keys.`,
    WAITING_FOR_CLIENT: 'A folder owner or editor can prepare the encrypted versions.',
    IN_PROGRESS: 'A folder owner or editor is re-encrypting versions.',
    PENDING: 'A folder owner or editor can prepare the encrypted versions.',
    FAILED: !canViewJob ? 'The update stopped. Contact the folder owner.' : job?.canRetry
      ? 'The update stopped. You can queue it for re-encryption.'
      : 'The update stopped.',
  };
  const handleDone = () => {
    s.reload();
    onChanged?.();
  };
  return (
    <Notice tone="warn" action={canViewJob && job && job.status !== 'WAITING_FOR_KEY' && <RotationAction job={job} onDone={handleDone} size="sm" />}>
      <b>Document access is paused while this folder’s keys are updated.</b>
      <p>{canViewJob && s.loading ? 'Checking update progress…'
        : actor[job?.status ?? state] || (canViewJob ? 'Update details are unavailable.' : 'Check again to refresh folder access.')}</p>
      {(!canViewJob || !job) && (
        <Button size="sm" aria-disabled={refreshing || (canViewJob && s.loading)} onClick={() => {
          if (refreshing || (canViewJob && s.loading)) return;
          onRefreshFolder();
          if (canViewJob) s.reload();
        }}>Check again</Button>
      )}
      {job?.total > 0 && <Progress done={job.done} total={job.total} label="Document versions prepared" />}
    </Notice>
  );
}

/* Tab Activity — scope-keyed pagination with generation guard and visible error retry */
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
        setState({
          scope: folderId,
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
    <>
      {!accessDenied && <Table
        caption="Folder audit activity"
        rows={state.rows}
        empty="No activity recorded for this folder yet."
        columns={[
          { key: 'at', label: 'Date & time', width: '24%', render: (r) => <span className="tabular">{fmtDateTime(r.at)}</span> },
          { key: 'label', label: 'Activity', width: '28%', wrap: true },
          { key: 'actor', label: 'Actor', width: '22%', wrap: true },
          { key: 'item', label: 'Target / details', width: '26%', wrap: true, render: (r) => r.detail || r.item || '—' },
        ]}
      />}
      <LoadOlderEvents hasMore={!!state.nextCursor} loading={state.loadingMore} error={state.moreError} onLoad={loadOlder}
        unavailableMessage={accessDenied ? 'Folder activity is visible only to the folder Owner.' : undefined} />
    </>
  );
}

/* Quản lý thành viên: Owner ký policy context rồi mới gọi API đổi quyền */
export function MembersPanel({ folder, members, reload }) {
  const { user } = useAuth();
  const toast = useToast();
  const isOwner = folder.permissions?.manageMembers ?? (folder.role === 'OWNER');
  const [modal, setModal] = useState(null);

  async function signedChange(action, target, call) {
    const signer = await loadSigner(user.id);
    if (USE_MOCK) {
      const mockTarget = action === 'ADD_MEMBER' ? { targetUserId: target.userId, role: target.role } : target;
      const ctx = await api.createPolicyContext(folder.id, { action, ...mockTarget });
      const signedPolicy = await signFolderPolicy({ context: ctx, signer });
      await call({ contextId: ctx.contextId, signedPolicy });
    } else {
      const ctx = await api.createPolicyContext(folder.id, { action, ...target });
      const ownerSignature = await signBackendPolicyContext({ context: ctx, signer, signingKeyId: signer.keyId });
      try {
        await call({ policyContextId: ctx.contextId, ownerSignature, signingKeyId: signer.keyId });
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
    toast('Saved. Key rotation has been queued for this folder.');
    setModal(null);
    reload();
  }

  const cols = [
    {
      key: 'name', label: 'Member', width: '43%', wrap: true,
      render: (m) => (
        <>
          <b>{m.name}</b>
          <span className="tbl-subline">{m.email}</span>
          {m.status !== 'ACTIVE' && <span className="tbl-subline tbl-mobile-only"><StatusBadge status={m.status} /></span>}
        </>
      ),
    },
    { key: 'role', label: 'Folder role', width: '18%', wrap: true, render: (m) => <RoleBadge role={m.role} /> },
    { key: 'status', label: 'Status', width: '14%', wrap: true, secondary: true, render: (m) => <StatusBadge status={m.status} /> },
    {
      key: 'a',
      label: 'Actions',
      width: '25%',
      wrap: true,
      render: (m) => (isOwner && m.role !== 'OWNER' ? (
        <span className="row-actions">
          <button type="button" className="linkbtn" onClick={() => setModal({ type: 'role', member: m })}>Change role</button>
          <button type="button" className="linkbtn danger" onClick={() => setModal({ type: 'revoke', member: m })}>Revoke access</button>
        </span>
      ) : '—'),
    },
  ];

  return (
    <>
      {isOwner && (
        <div className="actions-end">
          <Button variant="primary" onClick={() => setModal({ type: 'add' })}>
            <Icon name="plus" size={16} />
            <span>Add member</span>
          </Button>
        </div>
      )}
      <Table compact caption="Folder members" rows={members} columns={cols} empty="No members yet." />
      <details className="technical">
        <summary>Folder permissions</summary>
        <p>Owners manage access and deletions. Editors upload files and update folder details. Viewers can open and download shared files.</p>
      </details>
      {modal?.type === 'add' && (
        <AddMember
          members={members}
          onClose={() => setModal(null)}
          onSubmit={(u, role) => signedChange(
            'ADD_MEMBER',
            { userId: String(u.userId), role },
            (p) => api.addFolderMember(folder.id, USE_MOCK ? { ...p, userId: u.userId, role } : p),
          )}
        />
      )}
      {modal?.type === 'role' && (
        <ChangeRole
          member={modal.member}
          onClose={() => setModal(null)}
          onSubmit={(role) => signedChange(
            'CHANGE_ROLE',
            { membershipId: String(modal.member.id), role },
            (p) => api.changeFolderMemberRole(folder.id, modal.member.id, USE_MOCK ? { ...p, role } : p),
          )}
        />
      )}
      {modal?.type === 'revoke' && (
        <Revoke
          member={modal.member}
          onClose={() => setModal(null)}
          onSubmit={() => signedChange(
            'REVOKE_MEMBER',
            { membershipId: String(modal.member.id) },
            (p) => api.revokeFolderMember(folder.id, modal.member.id, p),
          )}
        />
      )}
    </>
  );
}

function useSubmit(fn) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const run = async (...a) => {
    setBusy(true);
    setErr('');
    try {
      await fn(...a);
    } catch (e) {
      setErr(e.message);
      setBusy(false);
    }
  };
  return { busy, err, run };
}

function AddMember({ members, onClose, onSubmit }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState(null);
  const [searchErr, setSearchErr] = useState('');
  const [pick, setPick] = useState(null);
  const [role, setRole] = useState('VIEWER');
  const [searching, setSearching] = useState(false);
  const sub = useSubmit(async () => {
    if (!pick?.hasKeys) return;
    try {
      await onSubmit(pick, role);
    } catch (error) {
      if (error.code !== 'MEMBER_KEYS_UNAVAILABLE') throw error;
      setFound((list) => list.map((staff) => String(staff.userId ?? staff.id) === pick.userId
        ? { ...staff, hasKeys: false } : staff));
      setPick(null);
      throw new Error('Ask this colleague to activate both encryption and signing keys in Security & keys, then search again.');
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
    <Modal
      title="Add folder member"
      lead="Find an active staff member by name or hospital email. They can open every retained version after the folder owner activates the key update."
      busy={sub.busy}
      onClose={onClose}
    >
      <form onSubmit={search} className="search-inline">
        <input
          className="input"
          aria-label="Name or hospital email"
          placeholder="Search name or email@hospital.org"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoFocus
        />
        <Button type="submit" disabled={!q.trim() || searching || sub.busy}>
          <Icon name="search" size={15} />
          <span>{searching ? 'Searching…' : 'Find'}</span>
        </Button>
      </form>
      {searchErr && <Notice tone="danger">{searchErr}</Notice>}
      {found && (found.length === 0 ? (
        <p className="muted-note gap-b-md">No matching active staff account outside this folder.</p>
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
                  {u.hasKeys === false && <span className="warn-flag">Needs active encryption and signing keys</span>}
                  {u.hasKeys == null && <span className="warn-flag">Could not verify that both keys are active</span>}
                </span>
              </label>
            );
          })}
        </div>
      ))}
      <Field label="Folder role" htmlFor="role">
        <select id="role" className="select" value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="VIEWER">Viewer — view and download</option>
          <option value="EDITOR">Editor — upload, update, and rename folder</option>
        </select>
      </Field>
      {sub.err && <Notice tone="danger">{sub.err}</Notice>}
      <div className="form-actions">
        <Button disabled={sub.busy} onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!pick || searching || sub.busy} onClick={() => sub.run()}>
          <Icon name="shield" size={15} />
          <span>{sub.busy ? 'Adding member…' : 'Add member'}</span>
        </Button>
      </div>
    </Modal>
  );
}

function ChangeRole({ member, onClose, onSubmit }) {
  const [role, setRole] = useState(member.role === 'EDITOR' ? 'VIEWER' : 'EDITOR');
  const sub = useSubmit(() => onSubmit(role));
  return (
    <Modal title="Change member role" lead={`${member.name} (${member.email}). The updated folder role applies immediately and pauses document access until the key update is completed.`} busy={sub.busy} onClose={onClose}>
      <Field label="Folder role" htmlFor="nr">
        <select id="nr" className="select" value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="EDITOR">Editor</option>
          <option value="VIEWER">Viewer</option>
        </select>
      </Field>
      {sub.err && <Notice tone="danger">{sub.err}</Notice>}
      <div className="form-actions">
        <Button disabled={sub.busy} onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={sub.busy} onClick={() => sub.run()}>
          {sub.busy ? 'Saving role…' : 'Save role'}
        </Button>
      </div>
    </Modal>
  );
}

function Revoke({ member, onClose, onSubmit }) {
  const sub = useSubmit(() => onSubmit());
  return (
    <Modal
      title="Revoke folder access"
      lead={`${member.name} will lose access immediately and every retained version will be re-encrypted for remaining members. Files they previously downloaded remain on their local device.`}
      busy={sub.busy}
      onClose={onClose}
    >
      {sub.err && <Notice tone="danger">{sub.err}</Notice>}
      <div className="form-actions">
        <Button disabled={sub.busy} onClick={onClose}>Cancel</Button>
        <Button variant="danger solid" disabled={sub.busy} onClick={() => sub.run()}>
          {sub.busy ? 'Revoking access…' : 'Revoke access'}
        </Button>
      </div>
    </Modal>
  );
}

export const loadMembers = (folderId) => api.listFolderMembers(folderId).then((l) => asList(l).map(nMember));
