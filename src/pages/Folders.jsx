import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { USE_MOCK } from '../api/client';
import { nFolder } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { Async, Button, Field, Modal, Notice, PageHeader, RoleBadge, SearchInput, Table } from '../components/ui';
import { getDeviceAccess, SECURITY_ACTION } from '../components/deviceAccess';
import { Icon } from '../components/Icons';
import { useToast } from '../components/Providers';
import { signInitialFolderPolicy } from '../crypto';
import { signBackendInitialFolderPolicy } from '../services/backend-crypto';
import { activeKey, loadKeys, loadSigner } from '../services/vault';
import { fmtDate } from '../utils/format';
import { useAsync } from '../utils/hooks';

export default function Folders({ pickFor }) {
  const { user } = useAuth();
  const nav = useNavigate();
  const location = useLocation();
  const canCreate = !pickFor && !user.isAdmin;
  const device = useAsync(() => canCreate ? getDeviceAccess(user.id) : Promise.resolve(null), [canCreate, user.id]);
  const ready = device.data === 'READY';
  const openFromDashboard = location.state?.create === true;

  useEffect(() => {
    if (!openFromDashboard || !ready || !canCreate) return;
    setCreating(true);
    nav(location.pathname + location.search + location.hash, { replace: true, state: null });
  }, [openFromDashboard, ready, canCreate, location.pathname, location.search, location.hash, nav]);

  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(false);
  // Keep search text in React state (NEVER in URL query params so patientRef / episode codes do not leak into history).
  const [query, setQuery] = useState('');
  const roleFilter = params.get('role') || 'ALL';
  const st = useAsync(() => api.listFolders().then((l) => l.map(nFolder)), []);

  function updateRoleParam(val) {
    const next = new URLSearchParams(params);
    next.delete('q'); // Strip any legacy bookmark query param to avoid leaking search terms in URL.
    if (!val || val === 'ALL') next.delete('role');
    else next.set('role', val);
    setParams(next, { replace: true });
  }

  const filtered = useMemo(() => {
    const rows = st.data ?? [];
    const q = query.trim().toLowerCase();
    return rows.filter((f) => {
      if (roleFilter !== 'ALL' && f.role !== roleFilter) return false;
      if (!q) return true;
      return [f.name, f.code, f.treatmentRef, f.patientRef, f.ownerName]
        .some((v) => String(v || '').toLowerCase().includes(q));
    });
  }, [st.data, query, roleFilter]);

  const targetPath = (f) => (pickFor === 'members' ? `/folders/${f.id}/members` : `/folders/${f.id}`);
  const go = (f) => nav(targetPath(f));
  const hasFilters = Boolean(query.trim() || roleFilter !== 'ALL');

  return (
    <>
      <PageHeader
        title={pickFor === 'members' ? 'Folder members' : 'Treatment folders'}
        sub={pickFor === 'members'
          ? 'Choose a treatment folder to review or update member access.'
          : 'Encrypted patient episode folders shared with your hospital account.'}
      >
        {canCreate && ready && (
          <Button variant="primary" onClick={() => setCreating(true)}>
            <Icon name="plus" size={16} />
            <span>Create treatment folder</span>
          </Button>
        )}
      </PageHeader>

      {canCreate && device.loading && !device.data && <p className="muted-note" role="status">Checking this device for folder creation…</p>}
      {canCreate && SECURITY_ACTION[device.data] && (
        <Notice tone="warn" action={device.data === 'UNAVAILABLE'
          ? <Button onClick={device.reload} disabled={device.loading}>Check again</Button>
          : <Button to="/security" state={{ returnTo: '/folders' }}>{SECURITY_ACTION[device.data]}</Button>}>
          {device.data === 'UNAVAILABLE' ? 'MedShare couldn’t check this device.' : 'To create a treatment folder, first prepare this device.'}
        </Notice>
      )}

      {user.isAdmin && !pickFor && (
        <Notice>Hospital Administrator accounts cannot create or modify clinical treatment folders.</Notice>
      )}

      <div className="toolbar">
        <SearchInput value={query} onChange={setQuery} placeholder="Filter by folder name, ID, or episode ref…" ariaLabel="Filter treatment folders" />
        <select className="select" aria-label="Filter by folder role" value={roleFilter} onChange={(e) => updateRoleParam(e.target.value)}>
          <option value="ALL">All folder roles</option>
          <option value="OWNER">Owner</option>
          <option value="EDITOR">Editor</option>
          <option value="VIEWER">Viewer</option>
        </select>
        {hasFilters && (
          <Button size="sm" onClick={() => { setQuery(''); updateRoleParam('ALL'); }}>Clear filters</Button>
        )}
      </div>

      <Async state={st}>
        {(allRows) => (
          <>
            <Table
              caption="Treatment folders"
              compact
              rows={filtered}
              onRowClick={go}
              empty={hasFilters
                ? { title: 'No matching treatment folders', action: <Button onClick={() => { setQuery(''); updateRoleParam('ALL'); }}>Clear filters</Button> }
                : {
                  title: 'No treatment folders yet',
                  description: 'Folders shared with your account will appear here.',
                  action: canCreate && ready && <Button onClick={() => setCreating(true)}>Create treatment folder</Button>,
                }}
              columns={[
                {
                  key: 'name',
                  label: 'Folder name / ID',
                  width: '34%',
                  wrap: true,
                  stop: true,
                  render: (f) => (
                    <Link className="tbl-link" to={targetPath(f)}>
                      {f.name}
                      <span className="tbl-subline mono">{f.code}{f.treatmentRef ? ` · ${f.treatmentRef}` : ''}</span>
                    </Link>
                  ),
                },
                { key: 'treatmentRef', label: 'Care episode', secondary: true, width: '16%', wrap: true, render: (f) => <span className="mono">{f.treatmentRef || '—'}</span> },
                { key: 'ownerName', label: 'Owner', secondary: true, width: '18%', wrap: true },
                { key: 'role', label: 'Your role', wrap: true, width: '14%', render: (f) => <RoleBadge role={f.role} /> },
                { key: 'updatedAt', label: 'Last updated', wrap: true, width: '18%', render: (f) => <span className="tabular">{fmtDate(f.updatedAt)}</span> },
              ]}
            />
            {allRows.length > 0 && (
              <p className="tbl-foot tabular">
                Showing {filtered.length} of {allRows.length} accessible folder{allRows.length === 1 ? '' : 's'}.
              </p>
            )}
          </>
        )}
      </Async>

      {creating && (
        <CreateFolder
          onClose={() => setCreating(false)}
          onCreated={(id) => { setCreating(false); nav(`/folders/${id}`); }}
        />
      )}
    </>
  );
}

function CreateFolder({ onClose, onCreated }) {
  const { user } = useAuth();
  const toast = useToast();
  const [f, setF] = useState({ name: '', patientRef: '', treatmentReference: '', description: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      const folderId = crypto.randomUUID();
      const keys = await loadKeys();
      const signer = await loadSigner(user.id, keys);
      const enc = activeKey(keys, 'ENC');
      if (!enc) throw new Error('Set up your encryption and signing keys in Security & keys first.');

      const name = f.name.trim();
      const patientRef = f.patientRef.trim();
      const treatmentReference = f.treatmentReference.trim();

      if (USE_MOCK) {
        const policy = { policyVersion: '1', members: [{ userId: user.id, role: 'OWNER', encryptionKeyId: enc.id }] };
        const signedInitialPolicy = await signInitialFolderPolicy({ folderId, policy, signer });
        await api.createFolder({
          folderId,
          name,
          patientRef: patientRef || undefined,
          treatmentRef: treatmentReference || undefined,
          description: f.description.trim() || undefined,
          signedInitialPolicy,
        });
      } else {
        const signedPolicy = await signBackendInitialFolderPolicy({
          folder: { folderId, name, patientRef, treatmentReference },
          ownerId: user.id,
          signer,
        });
        await api.createFolder({ folderId, name, patientRef, treatmentReference, signedPolicy });
      }
      toast('Treatment folder created.');
      onCreated(folderId);
    } catch (x) {
      setErr(x.message);
      setBusy(false);
    }
  }

  const canSubmit = f.name.trim() && (USE_MOCK || (f.patientRef.trim() && f.treatmentReference.trim()));

  return (
    <Modal
      title="Create treatment folder"
      lead="You’ll be the folder owner. The server uses the folder name and codes for routing. Use hospital identifiers and keep patient names out of these fields."
      busy={busy}
      onClose={onClose}
    >
      <form onSubmit={submit}>
        <Field label="Folder name" htmlFor="fn">
          <input id="fn" className="input" required autoFocus placeholder="e.g. Cardiology follow-up" value={f.name} onChange={set('name')} />
        </Field>
        <div className="grid2 grid2--tight">
          <Field label={USE_MOCK ? "Patient code (optional)" : "Patient code (required)"} htmlFor="pr" help="Use your hospital’s patient code.">
            <input id="pr" className="input" required={!USE_MOCK} placeholder="e.g. PAT-2026-041" value={f.patientRef} onChange={set('patientRef')} />
          </Field>
          <Field label={USE_MOCK ? "Care episode code (optional)" : "Care episode code (required)"} htmlFor="tr" help="Use the code for this episode of care.">
            <input id="tr" className="input" required={!USE_MOCK} placeholder="e.g. EP-00481" value={f.treatmentReference} onChange={set('treatmentReference')} />
          </Field>
        </div>
        {USE_MOCK && (
          <Field label="Description (optional)" htmlFor="fd">
            <textarea id="fd" className="textarea" value={f.description} onChange={set('description')} />
          </Field>
        )}
        {err && <Notice tone="danger">{err}</Notice>}
        <div className="form-actions">
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || !canSubmit}>
            <Icon name="shield" size={15} />
            <span>{busy ? 'Creating folder…' : 'Create treatment folder'}</span>
          </Button>
        </div>
      </form>
    </Modal>
  );
}
