import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { nDoc, nFolder, nVersion } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { useDeviceAccess } from '../components/DeviceAccessProvider';
import { classifyError, ConfirmUnverifiedDownload, FileVerification } from '../components/FileVerification';
import { Async, Badge, Button, Notice, PageHeader, RestrictedButton, Table } from '../components/ui';
import { Icon } from '../components/Icons';
import { useRouteGuard, useToast } from '../components/Providers';
import { downloadVersion } from '../services/documents';
import { fmtDate, fmtSize } from '../utils/format';
import { useAsync } from '../utils/hooks';
import { getFolderCapabilities } from '../utils/permissions';

export default function VersionHistory() {
  const { folderId, documentId } = useParams();
  const { user } = useAuth();
  const { ensureDeviceAccess } = useDeviceAccess();
  const nav = useNavigate();
  const toast = useToast();
  const captureRoute = useRouteGuard();
  const location = useLocation();
  const [checks, setChecks] = useState({});
  const [busyId, setBusyId] = useState(null);
  const [pendingSave, setPendingSave] = useState(null);
  const scopeKey = `${user?.id ?? ''}:${folderId}:${documentId}:${location.key}`;
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const opSeqRef = useRef(0);
  const abortRef = useRef(null);
  const fileActionRef = useRef(null);

  const folder = useAsync(() => api.getFolder(folderId).then(nFolder), [folderId]);
  const doc = useAsync(() => api.getDocument(documentId).then(nDoc), [documentId]);
  const vers = useAsync(() => api.listDocumentVersions(documentId).then((l) => l.map(nVersion)), [documentId]);

  useEffect(() => {
    opSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusyId(null);
    setChecks({});
    setPendingSave(null);
  }, [scopeKey]);

  useEffect(() => () => {
    opSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const caps = getFolderCapabilities(folder.data, { isAdmin: user.isAdmin });

  async function download(f, d, v, opener) {
    if (!caps.canOpenDocument) return;
    fileActionRef.current = opener;
    if (!USE_MOCK && !(await ensureDeviceAccess())) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const reqScope = scopeKey;
    const seq = ++opSeqRef.current;
    const sessionEpoch = getAuthEpoch();
    const isRouteActive = captureRoute();
    const isCurrent = () => !ctrl.signal.aborted
      && activeScopeRef.current === reqScope
      && opSeqRef.current === seq
      && isRouteActive();
    setBusyId(v.id);
    try {
      const res = await downloadVersion({
        folderId: f.id,
        documentId: d.id,
        versionId: v.id,
        fallbackName: d.title,
        fallbackMimeType: v.mimeType,
        userId: user.id,
        signal: ctrl.signal,
        authEpoch: sessionEpoch,
        canSave: isCurrent,
      });
      if (res?.aborted || !isCurrent()) return;
      const { confirmSave, ...result } = res;
      setChecks((previous) => ({ ...previous, [v.id]: result }));
      if (confirmSave) setPendingSave({ ...result, confirmSave, versionId: v.id });
      if (res?.ok && !res.demo) toast(`Version ${v.number} downloaded.`);
    } catch (e) {
      if (e?.name !== 'AbortError' && isCurrent()) {
        setChecks((previous) => ({ ...previous, [v.id]: { kind: classifyError(e), error: e.message } }));
      }
    } finally {
      if (activeScopeRef.current === reqScope && opSeqRef.current === seq && getAuthEpoch() === sessionEpoch) {
        setBusyId(null);
      }
    }
  }

  return (
    <Async state={folder} page={{ what: 'folder', backTo: '/folders', backLabel: 'Treatment folders' }}>
      {(f) => (
        <Async state={doc} page={{ what: 'document', backTo: `/folders/${folderId}`, backLabel: 'Treatment folder' }}>
          {(d) => {
            if (d.folderId && String(d.folderId) !== String(f.id)) {
              return (
                <>
                  <PageHeader title="Document folder mismatch" />
                  <Notice tone="danger" action={<Button size="sm" to={`/folders/${d.folderId}/documents/${d.id}/versions`}>Open in folder</Button>}>
                    This document belongs to another folder.
                  </Notice>
                </>
              );
            }
            return (
              <Async state={vers}>
                {(rows) => {
                  const currentId = d.currentVersionId ?? rows.find((v) => v.isCurrent)?.id;
                  return (
                    <>
                      <nav className="breadcrumbs" aria-label="Breadcrumb">
                        <Link to="/folders">Treatment folders</Link>
                        <span aria-hidden="true">/</span>
                        <Link to={`/folders/${f.id}`}>{f.name}</Link>
                        <span aria-hidden="true">/</span>
                        <Link to={`/folders/${f.id}/documents/${d.id}`}>{d.title}</Link>
                      </nav>

                      <PageHeader title="Version history">
                        {rows.length >= 2 && (
                          <RestrictedButton allowed={caps.canOpenDocument} reason={caps.openDocumentReason}
                            to={`/folders/${f.id}/documents/${d.id}/compare`}>
                            <Icon name="columns" size={15} />
                            <span>Compare versions</span>
                          </RestrictedButton>
                        )}
                        <RestrictedButton
                          allowed={caps.canUploadVersion}
                          reason={caps.uploadVersionReason}
                          variant="primary"
                          onClick={async () => {
                            if (caps.canUploadVersion && await ensureDeviceAccess()) nav(`/folders/${f.id}/upload?documentId=${d.id}`);
                          }}
                        >
                          <Icon name="upload" size={15} />
                          <span>Upload version</span>
                        </RestrictedButton>
                      </PageHeader>

                      {!caps.canOpenDocument && <Notice tone="warn">{caps.openDocumentReason}.</Notice>}

                      <section className="worklist-panel" aria-label="Version history">
                        <Table
                          compact
                          caption="Version history"
                          rows={rows}
                          empty="No versions found."
                          columns={[
                            {
                              key: 'v',
                              label: 'Version',
                              width: '24%',
                              wrap: true,
                              render: (v) => (
                                <div className="version-cell">
                                  <strong className="mono">Version {v.number}</strong>
                                  {currentId != null && String(v.id) === String(currentId) && <Badge tone="ok">Current</Badge>}
                                  {checks[v.id] && <FileVerification result={checks[v.id]} />}
                                </div>
                              ),
                            },
                            { key: 'updatedBy', label: 'Uploaded by', width: '24%', wrap: true },
                            { key: 'size', label: 'Size', width: '12%', secondary: true, render: (v) => <span className="tabular">{fmtSize(v.size)}</span> },
                            { key: 'createdAt', label: 'Date', width: '16%', render: (v) => <span className="tabular">{fmtDate(v.createdAt)}</span> },
                            {
                              key: 'a',
                              label: 'Actions',
                              width: '24%',
                              wrap: true,
                              render: (v) => {
                                const isCurrentVer = currentId != null && String(v.id) === String(currentId);
                                const viewPath = isCurrentVer
                                  ? `/folders/${f.id}/documents/${d.id}`
                                  : `/folders/${f.id}/documents/${d.id}?version=${encodeURIComponent(v.id)}`;
                                return (
                                  <span className="row-actions">
                                    {caps.canOpenDocument ? (
                                      <Link className="linkbtn" to={viewPath}>
                                        <Icon name="eye" size={14} />
                                        <span>Open</span>
                                      </Link>
                                    ) : (
                                      <button type="button" className="linkbtn" disabled>
                                        <Icon name="eye" size={14} />
                                        <span>Open</span>
                                      </button>
                                    )}
                                    <button type="button" className="linkbtn" disabled={!!busyId || !caps.canOpenDocument} onClick={(e) => download(f, d, v, e.currentTarget)}>
                                      <Icon name="download" size={14} />
                                      <span>{busyId === v.id ? 'Downloading…' : 'Download'}</span>
                                    </button>
                                  </span>
                                );
                              },
                            },
                          ]}
                        />
                        {rows.length > 0 && (
                          <div className="worklist-foot tabular">{rows.length} version{rows.length === 1 ? '' : 's'}</div>
                        )}
                      </section>

                      {caps.canOpenDocument && pendingSave && rows.some((version) => version.id === pendingSave.versionId) && (
                        <ConfirmUnverifiedDownload result={pendingSave} onClose={() => setPendingSave(null)} returnFocusTo={fileActionRef.current} />
                      )}
                    </>
                  );
                }}
              </Async>
            );
          }}
        </Async>
      )}
    </Async>
  );
}
