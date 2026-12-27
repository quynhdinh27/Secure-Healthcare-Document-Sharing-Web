import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { PASSPHRASE_BACKUP } from '../crypto/keys/backup';
import { initializeDocumentAccess, recoverDocumentAccess } from '../services/vault';
import { securityReturn } from './deviceAccess';
import { useRouteGuard, useToast } from './Providers';
import { Icon } from './Icons';
import { Badge, Button, Field, Modal, Notice } from './ui';

function recoveryError(error) {
  if (error.code === 'INVALID_CREDENTIALS' || error.status === 401) return 'Check your current sign-in password.';
  if (error.code === 'KEY_BACKUP_CONFLICT') return 'Your backups changed. Reload this page before trying again.';
  if (error.code === 'REAUTHENTICATION_REQUIRED') return 'Your verification expired. Try again.';
  if (error.status === 404 || error.code === 'KEY_BACKUP_REQUIRED') return 'A backup is missing. Keep your previous browser data and contact Hospital IT.';
  if (error.status || error instanceof TypeError) return 'Could not confirm recovery. Check your connection and reload this page.';
  return error.message || 'Could not restore access. Keep your previous browser data and try again.';
}

export default function DocumentRecovery({ userId, overview, reload }) {
  const { state, key } = useLocation();
  const toast = useToast();
  const [dialog, setDialog] = useState(null);
  const active = [overview.SIGN, overview.ENC].filter((k) => k?.status === 'ACTIVE');
  const source = overview.history.find((k) => k.purpose === 'ENC' && k.neededForRotation && !k.onDevice);
  const paired = active.length === 2;
  const ready = paired && active.every((k) => k.onDevice);
  const independent = active.some((k) => k.backupFormat === PASSPHRASE_BACKUP);
  const action = independent ? 'Change recovery passphrase' : 'Set recovery passphrase';
  const returnTo = securityReturn(state, null);

  return (
    <section className="card mk-recovery" aria-labelledby="recovery-title">
      <div className="card-head-row">
        <div className="mk-recovery-copy">
          <div className="inline-status">
            <Icon name="key" size={17} />
            <h2 id="recovery-title">Document access</h2>
            <Badge tone={ready ? 'ok' : 'warn'}>{ready ? 'Unlocked in this tab' : active.length ? 'Locked in this tab' : 'Setup needed'}</Badge>
          </div>
          <p className="muted-note">
            {!active.length ? 'Choose a recovery passphrase to set up document access.'
              : independent ? 'Use your recovery passphrase to unlock this tab, even after a password reset.'
                : ready ? 'Set a separate passphrase now so you can recover your documents if you forget your sign-in password.'
                  : 'Use the password from your first sign-in or your recovery passphrase to unlock your existing keys.'}
          </p>
          <p className="muted-note">Signing out, reloading or closing this tab locks your document keys.</p>
          {ready && returnTo && <Link to={returnTo}>Return to your work</Link>}
        </div>
        <div className="mk-recovery-actions">
          {!active.length && (
            <Button variant="primary" size="sm" onClick={() => setDialog('setup')}>Set up document access</Button>
          )}
          {!ready && active.length > 0 && (
            <Button variant="primary" size="sm" onClick={() => setDialog('unlock')}>Restore document access</Button>
          )}
          {paired && <Button size="sm" onClick={() => setDialog('protect')}>{action}</Button>}
        </div>
      </div>
      {source && (
        <div className="card-head-row gap-t-md">
          <p className="muted-note">A folder access update still needs a previous encryption key.</p>
          <Button size="sm" onClick={() => setDialog('source')}>Restore previous key</Button>
        </div>
      )}
      {dialog && (
        <RecoveryDialog
          key={key}
          setup={dialog === 'setup'}
          title={dialog === 'setup' ? 'Set up document access' : dialog === 'protect' ? action : dialog === 'source' ? 'Restore previous key' : 'Restore document access'}
          userId={userId}
          sourceId={dialog === 'source' ? source.id : undefined}
          independent={dialog === 'source' ? source.backupFormat === PASSPHRASE_BACKUP : independent}
          protect={dialog === 'protect'}
          onClose={() => { setDialog(null); if (dialog === 'setup') reload(); }}
          onDone={() => {
            toast(dialog === 'protect' ? 'Recovery passphrase saved. Use it on new browsers.'
              : dialog === 'source' ? 'Previous key restored for the folder update.' : 'Document access restored.');
            setDialog(null);
            reload();
          }}
        />
      )}
    </section>
  );
}

export function RecoveryDialog({ userId, title, sourceId, independent, protect, setup, onClose, onDone }) {
  const captureRoute = useRouteGuard();
  const [method, setMethod] = useState(independent ? 'passphrase' : sourceId ? 'password' : 'current');
  const [current, setCurrent] = useState('');
  const [secret, setSecret] = useState('');
  const [phrase, setPhrase] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const creating = setup || protect;
  const mismatch = repeat !== '' && phrase !== repeat;
  const reused = phrase !== '' && (phrase === current || phrase === secret);

  async function submit(event) {
    event.preventDefault();
    if (busy || mismatch || reused) return;
    const isActive = captureRoute();
    setBusy(true);
    setError('');
    try {
      if (setup) {
        await initializeDocumentAccess({ userId, currentPassword: current, passphrase: phrase, isActive });
      } else {
        await recoverDocumentAccess({
          userId, currentPassword: current, sourceId, isActive,
          method: method === 'current' ? 'password' : method,
          secret: method === 'current' ? current : secret,
          newPassphrase: protect ? phrase : undefined,
        });
      }
      if (isActive()) onDone();
    } catch (e) {
      if (isActive()) setError(recoveryError(e));
    } finally {
      if (isActive()) setBusy(false);
    }
  }

  return (
    <Modal title={title} wide={creating} busy={busy} onClose={onClose}
      lead={setup ? 'Choose a separate passphrase to unlock documents after signing in. Store it securely before continuing.'
        : protect ? 'Save the new passphrase in a password manager. It will replace the way you unlock your backups on new browsers.'
        : sourceId ? 'The recovered copy is reserved for pending folder updates.'
          : 'Keys stay in this tab until you sign out, reload or close it.'}>
      <form className={creating ? 'mk-recovery-form' : undefined} onSubmit={submit} autoComplete="off">
        <div>
          <Field label="Current sign-in password" htmlFor="recovery-current" help="Used to verify your account with the hospital.">
            <input id="recovery-current" className="input" type="password" autoComplete="current-password" autoFocus
              required maxLength={128} readOnly={busy} value={current} onChange={(e) => setCurrent(e.target.value)} />
          </Field>
          {!setup && !independent && (
            <Field label="Unlock the backup with" htmlFor="recovery-method">
              <select id="recovery-method" className="input" disabled={busy} value={method}
                onChange={(e) => { setMethod(e.target.value); setSecret(''); setError(''); }}>
                <option value="current">Current password (never reset)</option>
                <option value="password">Original password (before reset)</option>
                <option value="passphrase">Existing recovery passphrase</option>
              </select>
            </Field>
          )}
          {!setup && method !== 'current' && (
            <Field label={method === 'passphrase' ? 'Existing recovery passphrase' : 'Original sign-in password'}
              htmlFor="recovery-secret" help="Used only in this browser. Never share it with Hospital IT.">
              <input id="recovery-secret" className="input" type="password" autoComplete="off"
                required readOnly={busy} value={secret} onChange={(e) => setSecret(e.target.value)} />
            </Field>
          )}
        </div>
        {creating ? (
          <div>
            <Field label="New recovery passphrase" htmlFor="recovery-new"
              help="16–256 characters. Choose a unique phrase unrelated to your passwords."
              error={reused ? 'Choose a different passphrase.' : undefined}>
              <input id="recovery-new" className="input" type="password" autoComplete="new-password" required
                minLength={16} maxLength={256} readOnly={busy} value={phrase} onChange={(e) => setPhrase(e.target.value)} />
            </Field>
            <Field label="Confirm recovery passphrase" htmlFor="recovery-repeat" error={mismatch ? 'Passphrases do not match.' : undefined}>
              <input id="recovery-repeat" className="input" type="password" autoComplete="new-password" required
                maxLength={256} readOnly={busy} value={repeat} onChange={(e) => setRepeat(e.target.value)} />
            </Field>
            <p className="muted-note">Hospital IT cannot recover a lost passphrase. Keep a secure copy before saving.</p>
          </div>
        ) : (
          <p className="muted-note">Forgot the backup credential? Keep your old browser data. A password reset alone cannot unlock your keys.</p>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="form-actions">
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || mismatch || reused}>
            {busy ? 'Checking keys…' : setup ? 'Set up access' : protect ? 'Save passphrase' : 'Restore access'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
