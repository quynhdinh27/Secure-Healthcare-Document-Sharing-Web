import { useLayoutEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../api/endpoints';
import { USE_MOCK } from '../../api/client';
import { nUser } from '../../api/normalize';
import { Async, Button, Field, Modal, Notice, PageHeader, RoleBadge, StatusBadge } from '../../components/ui';
import { Icon } from '../../components/Icons';
import { useReauth, useRouteGuard, useToast } from '../../components/Providers';
import { fmtDate, fmtDateTime } from '../../utils/format';
import { useAsync } from '../../utils/hooks';

export default function AccountDetails() {
  const { userId } = useParams();
  const toast = useToast();
  const [modal, setModal] = useState(null);
  const [reason, setReason] = useState('');
  const [busyStatus, setBusyStatus] = useState(false);
  const [statusError, setStatusError] = useState('');

  useLayoutEffect(() => {
    setModal(null);
    setReason('');
    setBusyStatus(false);
    setStatusError('');
  }, [userId]);

  const st = useAsync(() => api.getAdminUser(userId).then((r) => nUser(r.user ?? r)), [userId]);
  const depts = useAsync(api.listDepartments, []);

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
      toast(active ? 'Account disabled.' : 'Account reactivated.');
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
    <Async state={st} page={{ what: 'account', backTo: '/admin/accounts', backLabel: 'Accounts' }}>
      {(u) => {
        const active = u.status === 'ACTIVE';
        return (
          <>
            <nav className="breadcrumbs" aria-label="Breadcrumb">
              <Link to="/admin/accounts">Accounts</Link>
            </nav>

            <PageHeader
              title={u.name}
              sub={(
                <span className="folder-meta">
                  <RoleBadge role={u.isAdmin ? 'ADMIN' : 'STAFF'} />
                  <StatusBadge status={u.status} />
                  <span>{u.email}</span>
                </span>
              )}
            >
              <Button onClick={() => setModal('edit')}>
                <Icon name="edit" size={15} />
                <span>Edit profile</span>
              </Button>
              <Button variant="primary" onClick={() => setModal('reset')}>
                <Icon name="key" size={15} />
                <span>Reset password</span>
              </Button>
              <Button variant={active ? 'danger' : undefined} onClick={() => { setReason(''); setStatusError(''); setModal('status'); }}>
                <Icon name={active ? 'x-circle' : 'check'} size={15} />
                <span>{active ? 'Disable account' : 'Reactivate'}</span>
              </Button>
            </PageHeader>

            <section className="card">
              <h2 className="gap-b-md">Account details</h2>
              <dl className="kv-list">
                {[
                  ['Staff ID', <span className="mono">{u.staffId || '—'}</span>],
                  ['Department', u.department || (u.isAdmin ? 'Hospital-wide' : '—')],
                  ['Account type', u.isAdmin ? 'Administrator' : 'Clinical Staff'],
                  ['User ID', <span className="mono">{u.id}</span>],
                  ['Created', fmtDate(u.createdAt)],
                  ['Updated', fmtDateTime(u.updatedAt ?? u.lastSignIn)],
                ].map(([k, v]) => (
                  <div className="kv" key={k}><dt>{k}</dt><dd>{v || '—'}</dd></div>
                ))}
              </dl>
            </section>

            {modal === 'reset' && <ResetPassword key={u.id} account={u} onClose={() => setModal(null)} />}

            {modal === 'status' && (
              <Modal
                title={active ? 'Disable account?' : 'Reactivate account?'}
                lead={active ? `${u.name} will be signed out of all active sessions immediately.` : `${u.name} will be able to sign in again.`}
                busy={busyStatus}
                onClose={() => setModal(null)}
              >
                {!USE_MOCK && (
                  <Field label="Reason (optional)" htmlFor="st-reason">
                    <input
                      id="st-reason"
                      className="input"
                      maxLength={255}
                      placeholder={active ? 'e.g. Staff departure' : 'e.g. Returned from leave'}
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
              <Edit u={u} deptsState={depts} onClose={() => setModal(null)} onDone={() => { setModal(null); st.reload(); }} />
            )}
          </>
        );
      }}
    </Async>
  );
}

function ResetPassword({ account, onClose }) {
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const toast = useToast();
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mismatch = confirmation !== '' && confirmation !== password;
  const lengthInvalid = password.length > 0 && (password.length < 8 || password.length > 128);
  const valid = Boolean(password) && !lengthInvalid && confirmation === password;

  async function submit(event) {
    event.preventDefault();
    if (!valid || busy) return;
    const isActive = captureRoute();
    setBusy(true);
    setError('');
    try {
      if (!(await reauth(isActive)) || !isActive()) return;
      await api.adminResetUserPassword(account.id, { newPassword: password }, { isActive });
      if (!isActive()) return;
      toast('Password reset and previous sessions closed.');
      onClose();
    } catch (e) {
      if (isActive()) setError(e.message);
    } finally {
      if (isActive()) setBusy(false);
    }
  }

  return (
    <Modal title="Reset password" lead={`${account.name} · ${account.email}`} busy={busy} onClose={onClose}>
      <form onSubmit={submit}>
        {!account.isAdmin && (
          <Notice tone="warn">Resetting closes existing sessions. To open documents on a new browser, staff will still need their recovery passphrase or original sign-in password. Never ask them to share it.</Notice>
        )}
        <Field label="New password" htmlFor="new-his-password" help="8–128 characters." error={lengthInvalid ? 'Use 8–128 characters.' : undefined}>
          <input id="new-his-password" className="input" type="password" autoComplete="new-password" autoFocus required minLength={8} maxLength={128} readOnly={busy} value={password} onChange={(event) => setPassword(event.target.value)} />
        </Field>
        <Field label="Confirm password" htmlFor="confirm-his-password" error={mismatch ? 'Passwords do not match.' : undefined}>
          <input id="confirm-his-password" className="input" type="password" autoComplete="new-password" required maxLength={128} readOnly={busy} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
        </Field>
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="form-actions">
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={!valid || busy}>{busy ? 'Resetting…' : 'Reset password'}</Button>
        </div>
      </form>
    </Modal>
  );
}

function Edit({ u, deptsState, onClose, onDone }) {
  const toast = useToast();
  const departments = deptsState.data ?? [];
  const [fullName, setFullName] = useState(u.name ?? '');
  const [accountType, setAccountType] = useState(u.accountType ?? 'STAFF');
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
          ...(accountType === 'ADMIN' ? { departmentId: null } : (departmentId ? { departmentId: String(departmentId) } : {})),
        };
      await api.updateAdminUser(u.id, payload);
      toast('Profile updated.');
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
    <Modal title="Edit profile & role" onClose={onClose} busy={busy}>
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
              <option value="ADMIN">Administrator</option>
            </select>
          </Field>
        )}
        <Field label="Department" htmlFor="ed">
          <select
            id="ed"
            className="select"
            disabled={!needsDept || deptsState.loading || deptBlocked}
            required={needsDept}
            value={!needsDept ? '' : departmentId}
            onChange={(e) => setDepartmentId(e.target.value)}
          >
            {!needsDept
              ? <option value="">Hospital-wide</option>
              : <option value="">{deptsState.loading ? 'Loading…' : 'Select department'}</option>}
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
            Could not load departments.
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
