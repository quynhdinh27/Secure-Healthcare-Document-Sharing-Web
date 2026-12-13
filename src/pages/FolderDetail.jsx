import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { nDoc, nFolder } from '../api/normalize';
import { ActivityPanel, KeySessionBanner, MembersPanel, loadMembers } from '../components/FolderParts';
import { useReauth, useRouteGuard, useToast } from '../components/Providers';
import { Async, Button, Field, Modal, Notice, PageHeader, Pagination, RoleBadge, SearchInput, StatusBadge, Table } from '../components/ui';
import { Icon } from '../components/Icons';
import { CATEGORY_OPTIONS } from '../utils/constants';
import { fmtDate } from '../utils/format';
import { rememberFolder, useAsync } from '../utils/hooks';
import { useSlidingTabIndicator } from '../utils/useSlidingTabIndicator';

export const canWrite = (role) => role === 'OWNER' || role === 'EDITOR';

const VALID_TABS = ['documents', 'members', 'activity'];

export default function FolderDetail({ membersOnly }) {
  const { folderId } = useParams();
  const nav = useNavigate();
  const location = useLocation();
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const reauth = useReauth();
  const captureRoute = useRouteGuard();
  const tabRefs = useRef({});
  const [tick, setTick] = useState(0);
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

  const rawTab = params.get('tab');
  const tab = membersOnly ? 'members' : (VALID_TABS.includes(rawTab) ? rawTab : 'documents');

  function selectTab(nextTab) {
    const next = new URLSearchParams(params);
    if (nextTab === 'documents') next.delete('tab');
    else next.set('tab', nextTab);
    setParams(next, { replace: true });
  }

  function onTabKeyDown(e, currentKey) {
    const idx = VALID_TABS.indexOf(currentKey);
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % VALID_TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + VALID_TABS.length) % VALID_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = VALID_TABS.length - 1;
    else return;
    e.preventDefault();
    const targetKey = VALID_TABS[nextIdx];
    selectTab(targetKey);
    tabRefs.current[targetKey]?.focus();
  }

  const folder = useAsync(() => api.getFolder(folderId).then(nFolder), [folderId, tick]);
  useEffect(() => {
    if (folder.data?.id) rememberFolder(folder.data.id);
  }, [folder.data?.id]);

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

  const hasTabList = Boolean(folder.data && !membersOnly);
  const { listRef: tabListRef, indRef: tabIndRef, setItemRef, ind: tabInd } = useSlidingTabIndicator({
    activeKey: tab,
    enabled: hasTabList,
    deps: [folder.data, docs.data, mem.data, membersOnly],
  });

  const filteredDocs = useMemo(() => {
    const rows = docs.data?.rows ?? [];
    if (!USE_MOCK) return rows;
    const q = docQuery.trim().toLowerCase();
    return rows.filter((d) => {
      if (catFilter !== 'ALL' && String(d.category || '').toUpperCase() !== catFilter && d.categoryLabel !== CATEGORY_OPTIONS.find((c) => c.value === catFilter)?.label) {
        return false;
      }
      if (!q) return true;
      return [d.title, d.categoryLabel, d.uploadedBy].some((v) => String(v || '').toLowerCase().includes(q));
    });
  }, [docs.data, docQuery, catFilter]);

  async function remove() {
    if (deleting) return;
    const isActive = captureRoute();
    const authEpoch = getAuthEpoch();
    setDeleting(true);
    setDeleteError('');
    try {
      if (!(await reauth(isActive)) || !isActive()) return;
      const r = await api.deleteFolder(folderId, { authEpoch, isActive });
      if (!isActive()) return;
      const stVal = String(r?.status || '').toUpperCase();
      const opRef = r?.operationId ? ` (Operation ID: ${r.operationId})` : '';
      if (stVal === 'FAILED') {
        toast(`Folder cleanup previously failed and was re-queued${opRef}.`, 'error');
      } else if (stVal === 'COMPLETED') {
        toast(`Folder and encrypted documents deleted${opRef}.`);
      } else if (stVal === 'PENDING' || stVal === 'IN_PROGRESS' || r?.operationId) {
        toast(`Folder deletion scheduled${opRef}. Membership access was revoked and background cleanup is running.`);
      } else {
        toast('Folder deleted.');
      }
      nav('/folders');
    } catch (e) {
      if (isActive()) setDeleteError(e.message);
    } finally {
      if (isActive()) setDeleting(false);
    }
  }

  if (membersOnly && location.state?.fromMembersIndex && [403, 404].includes(folder.error?.status)) {
    return <Navigate to="/members" replace state={{ chooseFolder: true }} />;
  }

  return (
    <Async state={folder}>
      {(f) => {
        const canUpload = f.permissions?.upload ?? (canWrite(f.role) && f.status === 'ACTIVE' && String(f.cryptoState).toUpperCase() === 'READY');
        const upload = `/folders/${f.id}/upload`;
        return (
          <>
            <nav className="breadcrumbs" aria-label="Breadcrumb">
              <Link to="/folders">Treatment folders</Link>
              {membersOnly && <><span aria-hidden="true">/</span><Link to={`/folders/${f.id}`}>{f.name}</Link></>}
            </nav>
            <PageHeader
              title={membersOnly ? `${f.name} · Members` : f.name}
              sub={<span className="folder-meta">
                <span className="mono">{f.code}</span>
                {f.treatmentRef && <span>Care episode <span className="mono">{f.treatmentRef}</span></span>}
                {f.ownerName && <span>Owner {f.ownerName}</span>}
                <span>Your role <RoleBadge role={f.role} /></span>
                {f.status !== 'ACTIVE' && <StatusBadge status={f.status} />}
              </span>}
            >
              {!membersOnly && tab === 'documents' && canUpload && (
                <Button variant="primary" to={upload}>
                  <Icon name="upload" size={15} />
                  Upload document
                </Button>
              )}
              {!membersOnly && (f.permissions?.renameFolder ?? canWrite(f.role)) && (
                <details className="action-menu">
                  <summary className="btn">Folder actions</summary>
                  <div className="action-menu-items">
                    <Button onClick={() => setModal('rename')}>Rename folder</Button>
                    {f.role === 'OWNER' && <Button variant="danger" onClick={() => { setDeleteError(''); setModal('delete'); }}>Delete folder</Button>}
                  </div>
                </details>
              )}
            </PageHeader>

            {f.description && !membersOnly && (
              <p className="muted-note folder-desc">{f.description}</p>
            )}

            <KeySessionBanner
              folderId={f.id}
              policyVersion={f.policyVersion}
              role={f.role}
              cryptoState={f.cryptoState}
              refreshing={folder.loading}
              onChanged={() => setTick((t) => t + 1)}
              onRefreshFolder={folder.reload}
            />

            {!membersOnly && (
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
                  ['documents', 'file', 'Documents', 'Documents'],
                  ['members', 'users', `Members (${mem.data?.length ?? '…'})`, 'Members'],
                  ['activity', 'activity', f.role === 'OWNER' ? 'Activity' : 'Activity (Owner only)', 'Activity'],
                ].map(([k, icon, label, shortLabel]) => (
                  <button
                    key={k}
                    ref={(el) => {
                      tabRefs.current[k] = el;
                      setItemRef(k)(el);
                    }}
                    id={`tab-${k}`}
                    type="button"
                    role="tab"
                    tabIndex={tab === k ? 0 : -1}
                    aria-selected={tab === k}
                    aria-controls={`panel-${k}`}
                    className={tab === k ? 'on' : ''}
                    onClick={() => selectTab(k)}
                    onKeyDown={(e) => onTabKeyDown(e, k)}
                  >
                    <Icon name={icon} size={15} />
                    <span className="tab-lbl-full">{label}</span>
                    <span className="tab-lbl-short">{shortLabel}</span>
                  </button>
                ))}
              </div>
            )}

            {!membersOnly && (
              <div
                id="panel-documents"
                role="tabpanel"
                aria-labelledby="tab-documents"
                hidden={tab !== 'documents'}
              >
                {tab === 'documents' && (
                  <>
                    <div className="toolbar">
                      <SearchInput value={docQuery} onChange={setDocQuery} placeholder="Search documents by title…" ariaLabel="Search documents" />
                      <select className="select" aria-label="Filter by category" value={catFilter} onChange={(e) => setCatFilter(e.target.value)}>
                        <option value="ALL">All categories</option>
                        {CATEGORY_OPTIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                      </select>
                      {(docQuery || catFilter !== 'ALL') && (
                        <Button size="sm" onClick={() => { setDocQuery(''); setCatFilter('ALL'); setDocPage(1); }}>Clear filters</Button>
                      )}
                    </div>
                    <Async state={docs}>
                      {(pageData) => (
                        <>
                          <Table
                            caption="Encrypted clinical documents"
                            compact
                            rows={filteredDocs}
                            onRowClick={(d) => nav(`/folders/${f.id}/documents/${d.id}`)}
                            empty={(docQuery || catFilter !== 'ALL')
                              ? { title: 'No matching documents', action: <Button onClick={() => { setDocQuery(''); setCatFilter('ALL'); setDocPage(1); }}>Clear filters</Button> }
                              : { title: 'No documents in this folder yet', description: canUpload ? 'Add the first encrypted clinical file.' : 'Documents shared in this folder will appear here.', action: canUpload && <Button to={upload}>Upload first document</Button> }}
                            columns={[
                              {
                                key: 'title',
                                label: 'Document title',
                                width: '32%',
                                wrap: true,
                                stop: true,
                                render: (d) => <Link className="tbl-link" to={`/folders/${f.id}/documents/${d.id}`}>{d.title}</Link>,
                              },
                              { key: 'categoryLabel', label: 'Category', width: '16%', wrap: true },
                              { key: 'uploadedBy', label: 'Uploaded by', width: '18%', wrap: true, secondary: true },
                              {
                                key: 'v',
                                label: 'Latest version',
                                wrap: true,
                                width: '20%',
                                render: (d) => <span className="tabular">{d.currentVersion ? `v${d.currentVersion}` : '—'} · {fmtDate(d.updatedAt)}</span>,
                              },
                              { key: 'status', label: 'Status', width: '14%', secondary: true, render: (d) => <StatusBadge status={d.status} /> },
                            ]}
                          />
                          {filteredDocs.length > 0 && (
                            <p className="tbl-foot">Showing {filteredDocs.length} document{filteredDocs.length === 1 ? '' : 's'}</p>
                          )}
                        </>
                      )}
                    </Async>
                    {!USE_MOCK && (
                      <Pagination page={docPage} nextPage={docs.data?.nextPage} busy={docs.loading}
                        onPageChange={setDocPage} label="Document pages" />
                    )}
                  </>
                )}
              </div>
            )}

            <div
              id="panel-members"
              role={membersOnly ? undefined : 'tabpanel'}
              aria-labelledby={membersOnly ? undefined : 'tab-members'}
              hidden={!membersOnly && tab !== 'members'}
            >
              {(membersOnly || tab === 'members') && (
                <Async state={mem}>
                  {(rows) => <MembersPanel folder={f} members={rows} reload={() => setTick((t) => t + 1)} />}
                </Async>
              )}
            </div>

            {!membersOnly && (
              <div
                id="panel-activity"
                role="tabpanel"
                aria-labelledby="tab-activity"
                tabIndex={tab === 'activity' && f.role !== 'OWNER' ? 0 : undefined}
                hidden={tab !== 'activity'}
              >
                {tab === 'activity' && (
                  f.role !== 'OWNER'
                    ? <Notice>Folder audit activity is restricted to the folder Owner ({f.ownerName || 'Owner'}). Review your own clinical actions under My audit log.</Notice>
                    : <ActivityPanel folderId={f.id} />
                )}
              </div>
            )}

            {!membersOnly && f.policyVersion && (
              <details className="technical">
                <summary>Technical details</summary>
                <p>Folder policy version <span className="mono">{f.policyVersion}</span></p>
              </details>
            )}

            {modal === 'rename' && (
              <Rename folder={f} onClose={() => setModal(null)} onDone={() => { setModal(null); folder.reload(); }} />
            )}

            {modal === 'delete' && (
              <Modal
                title="Delete this treatment folder?"
                lead={`“${f.name}” (${f.code}) and every encrypted document and version inside it will be scheduled for permanent deletion. Password confirmation is required.`}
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
      toast('Folder details updated.');
      onDone();
    } catch (x) {
      setError(x.message);
      setBusy(false);
    }
  }

  return (
    <Modal title="Rename folder" lead="The folder name is visible to its members and is used for routing." busy={busy} onClose={onClose}>
      <form onSubmit={save}>
        <Field label="Folder name" htmlFor="rn">
          <input id="rn" className="input" required autoFocus readOnly={busy} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Description" htmlFor="rd">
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
