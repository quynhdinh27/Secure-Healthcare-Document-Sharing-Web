import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { nDoc, nFolder } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { useDeviceAccess } from '../components/DeviceAccessProvider';
import { rememberDeletion } from '../components/FolderDeletionProgress';
import { FolderActivityPanel } from '../components/FolderActivityPanel';
import { KeySessionBanner } from '../components/KeySessionBanner';
import { FolderMembersPanel, loadMembers } from '../components/FolderMembersPanel';
import { useReauth, useRouteGuard, useToast } from '../components/Providers';
import { Async, Button, Field, Modal, Notice, Pagination, RestrictedButton, RoleBadge, SearchInput, Table } from '../components/ui';
import { FolderRail } from '../components/FolderBrowser';
import { FileIcon, FolderIcon, Initials } from '../components/MedKey';
import { Icon } from '../components/Icons';
import { CATEGORY_OPTIONS } from '../utils/constants';
import { fmtDate, fmtSize } from '../utils/format';
import { rememberFolder, useAsync } from '../utils/hooks';
import { getFolderCapabilities, isEditorOrOwner } from '../utils/permissions';
import { useSlidingTabIndicator } from '../utils/useSlidingTabIndicator';
import { normalizeSearch } from '../utils/search';

export const canWrite = (role) => isEditorOrOwner(role);

export function UploadButton({ caps, onClick }) {
  return (
    <RestrictedButton allowed={caps.canUpload} reason={caps.uploadReason} variant="primary" onClick={onClick}>
      <Icon name="upload" size={15} />
      <span>Upload document</span>
    </RestrictedButton>
  );
}

const VALID_TABS = ['documents', 'members', 'activity'];

export default function FolderDetail({ initialTab }) {
  const { folderId } = useParams();
  const workspace = useOutletContext();
  const [tick, setTick] = useState(0);
  return (
    <div className="mk-split">
      {!workspace?.isMobile && <FolderRail folderId={folderId} revision={tick} />}
      <section className="mk-sheet">
        <FolderContent key={folderId} folderId={folderId} initialTab={initialTab} tick={tick} setTick={setTick} />
      </section>
    </div>
  );
}

function FolderContent({ folderId, initialTab, tick, setTick }) {
  const { user } = useAuth();
  const { ensureDeviceAccess } = useDeviceAccess();
  const nav = useNavigate();
  const location = useLocation();
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const tabRefs = useRef({});
  const [modal, setModal] = useState(null);
  const [docQuery, setDocQuery] = useState('');
  const [catFilter, setCatFilter] = useState('ALL');
  const [docPage, setDocPage] = useState(1);

  useLayoutEffect(() => {
    setModal(null);
    setDeleting(false);
    setDeleteError('');
  }, [location.key, location.pathname, location.search]);

  useEffect(() => {
    setDocPage(1);
  }, [folderId, docQuery, catFilter]);

  const folder = useAsync(() => api.getFolder(folderId).then(nFolder), [folderId, tick]);
  useEffect(() => {
    if (folder.data?.id) rememberFolder(folder.data.id);
  }, [folder.data?.id]);

  const caps = getFolderCapabilities(folder.data, { isAdmin: user.isAdmin });
  const rawTab = params.get('tab') || initialTab;
  const requestedTab = VALID_TABS.includes(rawTab) ? rawTab : 'documents';
  const tab = requestedTab === 'activity' && folder.data && !caps.canViewFolderActivity ? 'documents' : requestedTab;

  function selectTab(nextTab) {
    if (nextTab === 'activity' && !caps.canViewFolderActivity) return;
    const next = new URLSearchParams(params);
    if (nextTab === 'documents' && !initialTab) next.delete('tab');
    else next.set('tab', nextTab);
    setParams(next, { replace: true });
  }

  function onTabKeyDown(e, currentKey) {
    const enabledTabs = caps.canViewFolderActivity ? VALID_TABS : ['documents', 'members'];
    const idx = enabledTabs.indexOf(currentKey);
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % enabledTabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + enabledTabs.length) % enabledTabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = enabledTabs.length - 1;
    else return;
    e.preventDefault();
    const targetKey = enabledTabs[nextIdx];
    selectTab(targetKey);
    tabRefs.current[targetKey]?.focus();
  }

  const docs = useAsync(
    () => api.listFolderDocumentsPage(
      folderId,
      USE_MOCK
        ? undefined
        : {
          query: docQuery.trim() || undefined,
          category: catFilter !== 'ALL' ? catFilter : undefined,
          page: docPage,
        },
    ).then((p) => ({ rows: p.items.map(nDoc), nextPage: p.nextPage })),
    [folderId, tick, USE_MOCK ? '' : docQuery, USE_MOCK ? '' : catFilter, USE_MOCK ? 1 : docPage],
  );
  const mem = useAsync(() => loadMembers(folderId), [folderId, tick]);

  const { listRef: tabListRef, indRef: tabIndRef, setItemRef, ind: tabInd } = useSlidingTabIndicator({
    activeKey: tab,
    enabled: Boolean(folder.data),
    deps: [folder.data, docs.data, mem.data],
  });

  const filteredDocs = useMemo(() => {
    const rows = docs.data?.rows ?? [];
    if (!USE_MOCK) return rows;
    const q = normalizeSearch(docQuery.trim());
    return rows.filter((d) => {
      if (catFilter !== 'ALL' && String(d.category || '').toUpperCase() !== catFilter && d.categoryLabel !== CATEGORY_OPTIONS.find((c) => c.value === catFilter)?.label) {
        return false;
      }
      if (!q) return true;
      return [d.title, d.categoryLabel, d.uploadedBy].some((v) => normalizeSearch(v).includes(q));
    });
  }, [docs.data, docQuery, catFilter]);

  async function remove() {
    if (deleting || !caps.canDeleteFolder) return;
    const isActive = captureRoute();
    const authEpoch = getAuthEpoch();
    setDeleting(true);
    setDeleteError('');
    try {
      if (!(await reauth(isActive)) || !isActive()) return;
      const r = await api.deleteFolder(folderId, { authEpoch, isActive });
      if (!isActive()) return;
      if (r?.operationId) {
        const deletion = { operationId: r.operationId, folderName: folder.data.name };
        const stored = rememberDeletion(user.id, deletion);
        nav('/folders', { replace: true, state: stored ? null : { deletion, deletionOwner: user.id } });
      } else {
        toast('Folder deleted.');
        nav('/folders', { replace: true });
      }
    } catch (e) {
      if (isActive()) setDeleteError(e.message);
    } finally {
      if (isActive()) setDeleting(false);
    }
  }

  return (
    <Async state={folder} page={{ what: 'folder', backTo: '/folders', backLabel: 'Treatment folders' }}>
      {(f) => {
        const uploadPath = `/folders/${f.id}/upload`;
        const resolvedOwner = f.ownerName
          || mem.data?.find((m) => m.role === 'OWNER' && m.status === 'ACTIVE')?.name
          || '—';

        const team = mem.data?.filter((m) => m.status === 'ACTIVE') ?? [];

        async function handleUploadClick() {
          if (caps.canUpload && await ensureDeviceAccess()) nav(uploadPath);
        }

        return (
          <>
            <header className="mk-case">
              <nav className="breadcrumbs" aria-label="Breadcrumb">
                <Link to="/folders"><Icon name="arrow-left" size={15} /> Treatment folders</Link>
              </nav>
              <div className="mk-case-title">
                <FolderIcon large />
                <div className="mk-text">
                  <h1>{f.name}</h1>
                  <div className="mk-line"><span className="mono">{f.code}</span><RoleBadge role={f.role} /></div>
                </div>
                <div className="head-actions">
                  <UploadButton caps={caps} onClick={handleUploadClick} />

                  <RestrictedButton
                    className="mk-action" title="Edit folder"
                    allowed={caps.canEditFolder}
                    reason={caps.editFolderReason}
                    onClick={() => setModal('rename')}
                  >
                    <Icon name="edit" size={15} />
                    <span>Edit folder</span>
                  </RestrictedButton>

                  <RestrictedButton
                    className="mk-action" title="Delete folder"
                    allowed={caps.canDeleteFolder}
                    reason={caps.deleteFolderReason}
                    variant="danger"
                    onClick={() => { setDeleteError(''); setModal('delete'); }}
                  >
                    <Icon name="trash" size={15} />
                    <span>Delete</span>
                  </RestrictedButton>
                </div>
              </div>
              <dl className="mk-info">
                <div><dt>Patient code</dt><dd className="mono">{f.patientRef || '—'}</dd></div>
                <div><dt>Episode code</dt><dd className="mono">{f.treatmentRef || '—'}</dd></div>
                <div><dt>Folder owner</dt><dd>{resolvedOwner}</dd></div>
                <div>
                  <dt>Care team</dt>
                  <dd>
                    <button className="mk-team" type="button" aria-label="View members" onClick={() => selectTab('members')}>
                      {team.length ? team.slice(0, 4).map((m, i) => (
                        <Initials key={m.userId ?? i} name={m.name} />
                      )) : <span>{f.memberCount ?? 'View members'}</span>}
                      {team.length > 4 && <span>+{team.length - 4}</span>}
                    </button>
                  </dd>
                </div>
              </dl>
              {f.description && <p className="case-banner__notes">{f.description}</p>}
            </header>

            <KeySessionBanner
              folderId={f.id}
              policyVersion={f.policyVersion}
              caps={caps}
              cryptoState={f.cryptoState}
              refreshing={folder.loading}
              onChanged={() => setTick((t) => t + 1)}
              onRefreshFolder={() => folder.reload()}
            />

            <div ref={tabListRef} className="tabs m-has-ind" role="tablist" aria-label="Folder sections">
              <span
                ref={tabIndRef}
                className={`m-tab-ind${tabInd.jump ? ' is-jump' : ''}`}
                aria-hidden="true"
                style={{
                  width: tabInd.w,
                  height: tabInd.h,
                  transform: `translate3d(${tabInd.x}px, ${tabInd.y}px, 0) scale(${tabInd.sx}, ${tabInd.sy})`,
                  opacity: tabInd.ready ? 1 : 0,
                }}
              />
              {[
                { key: 'documents', icon: 'file', label: `Documents (${docs.data?.rows?.length ?? '…'})`, short: 'Documents', allowed: true },
                { key: 'members', icon: 'users', label: `Members (${mem.data?.length ?? f.memberCount ?? '…'})`, short: 'Members', allowed: true },
                { key: 'activity', icon: 'clock', label: 'Activity', short: 'Activity', allowed: caps.canViewFolderActivity, reason: caps.folderActivityReason },
              ].map((t) => (
                <button
                  key={t.key}
                  ref={(el) => {
                    tabRefs.current[t.key] = el;
                    setItemRef(t.key)(el);
                  }}
                  id={`tab-${t.key}`}
                  type="button"
                  role="tab"
                  tabIndex={tab === t.key ? 0 : -1}
                  aria-selected={tab === t.key}
                  aria-disabled={!t.allowed || undefined}
                  aria-controls={`panel-${t.key}`}
                  data-tooltip={!t.allowed ? t.reason : undefined}
                  className={`${tab === t.key ? 'on' : ''}${!t.allowed ? ' tab-restricted' : ''}`.trim()}
                  onClick={() => t.allowed && selectTab(t.key)}
                  onKeyDown={(e) => onTabKeyDown(e, t.key)}
                >
                  <Icon name={t.icon} size={15} />
                  <span className="tab-lbl-full">{t.label}</span>
                  <span className="tab-lbl-short">{t.short}</span>
                </button>
              ))}
            </div>

            <div id="panel-documents" role="tabpanel" aria-labelledby="tab-documents" hidden={tab !== 'documents'}>
              {tab === 'documents' && (
                <section className="worklist-panel" aria-label="Folder documents">
                  <div className="worklist-bar">
                    <SearchInput value={docQuery} onChange={setDocQuery} placeholder="Search documents or uploader…" ariaLabel="Search documents" />
                    <select className="select" aria-label="Filter by category" value={catFilter} onChange={(e) => setCatFilter(e.target.value)}>
                      <option value="ALL">All categories</option>
                      {CATEGORY_OPTIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                    </select>
                    {(docQuery || catFilter !== 'ALL') && (
                      <Button size="sm" onClick={() => { setDocQuery(''); setCatFilter('ALL'); setDocPage(1); }}>Clear</Button>
                    )}
                  </div>
                  <Async state={docs}>
                    {() => (
                      <>
                        <Table
                          caption="Documents"
                          compact
                          rows={filteredDocs}
                          onRowClick={(d) => nav(`/folders/${f.id}/documents/${d.id}`)}
                          empty={(docQuery || catFilter !== 'ALL')
                            ? { title: 'No matching documents', action: <Button size="sm" onClick={() => { setDocQuery(''); setCatFilter('ALL'); setDocPage(1); }}>Clear filters</Button> }
                            : {
                              title: 'No documents yet',
                              action: caps.canUpload && <Button variant="primary" size="sm" onClick={handleUploadClick}>Upload document</Button>,
                            }}
                          columns={[
                            {
                              key: 'title',
                              label: 'Document',
                              width: '45%',
                              wrap: true,
                              stop: true,
                              render: (d) => (
                                <Link className="tbl-link mk-doc-link" to={`/folders/${f.id}/documents/${d.id}`}>
                                  <FileIcon name={d.title} />
                                  <span>{d.title}<span className="tbl-subline">{d.categoryLabel} · {fmtSize(d.size)}</span></span>
                                </Link>
                              ),
                            },
                            { key: 'uploadedBy', label: 'Uploaded by', width: '24%', wrap: true, secondary: true },
                            {
                              key: 'v',
                              label: 'Version',
                              width: '13%',
                              render: (d) => <span className="mono mk-version">{d.currentVersion ? `v${d.currentVersion}` : '—'}</span>,
                            },
                            {
                              key: 'updatedAt',
                              label: 'Updated',
                              width: '18%',
                              wrap: true,
                              render: (d) => <span className="tabular">{fmtDate(d.updatedAt)}</span>,
                            },
                          ]}
                        />
                        {filteredDocs.length > 0 && (
                          <div className="worklist-foot tabular">{filteredDocs.length} document{filteredDocs.length === 1 ? '' : 's'}</div>
                        )}
                      </>
                    )}
                  </Async>
                  {!USE_MOCK && (
                    <Pagination page={docPage} nextPage={docs.data?.nextPage} busy={docs.loading} onPageChange={setDocPage} label="Document pages" />
                  )}
                </section>
              )}
            </div>

            <div id="panel-members" role="tabpanel" aria-labelledby="tab-members" hidden={tab !== 'members'}>
              {tab === 'members' && (
                <Async state={mem}>
                  {(rows) => <FolderMembersPanel folder={f} members={rows} reload={() => setTick((t) => t + 1)} />}
                </Async>
              )}
            </div>

            <div id="panel-activity" role="tabpanel" aria-labelledby="tab-activity" hidden={tab !== 'activity'}>
              {tab === 'activity' && caps.canViewFolderActivity && (
                <FolderActivityPanel folderId={f.id} />
              )}
            </div>

            {modal === 'rename' && caps.canEditFolder && (
              <Rename folder={f} onClose={() => setModal(null)} onDone={() => { setModal(null); setTick((t) => t + 1); }} />
            )}

            {modal === 'delete' && caps.canDeleteFolder && (
              <Modal
                title="Delete treatment folder?"
                lead={`“${f.name}” (${f.code}) and all documents inside it will be permanently deleted.`}
                busy={deleting}
                onClose={() => setModal(null)}
              >
                {deleteError && <Notice tone="danger">{deleteError}</Notice>}
                <div className="form-actions">
                  <Button disabled={deleting} onClick={() => setModal(null)}>Cancel</Button>
                  <Button variant="danger solid" disabled={deleting} onClick={remove}>
                    <Icon name="trash" size={15} />
                    <span>{deleting ? 'Deleting…' : 'Delete folder'}</span>
                  </Button>
                </div>
              </Modal>
            )}
          </>
        );
      }}
    </Async>
  );
}

function Rename({ folder, onClose, onDone }) {
  const toast = useToast();
  const [name, setName] = useState(folder.name);
  const [desc, setDesc] = useState(folder.description ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api.updateFolder(folder.id, { name: name.trim(), description: desc.trim() || null });
      toast('Folder updated.');
      onDone();
    } catch (x) {
      setError(x.message);
      setBusy(false);
    }
  }

  return (
    <Modal title="Edit folder" busy={busy} onClose={onClose}>
      <form onSubmit={save}>
        <Field label="Folder name" htmlFor="rn">
          <input id="rn" className="input" required autoFocus readOnly={busy} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Clinical notes" htmlFor="rd">
          <textarea id="rd" className="textarea" readOnly={busy} value={desc} onChange={(e) => setDesc(e.target.value)} />
        </Field>
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="form-actions">
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || !name.trim()}>Save changes</Button>
        </div>
      </form>
    </Modal>
  );
}
