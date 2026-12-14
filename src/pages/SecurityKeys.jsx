import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api } from '../api/endpoints';
import { USE_MOCK } from '../api/client';
import { nDevice, nRotation } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { securityReturn } from '../components/deviceAccess';
import { Async, Badge, Button, Field, Modal, Notice, PageHeader, Progress, StatusBadge, Table } from '../components/ui';
import { Icon } from '../components/Icons';
import { useReauth, useRouteGuard, useToast } from '../components/Providers';
import { listActiveRotations } from '../services/rotation';
import { keyOverview, restoreKey, setupKeys } from '../services/vault';
import { KEY_PURPOSE } from '../utils/constants';
import { ellipsisId, fmtDate } from '../utils/format';
import { useAsync } from '../utils/hooks';

const PURPOSE_TEXT = {
  ENC: 'RSA-OAEP-3072 · Unwraps document encryption keys on this device',
  SIGN: 'ECDSA P-256 · Signs document manifests and folder policies',
};
const canReport = (key) => ['ACTIVE', 'RETIRED'].includes(key?.status) && !key.revokedAt;
const DEVICE_SESSION_ENDED = 'Your session ended during device revocation. Sign in again to continue.';
const DEVICE_REVOKED = 'This browser was revoked and its session was closed. Sign in again to continue.';
const COMPROMISE_REPORTED = 'The key was marked compromised and your sessions were closed. Sign in again to set up replacement keys.';

export default function SecurityKeys() {
  const { user, endSession } = useAuth();
  const { state } = useLocation();
  const returnTo = securityReturn(state);
  const returnState = state?.hisHandoff && returnTo.split('?', 1)[0] === '/folders' ? { hisHandoff: state.hisHandoff } : undefined;
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const [setup, setSetup] = useState(false);
  const [manage, setManage] = useState(null);
  const [registering, setRegistering] = useState(false);
  const [compromiseTarget, setCompromiseTarget] = useState(null);
  const [revokeTarget, setRevokeTarget] = useState(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState('');
  const nextActionRef = useRef(null);
  const focusNextRef = useRef(false);

  const keys = useAsync(() => keyOverview(user.id), [user.id]);
  const resumingSetup = [keys.data?.ENC, keys.data?.SIGN].filter((key) => key?.status === 'ACTIVE').length === 1;
  const jobs = useAsync(async () => (await listActiveRotations()).map(nRotation), [user.id]);
  const pendingFolderCount = new Set(jobs.data?.map((job) => job.folderId)).size;

  const devices = useAsync(() => api.listDevices().then((rows) => rows.map(nDevice)), [user.id]);

  async function confirmRevokeDevice() {
    if (!revokeTarget || revoking) return;
    const isActive = captureRoute();
    setRevokeError('');
    setRevoking(true);
    try {
      if ((!USE_MOCK && !(await reauth(isActive))) || !isActive()) return;
      const result = await api.revokeDevice(revokeTarget.id, { isActive, sessionEndedMessage: DEVICE_SESSION_ENDED });
      if (!isActive()) return;
      if (result?.currentSessionRevoked) {
        endSession(DEVICE_REVOKED);
        return;
      }
      toast('Device revoked. Its linked sessions were closed.');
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
          const replaced = k.history.some((h) => ['REVOKED', 'COMPROMISED'].includes(h.status));
          return (
            <>
              <section className="card access-card" ref={nextActionRef} aria-labelledby="browser-access">
                <h2 id="browser-access">Access on this browser</h2>
                {keys.loading ? (
                  <p className="muted-note" role="status">Checking device access…</p>
                ) : bothActive && !missingLocal ? (
                  <Notice tone="ok" action={<Button variant="primary" to={returnTo} state={returnState}>{returnState ? 'Continue HIS episode handoff' : returnTo === '/folders' ? 'Continue to treatment folders' : 'Return to your record'}</Button>}>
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
              </section>
              <section aria-labelledby="device-access">
                <h2 id="device-access" className="section-title">Device access</h2>
                <dl className="kv-list">
                  {['ENC', 'SIGN'].map((purpose) => {
                    const key = k[purpose];
                    return (
                      <div className="kv" key={purpose}>
                        <dt>{purpose === 'ENC' ? 'Open files' : 'Sign changes'}</dt>
                        <dd>{key?.status === 'ACTIVE' ? key.onDevice ? 'Ready on this device' : 'Restore required' : 'Setup required'}
                          {canReport(key) && <Button size="sm" variant="danger" aria-label={`Report key compromise for ${purpose === 'ENC' ? 'encryption' : 'signing'} key`} onClick={() => setCompromiseTarget(key)}>Report key compromise</Button>}
                          {key?.status === 'ACTIVE' && key.onDevice && <Button size="sm" onClick={() => setManage(key)}>Manage {purpose === 'ENC' ? 'encryption' : 'signing'} backup</Button>}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
                <details className="technical">
                  <summary>Technical details</summary>
                  <p>Private keys stay in this tab until you sign out, reload or close it. Recovery backups are encrypted using a key derived with Argon2id.</p>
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
                        { key: 'action', label: 'Action', wrap: true, render: (h) => canReport(h)
                          ? <Button size="sm" variant="danger" onClick={() => setCompromiseTarget(h)}>Report key compromise</Button> : '—' },
                      ]} />
                    </>
                  )}
                </details>
              </section>
            </>
          );
        }}
      </Async>

      {keys.data?.history.some((key) => key.neededForRotation) && (
        <section className="card gap-t-lg" aria-labelledby="rotation-source-keys">
          <h2 className="gap-b-xs" id="rotation-source-keys">Rotation source keys</h2>
          <p className="muted-note gap-b-md">These old encryption keys open source versions during a pending key update. MedShare removes temporary copies from this browser after the updates that need them finish.</p>
          <ul className="kv-list">
            {keys.data.history.filter((key) => key.neededForRotation).map((key) => (
              <li className="kv" key={key.id}>
                <span><span className="mono" title={key.id}>{ellipsisId(key.id)}</span> <StatusBadge status={key.status} /></span>
                {key.onDevice ? <span>Ready for rotation</span> : (
                  <Button size="sm" onClick={() => setManage(key)}>Restore source key</Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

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
          {devices.data && (
            <Button onClick={() => setRegistering(true)}>
              <Icon name="plus" size={15} />
              <span>{devices.data.some((d) => d.isCurrent) ? 'Rename this browser' : 'Register this browser'}</span>
            </Button>
          )}
        </div>
        <Async state={devices}>
          {(rows) => (
            <Table
              caption="Registered devices"
              compact
              rows={rows}
              empty="No devices registered yet."
              columns={[
                {
                  key: 'name',
                  label: 'Device',
                  width: '37%',
                  wrap: true,
                  render: (item) => (
                    <>
                      <strong>{item.name}</strong> {item.isCurrent && <Badge tone="ok">This browser</Badge>}
                      {item.lastActiveAt && <span className="tbl-subline tbl-mobile-only">Last active {fmtDate(item.lastActiveAt)}</span>}
                    </>
                  ),
                },
                { key: 'lastActiveAt', label: 'Last active', width: '18%', wrap: true, secondary: true, render: (item) => <span className="tabular">{fmtDate(item.lastActiveAt)}</span> },
                { key: 'createdAt', label: 'Registered', width: '15%', secondary: true, wrap: true, render: (item) => fmtDate(item.createdAt) },
                { key: 'status', label: 'Status', width: '13%', wrap: true, render: (item) => <StatusBadge status={item.status} /> },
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
          )}
        </Async>
      </section>

      {setup && <SetupKeys userId={user.id} resuming={resumingSetup} onClose={() => { setSetup(false); keys.reload(); }} onDone={() => { setSetup(false); completeDeviceStep(); }} />}
      {manage && <ManageKey k={manage} onClose={() => setManage(null)} onChanged={completeDeviceStep} />}
      {registering && <RegisterBrowser
        current={devices.data?.find((d) => d.isCurrent)}
        onClose={() => setRegistering(false)}
        onDone={() => { setRegistering(false); devices.reload(); toast('Browser registration saved.'); }}
      />}
      {compromiseTarget && <ReportCompromise
        keyInfo={compromiseTarget}
        onClose={() => setCompromiseTarget(null)}
        onDone={() => endSession(COMPROMISE_REPORTED)}
      />}
      {revokeTarget && (
        <Modal
          title="Revoke registered device?"
          lead={`All sessions linked to “${revokeTarget.name}” will close. If a private key on that device may be exposed, use Report key compromise to revoke the key.`}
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
  const canSubmit = resuming ? !!pass : pass.trim().length >= 16 && pass.length <= 256 && pass === again;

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
        <Field label="Recovery passphrase" htmlFor="sp" help={resuming ? undefined : 'Use 16–256 characters. This is separate from your hospital password. Save it securely, because MedShare cannot reset it.'}>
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

function RegisterBrowser({ current, onClose, onDone }) {
  const captureRoute = useRouteGuard();
  const [name, setName] = useState(current?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function register(event) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    const isActive = captureRoute();
    setBusy(true);
    setError('');
    try {
      await api.registerDevice({ name: name.trim() }, { isActive });
      if (isActive()) onDone();
    } catch (e) {
      if (isActive()) setError(e.message);
    } finally {
      if (isActive()) setBusy(false);
    }
  }

  return (
    <Modal title={current ? 'Rename this browser' : 'Register this browser'}
      lead="Use a name you’ll recognize when reviewing your hospital sessions." busy={busy} onClose={onClose}>
      <form onSubmit={register}>
        <Field label="Browser name" htmlFor="browser-name">
          <input id="browser-name" className="input" autoFocus required maxLength={120} readOnly={busy}
            value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Cardiology workstation" />
        </Field>
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="form-actions">
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || !name.trim()}>{busy ? 'Saving…' : 'Save browser'}</Button>
        </div>
      </form>
    </Modal>
  );
}

function ReportCompromise({ keyInfo, onClose, onDone }) {
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function report() {
    if (busy) return;
    const isActive = captureRoute();
    setBusy(true);
    setError('');
    try {
      if (!(await reauth(isActive)) || !isActive()) return;
      const result = await api.reportKeyCompromise(keyInfo.id, undefined, { isActive });
      if (isActive()) onDone(result);
    } catch (e) {
      if (isActive()) setError(e.message);
    } finally {
      if (isActive()) setBusy(false);
    }
  }

  return (
    <Modal title="Report key compromise"
      lead="Reporting exposure revokes the key and closes your active hospital sessions." busy={busy} onClose={onClose}>
      <dl className="kv-list">
        <div className="kv"><dt>Key type</dt><dd>{KEY_PURPOSE[keyInfo.purpose]}</dd></div>
        <div className="kv"><dt>SHA-256 fingerprint</dt><dd className="mono">{keyInfo.fingerprint ?? 'Unavailable'}</dd></div>
      </dl>
      <p className="muted-note gap-t-md">{keyInfo.purpose === 'ENC'
        ? 'Affected folders will pause access while their care teams re-encrypt the stored versions.'
        : 'New signatures with this key will be blocked. Existing signatures remain available for verification.'}</p>
      {keyInfo.purpose === 'ENC' && (
        <Notice tone="warn">
          If you are the only folder member, keep the recovery passphrase for this key. After signing back in and setting up a replacement key,
          restore the old key in Security &amp; keys if this browser lacks it. MedShare uses that temporary copy to decrypt source versions for rotation
          and removes it after the updates that need it finish. Without the old key or its recoverable backup, those versions may be unreadable.
        </Notice>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="form-actions">
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="danger solid" disabled={busy} onClick={report}>{busy ? 'Reporting…' : 'Confirm compromise'}</Button>
      </div>
    </Modal>
  );
}

function ManageKey({ k, onClose, onChanged }) {
  const { user } = useAuth();
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const [pass, setPass] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const sourceOnly = k.neededForRotation && k.status !== 'ACTIVE';

  async function restore() {
    if (busy || !pass) return;
    const isActive = captureRoute();
    setBusy('restore');
    setError('');
    try {
      if (!(await reauth(isActive)) || !isActive()) return;
      await restoreKey(user.id, k, pass, isActive);
      if (!isActive()) return;
      toast(sourceOnly ? 'Source key restored for pending rotation.' : 'Private key restored on this device.');
      onChanged();
      onClose();
    } catch (e) {
      if (isActive()) setError(e.message);
    } finally {
      if (isActive()) setBusy('');
    }
  }

  return (
    <Modal
      title={sourceOnly ? 'Restore rotation source key' : `${k.onDevice ? 'Manage backup' : 'Restore access'} · ${KEY_PURPOSE[k.purpose]}`}
      lead={sourceOnly
        ? 'Enter the recovery passphrase for this old key, then confirm your hospital password. This copy is available to rotation only.'
        : 'Use the recovery passphrase you saved during setup. Next, you’ll confirm your hospital account password.'}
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

      {error && <Notice tone="danger">{error}</Notice>}
      <div className="form-actions form-actions--tight">
        <Button disabled={!!busy} onClick={onClose}>Close</Button>
      </div>
    </Modal>
  );
}
