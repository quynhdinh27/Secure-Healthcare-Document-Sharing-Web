import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch } from '../api/client';
import { nDoc, nFolder, nVersion } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { classifyError, ConfirmUnverifiedDownload, FileVerification } from '../components/FileVerification';
import { Async, Button, Notice, PageHeader, Table } from '../components/ui';
import { Icon } from '../components/Icons';
import { useRouteGuard, useToast } from '../components/Providers';
import { downloadVersion } from '../services/documents';
import { fmtDate, fmtSize } from '../utils/format';
import { useAsync } from '../utils/hooks';
import { canWrite } from './FolderDetail';

export default function VersionHistory() {
  const { folderId, documentId } = useParams();
  const { user } = useAuth();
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

  async function download(f, d, v, opener) {
    fileActionRef.current = opener;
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
      if (res?.ok && !res.demo) toast(`Version ${v.number} verified and downloaded.`);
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
    <Async state={folder}>
      {(f) => (
        <Async state={doc}>
          {(d) => {
            if (d.folderId && String(d.folderId) !== String(f.id)) {
              return (
                <>
                  <PageHeader title="Document folder mismatch" sub="This version history does not belong to the requested treatment folder." />
                  <Notice tone="danger" action={<Button size="sm" to={`/folders/${d.folderId}/documents/${d.id}/versions`}>Open in actual folder</Button>}>
                    Refused to display versions of this document under <b>{f.name}</b> because it belongs to another folder.
                  </Notice>
                </>
              );
            }
            return (
              <Async state={vers}>
                {(rows) => {
                  const rotating = String(f.cryptoState).toUpperCase() !== 'READY';
                  const w = (f.permissions?.upload ?? canWrite(f.role)) && !rotating;
                  const currentId = d.currentVersionId ?? rows.find((v) => v.isCurrent)?.id;
                  return (
                    <>
                      <nav className="breadcrumbs" aria-label="Breadcrumb">
                        <Link to={`/folders/${f.id}`}>{f.name}</Link><span aria-hidden="true">/</span>
                        <Link to={`/folders/${f.id}/documents/${d.id}`}>{d.title}</Link>
                      </nav>
                      <PageHeader title="Version history" sub="Earlier versions remain available to current folder members.">
                        {w && <Button to={`/folders/${f.id}/upload?documentId=${d.id}`}>Upload new version</Button>}
                      </PageHeader>
                      {rotating && <Notice tone="warn">Document access is paused while the folder’s keys are updated.</Notice>}
                      <Table
                        compact
                        caption="Document version history"
                        rows={rows}
                        empty="No versions found."
                        columns={[
                          {
                            key: 'v', label: 'Version', width: '24%', wrap: true,
                            render: (v) => (
                              <>
                                <b>Version {v.number}</b>
                                {currentId != null && String(v.id) === String(currentId) && <span className="tbl-subline">Current</span>}
                                <span className="tbl-subline">{fmtDate(v.createdAt)}</span>
                                {v.updatedBy && <span className="tbl-subline tbl-mobile-only">{v.updatedBy}</span>}
                                {v.size != null && <span className="tbl-subline tbl-mobile-only">{fmtSize(v.size)} encrypted</span>}
                              </>
                            ),
                          },
                          { key: 'updatedBy', label: 'Author', width: '19%', wrap: true, secondary: true },
                          { key: 'size', label: 'Encrypted size', width: '13%', wrap: true, secondary: true, render: (v) => fmtSize(v.size) },
                          { key: 'check', label: 'Verification', width: '24%', wrap: true, render: (v) => <FileVerification result={checks[v.id]} returnTo={location.pathname} /> },
                          {
                            key: 'a', label: 'Action', width: '20%', wrap: true,
                            render: (v) => (
                              <button type="button" className="linkbtn" disabled={!!busyId || rotating} onClick={(e) => download(f, d, v, e.currentTarget)}>
                                <Icon name="download" size={14} />
                                <span>{busyId === v.id ? 'Verifying…' : 'Verify & download'}</span>
                              </button>
                            ),
                          },
                        ]}
                      />
                      {pendingSave && rows.some((version) => version.id === pendingSave.versionId) && (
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
