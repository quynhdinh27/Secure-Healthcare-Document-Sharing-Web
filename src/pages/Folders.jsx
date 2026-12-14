import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { USE_MOCK } from '../api/client';
import { nFolder } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { useDeviceAccess } from '../components/DeviceAccessProvider';
import { readHisHandoff } from '../components/HospitalSuite';
import { Async, Button, Field, Modal, Notice, PageHeader, RoleBadge, Table } from '../components/ui';
import { filterFolders, FolderCards, FolderFilters } from '../components/FolderBrowser';
import { FolderRecents } from '../components/RecentDocuments';
import { Icon } from '../components/Icons';
import { useToast } from '../components/Providers';
import { signInitialFolderPolicy } from '../crypto';
import { signBackendInitialFolderPolicy } from '../services/backend-crypto';
import { activeKey, loadKeys, loadSigner } from '../services/vault';
import { FolderDeletionProgress } from '../components/FolderDeletionProgress';
import { fmtDate } from '../utils/format';
import { useAsync } from '../utils/hooks';

export function resolveHisHandoffView(folders, handoff) {
  if (!handoff) {
    return { candidates: [], matchedFolder: null, ambiguous: false, canCreate: false };
  }
  const allCandidates = (folders ?? []).filter((folder) => folder.treatmentRef === handoff.hisEpisode
    && (!folder.patientRef || folder.patientRef === handoff.hisPatient));
  const exactMatches = allCandidates.filter((folder) => folder.patientRef === handoff.hisPatient);
  const candidates = exactMatches.length > 1 ? exactMatches : allCandidates;
  const matchedFolder = exactMatches.length === 1 && allCandidates.length === 1 ? exactMatches[0] : null;
  const ambiguous = candidates.length > 0 && !matchedFolder;
  const canCreate = allCandidates.length === 0;
  return { candidates, matchedFolder, ambiguous, canCreate };
}

export default function Folders() {
  const { user } = useAuth();
  const { ensureDeviceAccess } = useDeviceAccess();
  const nav = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const [creating, setCreating] = useState(false);
  const [createPrefill, setCreatePrefill] = useState(null);
  const [query, setQuery] = useState('');
  const [grid, setGrid] = useState(true);
  const roleFilter = params.get('role') || 'ALL';
  const handoff = useMemo(() => readHisHandoff(params, location.state), [params, location.state]);

  const st = useAsync(() => api.listFolders().then((l) => l.map(nFolder)), [user.id]);

  const handoffView = useMemo(
    () => resolveHisHandoffView(st.data, handoff),
    [st.data, handoff],
  );

  useEffect(() => {
    if (handoffView.matchedFolder?.id) {
      nav(`/folders/${handoffView.matchedFolder.id}`, { replace: true });
    }
  }, [handoffView.matchedFolder?.id, nav]);

  useEffect(() => {
    if (location.state?.create !== true || user.isAdmin) return;
    nav(location.pathname + location.search + location.hash, { replace: true, state: null });
    ensureDeviceAccess().then((ok) => { if (ok) setCreating(true); });
  }, [location.state?.create, user.isAdmin, location.pathname, location.search, location.hash, nav, ensureDeviceAccess]);

  async function openCreateFolder(prefill = null) {
    if (await ensureDeviceAccess()) {
      setCreatePrefill(prefill);
      setCreating(true);
    }
  }

  function updateRoleParam(val) {
    const next = new URLSearchParams(params);
    next.delete('q');
    if (!val || val === 'ALL') next.delete('role');
    else next.set('role', val);
    nav({ pathname: location.pathname, search: next.toString() ? `?${next}` : '' }, {
      replace: true,
      state: location.state,
    });
  }

  function clearAllFilters() {
    setQuery('');
    const next = new URLSearchParams();
    nav({ pathname: location.pathname, search: next.toString() ? `?${next}` : '' }, { replace: true, state: null });
  }

  const baseRows = useMemo(() => {
    if (handoff && handoffView.ambiguous) return handoffView.candidates;
    return st.data ?? [];
  }, [st.data, handoff, handoffView]);

  const filtered = useMemo(() => filterFolders(baseRows, query, roleFilter), [baseRows, query, roleFilter]);
  const colors = useMemo(() => new Map(baseRows.map((f, i) => [f.id, i % 4])), [baseRows]);
  const hasFilters = Boolean(query.trim() || roleFilter !== 'ALL' || handoff);

  return (
    <>
      <PageHeader title="Treatment folders">
        {!user.isAdmin && (
          <Button variant="primary" onClick={() => openCreateFolder()}>
            <Icon name="plus" size={16} />
            <span>New folder</span>
          </Button>
        )}
      </PageHeader>

      <FolderDeletionProgress key={user.id} userId={user.id} />

      {handoff && !handoffView.matchedFolder && (
        <Notice
          tone="info"
          action={(
            <span className="row-actions">
              {handoffView.canCreate && !user.isAdmin && (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => openCreateFolder({
                    name: handoff.hisName || '',
                    patientRef: handoff.hisPatient || '',
                    treatmentReference: handoff.hisEpisode || '',
                  })}
                >
                  Create episode folder
                </Button>
              )}
              <Button size="sm" onClick={clearAllFilters}>Show all folders</Button>
            </span>
          )}
        >
          <span>
            Episode <strong className="mono">{handoff.hisEpisode}</strong>
            {handoff.hisPatient && <> · Patient <strong className="mono">{handoff.hisPatient}</strong></>}
            {handoffView.ambiguous ? ' — select the matching treatment folder below.' : ' — no folder exists for this episode yet.'}
          </span>
        </Notice>
      )}

      <section aria-label="Treatment folders worklist">
        {(baseRows.length > 0 || hasFilters) && (
          <FolderFilters rows={baseRows} query={query} onQuery={setQuery} role={roleFilter}
            onRole={updateRoleParam} onClear={hasFilters ? clearAllFilters : undefined}>
            <div className="mk-view-switch" role="group" aria-label="Folder view">
              {['Grid', 'Table'].map((label, i) => (
                <button key={label} type="button" aria-label={`${label} view`} title={`${label} view`}
                  aria-pressed={grid === (i === 0)} onClick={() => setGrid(i === 0)}>
                  <Icon name={i === 0 ? 'dashboard' : 'menu'} size={17} />
                </button>
              ))}
            </div>
          </FolderFilters>
        )}

        <Async state={st}>
          {(allRows) => grid && filtered.length ? (
            <>
              <FolderCards rows={filtered} colors={colors} />
              {!handoff && <FolderRecents folders={filtered} />}
            </>
          ) : (
            <div className="worklist-panel">
              <Table
                caption="Treatment folders"
                compact
                rows={filtered}
                onRowClick={(f) => nav(`/folders/${f.id}`)}
                empty={hasFilters
                  ? { title: 'No matching folders', action: <Button size="sm" onClick={clearAllFilters}>Clear filters</Button> }
                  : {
                    title: 'No treatment folders yet',
                    action: !user.isAdmin && <Button variant="primary" size="sm" onClick={() => openCreateFolder()}>New folder</Button>,
                  }}
                columns={[
                  {
                    key: 'name',
                    label: 'Treatment folder',
                    width: '32%',
                    wrap: true,
                    stop: true,
                    render: (f) => (
                      <Link className="tbl-link" to={`/folders/${f.id}`}>
                        <span>{f.name}</span>
                        <span className="tbl-subline mono">{f.code}</span>
                        <span className="tbl-subline tbl-mobile-only">
                          {[f.patientRef, f.treatmentRef].filter(Boolean).join(' · ') || '—'}
                          {f.memberCount != null ? ` · ${f.memberCount} member${f.memberCount === 1 ? '' : 's'}` : ''}
                        </span>
                      </Link>
                    ),
                  },
                  {
                    key: 'patientRef',
                    label: 'Patient / Episode',
                    secondary: true,
                    width: '20%',
                    wrap: true,
                    render: (f) => (
                      <>
                        <span className="mono">{f.patientRef || '—'}</span>
                        {f.treatmentRef && <span className="tbl-subline mono">{f.treatmentRef}</span>}
                      </>
                    ),
                  },
                  {
                    key: 'ownerName',
                    label: 'Folder owner',
                    secondary: true,
                    width: '16%',
                    wrap: true,
                    render: (f) => f.ownerName || '—',
                  },
                  {
                    key: 'memberCount',
                    label: 'Members',
                    secondary: true,
                    width: '10%',
                    render: (f) => (
                      <span className="member-count tabular">
                        <Icon name="users" size={14} />
                        <span>{f.memberCount ?? '—'}</span>
                      </span>
                    ),
                  },
                  { key: 'role', label: 'Your role', width: '10%', wrap: true, render: (f) => <RoleBadge role={f.role} /> },
                  { key: 'updatedAt', label: 'Updated', width: '12%', wrap: true, render: (f) => <span className="tabular">{fmtDate(f.updatedAt)}</span> },
                ]}
              />
              {allRows.length > 0 && (
                <div className="worklist-foot tabular">
                  <span>
                    {filtered.length === allRows.length
                      ? `${allRows.length} folder${allRows.length === 1 ? '' : 's'}`
                      : `${filtered.length} of ${allRows.length} folders`}
                  </span>
                </div>
              )}
            </div>
          )}
        </Async>
      </section>

      {creating && (
        <CreateFolder
          prefill={createPrefill}
          onClose={() => { setCreating(false); setCreatePrefill(null); }}
          onCreated={(id) => { setCreating(false); setCreatePrefill(null); nav(`/folders/${id}`); }}
        />
      )}
    </>
  );
}

function CreateFolder({ prefill, onClose, onCreated }) {
  const { user } = useAuth();
  const toast = useToast();
  const [f, setF] = useState({
    name: prefill?.name ?? '',
    patientRef: prefill?.patientRef ?? '',
    treatmentReference: prefill?.treatmentReference ?? '',
    description: '',
  });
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
      if (!enc) throw new Error('This action is unavailable on this workstation. Sign in again or contact Hospital IT.');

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
          treatmentReference: treatmentReference || undefined,
          description: f.description.trim() || undefined,
          signedInitialPolicy,
        });
      } else {
        const signedPolicy = await signBackendInitialFolderPolicy({
          folder: { folderId, name, patientRef, treatmentReference },
          ownerId: user.id,
          signer,
        });
        await api.createFolder({ folderId, name, patientRef, treatmentReference, description: f.description.trim() || undefined, signedPolicy });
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
    <Modal title="New treatment folder" busy={busy} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Folder name" htmlFor="fn">
          <input id="fn" className="input" required autoFocus maxLength={255} placeholder="e.g. Cardiology follow-up" value={f.name} onChange={set('name')} />
        </Field>
        <div className="grid2 grid2--tight">
          <Field label={USE_MOCK ? 'Patient code' : 'Patient code *'} htmlFor="pr">
            <input id="pr" className="input" required={!USE_MOCK} maxLength={255} placeholder="e.g. PT-88412" value={f.patientRef} onChange={set('patientRef')} />
          </Field>
          <Field label={USE_MOCK ? 'Episode code' : 'Episode code *'} htmlFor="tr">
            <input id="tr" className="input" required={!USE_MOCK} maxLength={255} placeholder="e.g. EP-00481" value={f.treatmentReference} onChange={set('treatmentReference')} />
          </Field>
        </div>
        <Field label="Clinical notes (optional)" htmlFor="fd">
          <textarea id="fd" className="textarea" maxLength={1000} placeholder="Department handover or care context" value={f.description} onChange={set('description')} />
        </Field>
        {err && <Notice tone="danger">{err}</Notice>}
        <div className="form-actions">
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || !canSubmit}>
            <span>{busy ? 'Creating…' : 'Create folder'}</span>
          </Button>
        </div>
      </form>
    </Modal>
  );
}
