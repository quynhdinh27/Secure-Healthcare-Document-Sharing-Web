import { useState } from 'react';
import { api } from '../api/endpoints';
import { USE_MOCK } from '../api/client';
import { nDevice } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { Async, Badge, Button, Field, Modal, Notice, PageHeader, StatusBadge, Table } from '../components/ui';
import DocumentRecovery from '../components/DocumentRecovery';
import ProfileCard from '../components/ProfileCard';
import { Icon } from '../components/Icons';
import { useReauth, useRouteGuard, useToast } from '../components/Providers';
import { PASSPHRASE_BACKUP } from '../crypto/keys/backup';
import { keyOverview } from '../services/vault';
import { fmtDate } from '../utils/format';
import { useAsync } from '../utils/hooks';

const DEVICE_SESSION_ENDED = 'Your session ended. Sign in again to continue.';
const DEVICE_REVOKED = 'This workstation was signed out. Sign in again to continue.';
const COMPROMISE_REPORTED = 'Workstation access was revoked and sessions were closed. Sign in again to reactivate access.';

export default function Account() {
  const { user } = useAuth();
  if (!user.isAdmin) return <AccountDevices />;
  // Administrators hold no document keys, so they only manage their sign-in.
  return (
    <>
      <PageHeader title="Account" />
      <ProfileCard />
    </>
  );
}

function AccountDevices() {
  const { user, endSession } = useAuth();
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();

  const [registering, setRegistering] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState('');
  const [reportingLost, setReportingLost] = useState(false);

  const devices = useAsync(() => api.listDevices().then((rows) => rows.map(nDevice)), [user.id]);
  const keys = useAsync(() => keyOverview(user.id), [user.id]);
  const activeKeys = [keys.data?.ENC, keys.data?.SIGN].filter((k) => k?.status === 'ACTIVE');
  const activeEncKey = activeKeys.find((k) => k.purpose === 'ENC') ?? null;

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
      toast('Workstation signed out.');
      setRevokeTarget(null);
      devices.reload();
    } catch (e) {
      if (isActive()) setRevokeError(e?.message || 'Could not remove workstation.');
    } finally {
      if (isActive()) setRevoking(false);
    }
  }

  return (
    <>
      <PageHeader title="Account & workstations" />

      <Async state={keys}>
        {(overview) => <DocumentRecovery key={user.id} userId={user.id} overview={overview} reload={keys.reload} />}
      </Async>

      <ProfileCard backupUsesPassword={activeKeys.length > 0 && !activeKeys.some((k) => k.backupFormat === PASSPHRASE_BACKUP)} />

      <section className="worklist-panel gap-t-lg" aria-label="Registered workstations">
        <div className="worklist-bar worklist-bar--between">
          <h2 className="worklist-title">Registered workstations</h2>
          {devices.data && (
            <Button size="sm" onClick={() => setRegistering(true)}>
              <Icon name="plus" size={14} />
              <span>{devices.data.some((d) => d.isCurrent) ? 'Rename workstation' : 'Register workstation'}</span>
            </Button>
          )}
        </div>
        <Async state={devices}>
          {(rows) => (
            <Table
              caption="Registered workstations"
              compact
              rows={rows}
              empty="No workstations registered."
              columns={[
                {
                  key: 'name',
                  label: 'Workstation',
                  width: '40%',
                  wrap: true,
                  render: (item) => (
                    <span className="inline-status">
                      <strong>{item.name}</strong>
                      {item.isCurrent && <Badge tone="ok">Current</Badge>}
                    </span>
                  ),
                },
                { key: 'lastActiveAt', label: 'Last active', width: '20%', render: (item) => <span className="tabular">{fmtDate(item.lastActiveAt)}</span> },
                { key: 'createdAt', label: 'Registered', width: '16%', secondary: true, render: (item) => <span className="tabular">{fmtDate(item.createdAt)}</span> },
                { key: 'status', label: 'Status', width: '12%', render: (item) => <StatusBadge status={item.status} /> },
                {
                  key: 'a',
                  label: 'Action',
                  width: '12%',
                  render: (item) => (
                    <button type="button" className="linkbtn danger" onClick={() => { setRevokeError(''); setRevokeTarget(item); }}>Remove</button>
                  ),
                },
              ]}
            />
          )}
        </Async>
      </section>

      {activeEncKey && (
        <section className="card account-danger gap-t-lg">
          <div className="card-head-row">
            <div>
              <h2>Lost or compromised workstation</h2>
              <p className="muted-note">Close all active sessions immediately if a workstation was left unattended or lost.</p>
            </div>
            <Button variant="danger" size="sm" onClick={() => setReportingLost(true)}>
              Report compromised workstation
            </Button>
          </div>
        </section>
      )}

      {registering && (
        <RegisterBrowser
          current={devices.data?.find((d) => d.isCurrent)}
          onClose={() => setRegistering(false)}
          onDone={() => { setRegistering(false); devices.reload(); toast('Workstation saved.'); }}
        />
      )}

      {revokeTarget && (
        <Modal
          title="Remove workstation?"
          lead={`All active sessions on “${revokeTarget.name}” will be closed.`}
          busy={revoking}
          onClose={() => setRevokeTarget(null)}
        >
          {revokeError && <Notice tone="danger">{revokeError}</Notice>}
          <div className="form-actions">
            <Button onClick={() => setRevokeTarget(null)} disabled={revoking}>Cancel</Button>
            <Button variant="danger solid" disabled={revoking} onClick={confirmRevokeDevice}>
              {revoking ? 'Removing…' : 'Remove workstation'}
            </Button>
          </div>
        </Modal>
      )}

      {reportingLost && activeEncKey && (
        <ReportLostDeviceModal
          keyInfo={activeEncKey}
          onClose={() => setReportingLost(false)}
          onDone={() => endSession(COMPROMISE_REPORTED)}
        />
      )}
    </>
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
    <Modal title={current ? 'Rename workstation' : 'Register workstation'} busy={busy} onClose={onClose}>
      <form onSubmit={register}>
        <Field label="Workstation name" htmlFor="browser-name">
          <input id="browser-name" className="input" autoFocus required maxLength={120} readOnly={busy} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Cardiology Ward 4B" />
        </Field>
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="form-actions">
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || !name.trim()}>{busy ? 'Saving…' : 'Save'}</Button>
        </div>
      </form>
    </Modal>
  );
}

function ReportLostDeviceModal({ keyInfo, onClose, onDone }) {
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function confirm() {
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
    <Modal
      title="Report compromised workstation?"
      lead="This closes all active sessions and invalidates access from the compromised workstation. Sign in again afterward to resume work."
      busy={busy}
      onClose={onClose}
    >
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="form-actions">
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="danger solid" disabled={busy} onClick={confirm}>
          {busy ? 'Revoking…' : 'Confirm report'}
        </Button>
      </div>
    </Modal>
  );
}
