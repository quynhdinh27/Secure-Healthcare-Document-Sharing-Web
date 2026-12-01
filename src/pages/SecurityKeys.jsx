import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api } from '../api/endpoints';
import { USE_MOCK } from '../api/client';
import { nDevice, nRotation } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { securityReturn } from '../components/deviceAccess';
import { Async, Button, Field, Modal, Notice, PageHeader, Progress, StatusBadge, Table } from '../components/ui';
import { Icon } from '../components/Icons';
import { useReauth, useRouteGuard, useToast } from '../components/Providers';
import { listActiveRotations } from '../services/rotation';
import { keyOverview, purgeRetiredKeys, restoreKey, setupKeys } from '../services/vault';
import { KEY_PURPOSE } from '../utils/constants';
import { ellipsisId, fmtDate } from '../utils/format';
import { useAsync } from '../utils/hooks';

const PURPOSE_TEXT = {
  ENC: 'RSA-OAEP-3072 · Unwraps document encryption keys on this device',
  SIGN: 'ECDSA P-256 · Signs document manifests and folder policies',
};
const DEVICE_KEY = 'medshare.deviceId';

export default function SecurityKeys() {
  const { user, logout } = useAuth();
  const { state } = useLocation();
  const returnTo = securityReturn(state);
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const [setup, setSetup] = useState(false);
  const [manage, setManage] = useState(null);
  const [revokeTarget, setRevokeTarget] = useState(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState('');
  const nextActionRef = useRef(null);
  const focusNextRef = useRef(false);

  const keys = useAsync(() => keyOverview(user.id), [user.id]);
  const resumingSetup = [keys.data?.ENC, keys.data?.SIGN].filter((key) => key?.status === 'ACTIVE').length === 1;
  const jobs = useAsync(async () => {
    const list = (await listActiveRotations()).map(nRotation);
    // The live list can be paginated or role-scoped, so it cannot establish that every job has finished.
    if (USE_MOCK && !list.length) await purgeRetiredKeys(user.id).catch(() => {});
    return list;
  }, [user.id]);
  const pendingFolderCount = new Set(jobs.data?.map((job) => job.folderId)).size;

  // Gracefully handle backends where optional /users/me/devices is not yet deployed (INT-08).
  const devices = useAsync(async () => {
    try {
      const list = await api.listMyDevices();
      return { supported: true, rows: list.map(nDevice) };
    } catch (e) {
      if (e.status === 404 || e.status === 501) return { supported: false, rows: [] };
      throw e;
    }
  }, [user.id]);

  async function registerDevice() {
    const isActive = captureRoute();
    if (!(await reauth(isActive)) || !isActive()) return;
    try {
      const ua = navigator.userAgent;
      const d = await api.registerDevice({
        name: `${/Edg/.test(ua) ? 'Edge' : /Chrome/.test(ua) ? 'Chrome' : /Firefox/.test(ua) ? 'Firefox' : 'Browser'} / ${navigator.platform || 'Workstation'}`,
      }, { isActive });
      if (!isActive()) return;
      localStorage.setItem(DEVICE_KEY, d.deviceId ?? d.id);
      toast('Device registered.');
      devices.reload();
    } catch (e) {
      if (isActive()) toast(e.message, 'error');
    }
  }

  async function confirmRevokeDevice() {
    if (!revokeTarget || revoking) return;
    const isActive = captureRoute();
    setRevokeError('');
    setRevoking(true);
    try {
      if (!(await reauth(isActive)) || !isActive()) return;
      await api.revokeDevice(revokeTarget.id, { isActive });
      if (!isActive()) return;
      toast('Device revoked.');
      setRevokeTarget(null);
      devices.reload();
    } catch (e) {
      if (isActive()) setRevokeError(e?.message || 'Couldn’t revoke this device. Try again.');
    } finally {
      if (isActive()) setRevoking(false);
    }
  }

  const refresh = () => { keys.reload(); jobs.reload(); };
  const completeDeviceStep = () => {
    focusNextRef.current = true;
    refresh();
  };

  useEffect(() => {
    if (keys.loading || !focusNextRef.current) return;
    focusNextRef.current = false;
    nextActionRef.current?.querySelector('.btn.primary')?.focus();
  }, [keys.loading, keys.data]);

  return (
    <>
      <PageHeader title="Security & keys" sub="Prepare this device to open and upload encrypted clinical files.">
        <Button to="/security/rotation-audit">
          <Icon name="refresh" size={15} />
          <span>Key rotation log</span>
        </Button>
      </PageHeader>

      <Async state={keys}>
        {(k) => {
          const bothActive = k.ENC?.status === 'ACTIVE' && k.SIGN?.status === 'ACTIVE';
          const missingLocal = [k.ENC, k.SIGN].find((x) => x?.status === 'ACTIVE' && !x.onDevice);
          const replaced = !k.ENC && !k.SIGN && k.history.some((h) => h.status === 'REVOKED');
          return (
            <>
              <div ref={nextActionRef}>
                {keys.loading ? (
                  <p className="muted-note" role="status">Checking device access…</p>
                ) : bothActive && !missingLocal ? (
                  <Notice tone="ok" action={<Button variant="primary" to={returnTo}>{returnTo === '/folders' ? 'Continue to treatment folders' : 'Return to your record'}</Button>}>
                    This device is ready to open and upload encrypted files.
                  </Notice>
                ) : missingLocal ? (
                  <Notice tone="warn" action={<Button variant="primary" onClick={() => setManage(missingLocal)}>Restore {missingLocal.purpose === 'ENC' ? 'encryption' : 'signing'} key</Button>}>
                    Enter your recovery passphrase to restore the {missingLocal.purpose === 'ENC' ? 'key that opens documents' : 'key that signs changes'} on this device.
                  </Notice>
                ) : (
                  <Notice action={<Button variant="primary" onClick={() => setSetup(true)}>Set up this device</Button>}>
                    <b>Set up this device to open and upload encrypted files</b>
                    <p>{replaced ? 'Your previous keys were revoked. Set up new keys so folder teams can restore your access.'
                      : resumingSetup ? 'Use the recovery passphrase you chose for your first key.'
                        : 'Choose a recovery passphrase, then confirm with your hospital password.'}</p>
                  </Notice>
                )}
              </div>
              <section aria-labelledby="device-access">
                <h2 id="device-access" className="section-title">Device access</h2>
                <dl className="kv-list">
                  {['ENC', 'SIGN'].map((purpose) => {
                    const key = k[purpose];
                    return (
                      <div className="kv" key={purpose}>
                        <dt>{purpose === 'ENC' ? 'Open files' : 'Sign changes'}</dt>
                        <dd>{key?.status === 'ACTIVE' ? key.onDevice ? 'Ready on this device' : 'Restore required' : 'Setup required'}
                          {key?.status === 'ACTIVE' && key.onDevice && <Button size="sm" onClick={() => setManage(key)}>Manage {purpose === 'ENC' ? 'encryption' : 'signing'} backup</Button>}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
                <details className="technical">
                  <summary>Technical details</summary>
                  <p>Private keys are stored in IndexedDB. Recovery backups are encrypted using a key derived with Argon2id.</p>
                  {['ENC', 'SIGN'].map((purpose) => (
                    <div key={purpose} className="technical-entry">
                      <h3>{KEY_PURPOSE[purpose]}</h3>
                      <p>{PURPOSE_TEXT[purpose]}</p>
                      <dl className="kv-list">
                        <div className="kv"><dt>Key ID</dt><dd className="mono">{k[purpose]?.id ?? '—'}</dd></div>
                        <div className="kv"><dt>Fingerprint</dt><dd className="mono">{k[purpose]?.fingerprint ?? '—'}</dd></div>
                      </dl>
                    </div>
                  ))}
                  {k.history.length > 0 && (
                    <>
                      <h3>Previous keys</h3>
                      <Table compact caption="Previous keys" rows={k.history} columns={[
                        { key: 'purpose', label: 'Key type', wrap: true, render: (h) => KEY_PURPOSE[h.purpose] },
                        {
                          key: 'id', label: 'Key ID', wrap: true,
                          render: (h) => (
                            <>
                              <span className="mono">{ellipsisId(h.id)}</span>
                              {h.createdAt && <span className="tbl-subline tbl-mobile-only">Created {fmtDate(h.createdAt)}</span>}
                              {h.revokedAt && <span className="tbl-subline tbl-mobile-only">Ended {fmtDate(h.revokedAt)}</span>}
                            </>
                          ),
                        },
                        { key: 'createdAt', label: 'Created', wrap: true, secondary: true, render: (h) => fmtDate(h.createdAt) },
                        { key: 'status', label: 'Status', wrap: true, render: (h) => <StatusBadge status={h.status} /> },
                        { key: 'revokedAt', label: 'Ended', wrap: true, secondary: true, render: (h) => fmtDate(h.revokedAt) },
                      ]} />
                    </>
                  )}
                </details>
              </section>
            </>
          );
        }}
      </Async>

      <Async state={jobs}>
        {(list) => list.length > 0 && (
          <section className="card gap-t-lg">
            <h2 className="gap-b-xs">Pending document key updates</h2>
            <p className="muted-note gap-b-md">
              {pendingFolderCount} treatment {pendingFolderCount === 1 ? 'folder' : 'folders'} awaiting a key update where you are an Owner or Editor. <Link to="/security/rotation-audit">View full rotation log</Link>
            </p>
            <Table
              caption="Pending key rotation jobs"
              compact
              rows={list}
              columns={[
                { key: 'folder', label: 'Folder', width: '28%', wrap: true },
                { key: 'reasonLabel', label: 'Reason', width: '20%', wrap: true, secondary: true },
                { key: 'p', label: 'Progress', width: '16%', secondary: true, wrap: true, render: (j) => <Progress done={j.done} total={j.total} label={`Rotation progress for ${j.folder}`} /> },
                { key: 's', label: 'Status', width: '16%', wrap: true, render: (j) => <StatusBadge status={j.status} /> },
                { key: 'a', label: 'Action', width: '20%', wrap: true, render: (j) => <Button size="sm" to={`/security/rotation-audit?update=${encodeURIComponent(j.id)}`}>View update</Button> },
              ]}
            />
          </section>
        )}
      </Async>

      <section className="card gap-t-lg">
        <div className="card-head-row gap-b-md">
          <h2 className="heading-icon">
            <Icon name="laptop" size={18} />
            <span>Registered devices</span>
          </h2>
          {devices.data?.supported && (
            <Button onClick={registerDevice}>
              <Icon name="plus" size={15} />
              <span>Register this device</span>
            </Button>
          )}
        </div>
        <Async state={devices}>
          {(d) => (!d.supported ? (
            <Notice>Device registration is unavailable for this hospital. You can still set up this browser and open encrypted files.</Notice>
          ) : (
            <Table
              caption="Registered devices"
              compact
              rows={d.rows}
              empty="No devices registered yet."
              columns={[
                {
                  key: 'name',
                  label: 'Device',
                  width: '42%',
                  wrap: true,
                  render: (item) => (
                    <>
                      {item.id === localStorage.getItem(DEVICE_KEY) ? <><b>This device</b> · {item.name}</> : item.name}
                      {item.lastActiveAt && <span className="tbl-subline tbl-mobile-only">Last active {fmtDate(item.lastActiveAt)}</span>}
                    </>
                  ),
                },
                { key: 'lastActiveAt', label: 'Last active', width: '24%', wrap: true, secondary: true, render: (item) => <span className="tabular">{fmtDate(item.lastActiveAt)}</span> },
                { key: 'status', label: 'Status', width: '16%', wrap: true, render: (item) => <StatusBadge status={item.status} /> },
                {
                  key: 'a',
                  label: 'Action',
                  width: '18%',
                  wrap: true,
                  render: (item) => (
                    <button type="button" className="linkbtn danger" onClick={() => { setRevokeError(''); setRevokeTarget(item); }}>Revoke</button>
                  ),
                },
              ]}
            />
          ))}
        </Async>
      </section>

      {setup && <SetupKeys userId={user.id} resuming={resumingSetup} onClose={() => { setSetup(false); keys.reload(); }} onDone={() => { setSetup(false); completeDeviceStep(); }} />}
      {manage && <ManageKey k={manage} onClose={() => setManage(null)} onChanged={completeDeviceStep} logout={logout} />}
      {revokeTarget && (
        <Modal
          title="Revoke registered device?"
          lead={`“${revokeTarget.name}” will be signed out immediately. Private keys already stored in that browser cannot be wiped remotely; report a key compromise if the device is lost.`}
          busy={revoking}
          onClose={() => setRevokeTarget(null)}
        >
          {revokeError && <Notice tone="danger">{revokeError}</Notice>}
          <div className="form-actions">
            <Button onClick={() => setRevokeTarget(null)} disabled={revoking}>Cancel</Button>
            <Button variant="danger solid" disabled={revoking} onClick={confirmRevokeDevice}>
              {revoking ? 'Revoking…' : 'Confirm revoke'}
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}

function SetupKeys({ userId, resuming, onClose, onDone }) {
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [step, setStep] = useState('');
  const [err, setErr] = useState('');
  const canSubmit = resuming ? !!pass : pass.length >= 12 && pass === again;

  async function go(e) {
    e.preventDefault();
    if (step || !canSubmit) return;
    const isActive = captureRoute();
    setErr('');
    if (!(await reauth(isActive)) || !isActive()) return;
    setStep('Checking existing keys…');
    try {
      await setupKeys(userId, pass, (value) => { if (isActive()) setStep(value); }, isActive);
      if (!isActive()) return;
      toast('Encryption and signing keys created and activated.');
      onDone();
    } catch (x) {
      if (isActive()) {
        setErr(x.message);
        setStep('');
      }
    }
  }

  return (
    <Modal
      title={resuming ? 'Finish setting up this device' : 'Set up this device'}
      lead={resuming
        ? 'Enter the recovery passphrase you chose for your first key, then confirm your hospital account password.'
        : 'Choose a recovery passphrase for this browser’s key backups. Next, you’ll confirm your hospital account password.'}
      busy={!!step}
      onClose={onClose}
    >
      <form onSubmit={go}>
        <Field label="Recovery passphrase" htmlFor="sp" help={resuming ? undefined : 'Use at least 12 characters. This is separate from your hospital password. Save it securely, because MedShare cannot reset it.'}>
          <div className="input-wrap">
            <input
              id="sp"
              className="input"
              type={showPass ? 'text' : 'password'}
              autoComplete={resuming ? 'current-password' : 'new-password'}
              autoFocus
              value={pass}
              readOnly={!!step}
              onChange={(e) => setPass(e.target.value)}
            />
            <button type="button" className="input-toggle" aria-label={showPass ? 'Hide passphrase' : 'Show passphrase'} onClick={() => setShowPass((s) => !s)}>
              <Icon name={showPass ? 'eye-off' : 'eye'} size={17} />
            </button>
          </div>
        </Field>
        {!resuming && (
          <Field label="Confirm recovery passphrase" htmlFor="sp2" error={again && pass !== again ? 'Passphrases do not match.' : ''}>
            <input id="sp2" className="input" type={showPass ? 'text' : 'password'} autoComplete="new-password" value={again} readOnly={!!step} onChange={(e) => setAgain(e.target.value)} />
          </Field>
        )}
        {err && <Notice tone="danger">{err}</Notice>}
        {step && <div className="step-bar" role="status" aria-live="polite"><span className="spinner" /><span>{step}</span></div>}
        <div className="form-actions">
          <Button onClick={onClose} disabled={!!step}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={!!step || !canSubmit}>
            <Icon name="key" size={15} />
            <span>{step ? 'Setting up…' : 'Continue to confirmation'}</span>
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function ManageKey({ k, onClose, onChanged, logout }) {
  const { user } = useAuth();
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const [pass, setPass] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [busy, setBusy] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');

  const run = (name, fn, ok, close = true) => async () => {
    const isActive = captureRoute();
    if (busy) return;
    setBusy(name);
    setError('');
    try {
      if (!(await reauth(isActive)) || !isActive()) return;
      await fn(isActive);
      if (!isActive()) return;
      toast(ok);
      onChanged();
      if (close) onClose();
    } catch (e) {
      if (isActive()) setError(name === 'compromise' && e?.status === 404
        ? 'Key compromise reporting is unavailable for this hospital.'
        : e?.message || (name === 'compromise' ? 'Couldn’t revoke this key. Try again.' : 'Couldn’t restore this key. Try again.'));
    } finally {
      if (isActive()) setBusy('');
    }
  };

  const restore = run('restore', (isActive) => restoreKey(user.id, k, pass, isActive), 'Private key restored on this device.');
  const compromise = run('compromise', async (isActive) => {
    await api.reportKeyCompromise(k.id, { reason: 'USER_REPORTED' }, { isActive });
    if (isActive()) {
      toast('Key compromise reported. Sign in again to generate new keys.');
      await logout();
    }
  }, 'Key compromise reported. Sign in again to generate new keys.', false);

  return (
    <Modal
      title={`${k.onDevice ? 'Manage backup' : 'Restore access'} · ${KEY_PURPOSE[k.purpose]}`}
      lead="Use the recovery passphrase you saved during setup. Next, you’ll confirm your hospital account password."
      busy={!!busy}
      onClose={onClose}
    >
      {k.onDevice
        ? <Notice tone="ok">This key is ready on this device.</Notice>
        : <Notice tone="warn">Restore this key from its encrypted backup.</Notice>}

      <Field label="Recovery passphrase" htmlFor="bp" help="Use your saved passphrase. MedShare cannot reset it.">
        <div className="input-wrap">
          <input
            id="bp"
            className="input"
            type={showPass ? 'text' : 'password'}
            autoComplete="current-password"
            autoFocus={!k.onDevice}
            value={pass}
            readOnly={!!busy}
            onChange={(e) => setPass(e.target.value)}
          />
          <button type="button" className="input-toggle" aria-label={showPass ? 'Hide passphrase' : 'Show passphrase'} onClick={() => setShowPass((s) => !s)}>
            <Icon name={showPass ? 'eye-off' : 'eye'} size={17} />
          </button>
        </div>
      </Field>
      <Button variant="primary" disabled={!pass || !!busy} onClick={restore}>
        <Icon name="key" size={15} />
        <span>{busy === 'restore' ? 'Decrypting backup…' : 'Restore key on this device'}</span>
      </Button>

      <div className="divider" />
      <h3 className="gap-b-xs">Suspect key exposure?</h3>
      {USE_MOCK ? (
        <>
          <p className="muted-note gap-b-sm">
            Reporting a compromise revokes this key, ends active sessions, and queues re-encryption for affected folders.
          </p>
          {confirm ? (
            <Button variant="danger solid" disabled={!!busy} onClick={compromise}>
              {busy === 'compromise' ? 'Reporting…' : 'Yes, report key compromised'}
            </Button>
          ) : (
            <Button variant="danger" onClick={() => setConfirm(true)}>
              <Icon name="shield-alert" size={15} />
              <span>Report key compromise</span>
            </Button>
          )}
        </>
      ) : (
        <p className="muted-note">
          Self-service key compromise reporting is pending backend rollout. If you suspect device loss or key exposure, contact your Hospital Administrator immediately to disable your account and revoke active sessions.
        </p>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="form-actions form-actions--tight">
        <Button disabled={!!busy} onClick={onClose}>Close</Button>
      </div>
    </Modal>
  );
}
