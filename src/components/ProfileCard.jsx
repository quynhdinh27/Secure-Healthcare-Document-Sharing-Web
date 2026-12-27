import { useState } from 'react';
import { api } from '../api/endpoints';
import { useAuth } from '../auth/AuthContext';
import { useRouteGuard, useToast } from './Providers';
import { Button, Field, Modal, Notice } from './ui';

/** backupUsesPassword: the key backup still opens with the sign-in password, not a recovery passphrase. */
export default function ProfileCard({ backupUsesPassword = false }) {
  const { user } = useAuth();
  const [changing, setChanging] = useState(false);

  return (
    <section className="card gap-t-lg">
      <div className="card-head-row gap-b-md">
        <h2>{user.isAdmin ? 'Administrator profile' : 'Staff profile'}</h2>
        <Button size="sm" onClick={() => setChanging(true)}>Change password</Button>
      </div>
      <dl className="kv-list">
        <div className="kv"><dt>Name</dt><dd>{user.name}</dd></div>
        <div className="kv"><dt>Hospital email</dt><dd>{user.email}</dd></div>
        {user.staffId && <div className="kv"><dt>Staff ID</dt><dd className="mono">{user.staffId}</dd></div>}
        <div className="kv"><dt>Department</dt><dd>{user.department || (user.isAdmin ? 'Hospital-wide' : 'Clinical staff')}</dd></div>
      </dl>
      {changing && <ChangePassword user={user} backupUsesPassword={backupUsesPassword} onClose={() => setChanging(false)} />}
    </section>
  );
}

function ChangePassword({ user, backupUsesPassword, onClose }) {
  const captureRoute = useRouteGuard();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [wrongCurrent, setWrongCurrent] = useState(false);
  const [error, setError] = useState('');
  const invalid = password !== '' && (password.length < 8 || password.length > 128) ? 'Use 8–128 characters.'
    : password !== '' && password === current ? 'Choose a password you are not using now.' : undefined;
  const mismatch = confirmation !== '' && confirmation !== password;
  const valid = current && password && !invalid && confirmation === password;

  async function submit(event) {
    event.preventDefault();
    if (!valid || busy) return;
    const isActive = captureRoute();
    setBusy(true);
    setWrongCurrent(false);
    setError('');
    try {
      await api.changePassword({ currentPassword: current, newPassword: password }, { isActive });
      if (!isActive()) return;
      toast('Password changed. Your other sessions were signed out.');
      onClose();
    } catch (e) {
      if (!isActive()) return;
      if (e.code === 'INVALID_CREDENTIALS') setWrongCurrent(true);
      else setError(e.message);
    } finally {
      if (isActive()) setBusy(false);
    }
  }

  return (
    <Modal title="Change password" lead="You stay signed in here. Your other sessions will be signed out." busy={busy} onClose={onClose}>
      <form onSubmit={submit}>
        {backupUsesPassword && (
          <Notice tone="warn">Your document keys still open with your current password. Set a recovery passphrase under Document access first, or you will need this old password on new browsers.</Notice>
        )}
        <Field label="Current password" htmlFor="change-current" error={wrongCurrent ? 'Incorrect password.' : undefined}>
          <input id="change-current" className="input" type="password" autoComplete="current-password" autoFocus required maxLength={1024} readOnly={busy} value={current} onChange={(e) => { setCurrent(e.target.value); setWrongCurrent(false); }} />
        </Field>
        <Field label="New password" htmlFor="change-new" help={user.isAdmin ? '8–128 characters.' : '8–128 characters. Your recovery passphrase does not change.'} error={invalid}>
          <input id="change-new" className="input" type="password" autoComplete="new-password" required minLength={8} maxLength={128} readOnly={busy} value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label="Confirm new password" htmlFor="change-confirm" error={mismatch ? 'Passwords do not match.' : undefined}>
          <input id="change-confirm" className="input" type="password" autoComplete="new-password" required maxLength={128} readOnly={busy} value={confirmation} onChange={(e) => setConfirmation(e.target.value)} />
        </Field>
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="form-actions">
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={!valid || busy}>{busy ? 'Changing…' : 'Change password'}</Button>
        </div>
      </form>
    </Modal>
  );
}
