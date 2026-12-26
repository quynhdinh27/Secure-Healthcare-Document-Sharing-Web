import { useState } from 'react';
import { api } from '../api/endpoints';
import { USE_MOCK } from '../api/client';
import { nMember, nRotation, asList } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { signFolderPolicy } from '../crypto';
import { signMembershipChange } from '../crypto/keys/sign-folder-policy.js';
import { commitRotationAsOwner, runRotation } from '../services/rotation';
import { loadSigner } from '../services/vault';
import { getFolderCapabilities } from '../utils/permissions';
import { useDeviceAccess } from './DeviceAccessProvider';
import { Button, Field, Modal, Notice, RestrictedButton, RoleBadge, StatusBadge, Table } from './ui';
import { Icon } from './Icons';
import { useToast } from './Providers';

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
export function FolderMembersPanel({ folder, members, reload }) {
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
      const ownerSignature = await signMembershipChange({ context: ctx, signer, signingKeyId: signer.keyId });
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
