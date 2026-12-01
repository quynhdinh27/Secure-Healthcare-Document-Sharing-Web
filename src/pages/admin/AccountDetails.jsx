import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../api/endpoints';
import { USE_MOCK } from '../../api/client';
import { nUser } from '../../api/normalize';
import { Async, Button, Field, Modal, Notice, PageHeader, StatusBadge } from '../../components/ui';
import { Icon } from '../../components/Icons';
import { useToast } from '../../components/Providers';
import { DEFAULT_DEPARTMENTS } from '../../utils/constants';
import { fmtDate, fmtDateTime } from '../../utils/format';
import { useAsync } from '../../utils/hooks';

export default function AccountDetails() {
  const { userId } = useParams();
  const toast = useToast();
  const [modal, setModal] = useState(null);
  const [reason, setReason] = useState('');
  const [busyStatus, setBusyStatus] = useState(false);
  const [statusError, setStatusError] = useState('');

  const st = useAsync(() => api.getAdminUser(userId).then((r) => nUser(r.user ?? r)), [userId]);
  const depts = useAsync(() => (USE_MOCK ? Promise.resolve(DEFAULT_DEPARTMENTS) : api.listDepartments()), []);

  async function toggle(u) {
    if (busyStatus) return;
    const active = u.status === 'ACTIVE';
    const nextStatus = active ? (USE_MOCK ? 'INACTIVE' : 'DISABLED') : 'ACTIVE';
    setBusyStatus(true);
    setStatusError('');
    try {
      const payload = USE_MOCK
        ? { status: nextStatus }
        : { accountStatus: nextStatus, ...(reason.trim() ? { reason: reason.trim() } : {}) };
      await api.updateAdminUserStatus(u.id, payload);
      toast(active ? 'Account disabled and all active sessions revoked.' : 'Account reactivated.');
      setReason('');
      setModal(null);
      st.reload();
    } catch (e) {
      setStatusError(e.message);
    } finally {
      setBusyStatus(false);
    }
  }

  return (
    <Async state={st}>
      {(u) => {
        const active = u.status === 'ACTIVE';
        return (
          <>
            <nav className="breadcrumbs" aria-label="Breadcrumb"><Link to="/admin/accounts">Hospital accounts</Link></nav>
            <PageHeader title={u.name} sub={u.email} />
            <div className="detail-grid">
              <section className="card card--spacious">
                <h2 className="gap-b-md">Account details</h2>
                <dl className="kv-list">
                  {[
                    ['User ID', <span className="mono">{u.id}</span>],
                    ['Status', <StatusBadge status={u.status} />],
                    ['Account type', u.isAdmin ? 'Hospital Administrator' : 'Clinical Staff'],
                    ['Department', u.department || (u.isAdmin ? 'Hospital-wide' : '—')],
                    ['Created on', fmtDate(u.createdAt)],
                    ['Last updated', fmtDateTime(u.updatedAt ?? u.lastSignIn)],
                  ].map(([k, v]) => (
                    <div className="kv" key={k}><dt>{k}</dt><dd>{v || '—'}</dd></div>
                  ))}
                </dl>
              </section>

              <div className="stack">
                <aside className="card stack">
                  <h2>Account actions</h2>
                  <Button block onClick={() => setModal('edit')}>
                    <Icon name="edit" size={15} />
                    <span>Edit profile & role</span>
                  </Button>
                  <Button block variant={active ? 'danger' : 'primary'} onClick={() => { setReason(''); setStatusError(''); setModal('status'); }}>
                    <Icon name={active ? 'x-circle' : 'check'} size={15} />
                    <span>{active ? 'Disable account' : 'Reactivate account'}</span>
                  </Button>
                  <p className="muted-note">
                    {active
                      ? 'Disabling signs the user out of all sessions immediately and blocks sign-in.'
                      : 'Reactivating allows the user to sign in again.'}
                  </p>
                </aside>

              </div>
            </div>

            {modal === 'status' && (
              <Modal
                title={active ? 'Disable this hospital account?' : 'Reactivate this hospital account?'}
                lead={active
                  ? `${u.name} will be signed out of all sessions immediately and blocked until reactivated.`
                  : `${u.name} will be allowed to sign in again.`}
                busy={busyStatus}
                onClose={() => setModal(null)}
              >
                {!USE_MOCK && (
                  <Field label="Audit reason (optional)" htmlFor="st-reason">
                    <input
                      id="st-reason"
                      className="input"
                      maxLength={255}
                      placeholder={active ? 'e.g. Staff departure or security review' : 'e.g. Returned from leave'}
                      value={reason}
                      readOnly={busyStatus}
                      onChange={(e) => setReason(e.target.value)}
                    />
                  </Field>
                )}
                {statusError && <Notice tone="danger">{statusError}</Notice>}
                <div className="form-actions">
                  <Button onClick={() => setModal(null)} disabled={busyStatus}>Cancel</Button>
                  <Button variant={active ? 'danger solid' : 'primary'} disabled={busyStatus} onClick={() => toggle(u)}>
                    {busyStatus ? 'Updating…' : active ? 'Disable account' : 'Reactivate account'}
                  </Button>
                </div>
              </Modal>
            )}

            {modal === 'edit' && (
              <Edit
                u={u}
                deptsState={depts}
                onClose={() => setModal(null)}
                onDone={() => { setModal(null); st.reload(); }}
              />
            )}
          </>
        );
      }}
    </Async>
  );
}

function Edit({ u, deptsState, onClose, onDone }) {
  const toast = useToast();
  const departments = deptsState.data ?? [];
  const [fullName, setFullName] = useState(u.name ?? '');
  const [accountType, setAccountType] = useState(u.accountType ?? 'STAFF');
  // Preserve existing departmentId; when switching ADMIN -> STAFF with no existing department, require explicit choice.
  const [departmentId, setDepartmentId] = useState(u.departmentId ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      const selectedDept = departments.find((d) => String(d.departmentId) === String(departmentId));
      const payload = USE_MOCK
        ? { name: fullName.trim(), department: accountType === 'ADMIN' ? '' : (selectedDept?.departmentName ?? u.department ?? '') }
        : {
          fullName: fullName.trim(),
          accountType,
          ...(accountType === 'ADMIN'
            ? { departmentId: null }
            : (departmentId ? { departmentId: String(departmentId) } : {})),
        };
      await api.updateAdminUser(u.id, payload);
      toast(accountType !== u.accountType ? 'Profile updated. Active sessions revoked due to role change.' : 'Profile updated.');
      onDone();
    } catch (x) {
      setErr(x.message);
      setBusy(false);
    }
  }

  const needsDept = accountType === 'STAFF';
  const missingDept = needsDept && !departmentId;
  const deptBlocked = needsDept && !u.departmentId && !!deptsState.error;

  return (
    <Modal title="Edit profile & role" lead="Changing an account's role between Staff and Admin immediately revokes active sessions for security." onClose={onClose} busy={busy}>
      <form onSubmit={save}>
        <Field label="Full name" htmlFor="en">
          <input id="en" className="input" required autoFocus value={fullName} onChange={(e) => setFullName(e.target.value)} />
        </Field>
        {!USE_MOCK && (
          <Field label="Account type" htmlFor="eat">
            <select
              id="eat"
              className="select"
              value={accountType}
              onChange={(e) => {
                const nextType = e.target.value;
                setAccountType(nextType);
                if (nextType === 'STAFF' && !departmentId) setDepartmentId(u.departmentId ?? '');
              }}
            >
              <option value="STAFF">Clinical Staff</option>
              <option value="ADMIN">Hospital Administrator</option>
            </select>
          </Field>
        )}
        <Field label="Department" htmlFor="ed" help={needsDept ? 'Required for Clinical Staff' : 'Not required for Administrators'}>
          <select
            id="ed"
            className="select"
            disabled={!needsDept || deptsState.loading || deptBlocked}
            required={needsDept}
            value={!needsDept ? '' : departmentId}
            onChange={(e) => setDepartmentId(e.target.value)}
          >
            {!needsDept
              ? <option value="">None (Hospital-wide)</option>
              : <option value="">{deptsState.loading ? 'Loading departments…' : 'Select department…'}</option>}
            {needsDept && u.departmentId && !departments.some((d) => String(d.departmentId) === String(u.departmentId)) && (
              <option value={u.departmentId}>{u.department || `Department #${u.departmentId}`}</option>
            )}
            {departments.map((d) => (
              <option key={d.departmentId} value={d.departmentId}>{d.departmentName}</option>
            ))}
          </select>
        </Field>
        {needsDept && deptsState.error && (
          <Notice tone="danger" action={<Button size="sm" onClick={deptsState.reload}>Retry</Button>}>
            Could not load hospital departments. Retry to select or change departments.
          </Notice>
        )}
        {err && <Notice tone="danger">{err}</Notice>}
        <div className="form-actions">
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || !fullName.trim() || missingDept || deptBlocked}>
            {busy ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
