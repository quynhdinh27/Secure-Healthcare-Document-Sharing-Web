import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { nDoc, nFolder, nNote, nVersion } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { useDeviceAccess } from '../components/DeviceAccessProvider';
import { classifyError, ConfirmUnverifiedDownload, FileVerification, staffFileErrorMessage, verificationLabel } from '../components/FileVerification';
import { Async, Badge, Button, Field, Modal, Notice, PageHeader, RestrictedButton, RoleBadge, StatusBadge } from '../components/ui';
import { Icon } from '../components/Icons';
import { useRouteGuard, useToast } from '../components/Providers';
import { downloadVersion, getFileVerification, openVersion } from '../services/documents';
import { CATEGORY_OPTIONS, normalizeCategoryValue } from '../utils/constants';
import { fmtDate, fmtDateTime, fmtSize, fmtType } from '../utils/format';
import { rememberFolder, useAsync } from '../utils/hooks';
import { canRemoveNote, getFolderCapabilities } from '../utils/permissions';

export default function DocumentDetails() {
  const { folderId, documentId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user } = useAuth();
  const { ensureDeviceAccess } = useDeviceAccess();
  const nav = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const captureRoute = useRouteGuard();

  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [modal, setModal] = useState(null);
  const [pendingSave, setPendingSave] = useState(null);
  const [viewerReload, setViewerReload] = useState(0);
  const [viewer, setViewer] = useState({ state: 'loading', versionId: null, result: null });
  const [inspectorTab, setInspectorTab] = useState('details');
  const [noteBody, setNoteBody] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteError, setNoteError] = useState('');
  const [deletingNoteId, setDeletingNoteId] = useState(null);

  const folder = useAsync(() => api.getFolder(folderId).then(nFolder), [folderId]);
  const doc = useAsync(() => api.getDocument(documentId).then(nDoc), [documentId]);
  const vers = useAsync(
    () => api.listDocumentVersions(documentId).then((l) => l.map(nVersion)),
    [documentId, doc.data?.currentVersionId],
  );
  const notesState = useAsync(
    () => api.listDocumentNotes(documentId).then((res) => (res?.notes ?? []).map(nNote)),
    [documentId],
  );

  useEffect(() => {
    if (folder.data?.id && doc.data && (!doc.data.folderId || String(doc.data.folderId) === String(folder.data.id))) {
      rememberFolder(folder.data.id);
    }
  }, [folder.data?.id, doc.data]);

  const requestedVersionId = searchParams.get('version');
  const versionRows = vers.data ?? [];
  const waitingForRequestedVersion = Boolean(requestedVersionId && vers.loading && !vers.data);
  const matchedRequested = requestedVersionId
    ? versionRows.find((v) => String(v.id) === String(requestedVersionId))
    : null;
  const activeVersionId = waitingForRequestedVersion
    ? null
    : (matchedRequested?.id ?? doc.data?.currentVersionId ?? null);
  const selectedVersion = versionRows.find((v) => String(v.id) === String(activeVersionId)) ?? null;

  const pageScopeKey = `${user?.id ?? ''}:${folderId}:${documentId}:${location.key}`;
  const activePageScopeRef = useRef(pageScopeKey);
  activePageScopeRef.current = pageScopeKey;

  const docScopeKey = `${user?.id ?? ''}:${documentId ?? ''}`;
  const noteVisitTokenRef = useRef(0);

  const viewSeqRef = useRef(0);
  const viewAbortRef = useRef(null);
  const blobUrlRef = useRef(null);
  const dlSeqRef = useRef(0);
  const dlAbortRef = useRef(null);
  const fileActionRef = useRef(null);

  function revokeInlineBlob() {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
  }

  useEffect(() => {
    // R2-04: Monotonic per-visit token ensures leaving and returning to the same document
    // never lets an older in-flight note save clear a fresh draft or release a newer busy state.
    noteVisitTokenRef.current += 1;
    setNoteBody('');
    setNoteError('');
    setNoteBusy(false);
    setDeletingNoteId(null);
    setInspectorTab('details');
  }, [docScopeKey]);

  useEffect(() => {
    dlSeqRef.current += 1;
    dlAbortRef.current?.abort();
    dlAbortRef.current = null;
    setModal(null);
    setPendingSave(null);
    setDownloading(false);
  }, [pageScopeKey]);

  useEffect(() => () => {
    noteVisitTokenRef.current += 1;
    viewSeqRef.current += 1;
    viewAbortRef.current?.abort();
    viewAbortRef.current = null;
    dlSeqRef.current += 1;
    dlAbortRef.current?.abort();
    dlAbortRef.current = null;
    revokeInlineBlob();
  }, []);

  const folderData = folder.data;
  const docData = doc.data;
  const folderMatches = Boolean(
    folderData && docData && (!docData.folderId || String(docData.folderId) === String(folderData.id)),
  );
  const caps = getFolderCapabilities(folderData, { isAdmin: user.isAdmin });

  useEffect(() => {
    viewSeqRef.current += 1;
    viewAbortRef.current?.abort();
    viewAbortRef.current = null;
    revokeInlineBlob();

    if (!folderData || !docData || !folderMatches) return undefined;
    if (!caps.canOpenDocument) {
      setViewer({ state: 'blocked', versionId: activeVersionId, result: { ok: false, kind: caps.documentBlock } });
      return undefined;
    }
    if (waitingForRequestedVersion) {
      setViewer({ state: 'loading', versionId: null, result: null });
      return undefined;
    }
    if (!activeVersionId) {
      setViewer({ state: 'empty', versionId: null, result: null });
      return undefined;
    }

    const ctrl = new AbortController();
    viewAbortRef.current = ctrl;
    const seq = viewSeqRef.current;
    const sessionEpoch = getAuthEpoch();
    const targetFolderId = folderData.id;
    const targetDocId = docData.id;
    const targetVersionId = activeVersionId;
    const fallbackMime = selectedVersion?.mimeType || docData.mimeType;
    const fallbackTitle = docData.title;
    const isCurrent = () => !ctrl.signal.aborted && viewSeqRef.current === seq && getAuthEpoch() === sessionEpoch;

    setViewer({ state: 'loading', versionId: targetVersionId, result: null });

    (async () => {
      try {
        if (!USE_MOCK) {
          const ready = await ensureDeviceAccess({ quiet: true });
          if (!isCurrent()) return;
          if (!ready) {
            setViewer({ state: 'blocked', versionId: targetVersionId, result: { ok: false, kind: 'MISSING_KEY' } });
            return;
          }
        }
        const out = await openVersion({
          folderId: targetFolderId,
          documentId: targetDocId,
          versionId: targetVersionId,
          userId: user.id,
          fallbackMimeType: fallbackMime,
          signal: ctrl.signal,
          authEpoch: sessionEpoch,
        });
        if (!isCurrent()) return;

        if (out.demo) {
          setViewer({ state: 'demo', versionId: targetVersionId, result: { ok: true, demo: true } });
          return;
        }

        const result = getFileVerification(out);
        if (!result.ok) {
          setViewer({ state: 'blocked', versionId: targetVersionId, result });
          return;
        }
        if (result.partial || result.legacy) {
          setViewer({ state: 'hold', versionId: targetVersionId, result });
          return;
        }

        const mime = String(out.metadata?.mimeType || out.blob?.type || fallbackMime || '').toLowerCase();
        const title = out.metadata?.fileName || fallbackTitle;

        if (mime === 'text/plain') {
          const text = await out.blob.text();
          if (!isCurrent()) return;
          setViewer({ state: 'text', versionId: targetVersionId, text, title, result });
          return;
        }

        if (mime === 'application/pdf' || mime === 'image/png' || mime === 'image/jpeg') {
          const buf = await out.blob.arrayBuffer();
          if (!isCurrent()) return;
          const safeBlob = new Blob([buf], { type: mime });
          const url = URL.createObjectURL(safeBlob);
          if (!isCurrent()) {
            URL.revokeObjectURL(url);
            return;
          }
          revokeInlineBlob();
          blobUrlRef.current = url;
          setViewer({
            state: mime === 'application/pdf' ? 'pdf' : 'image',
            versionId: targetVersionId,
            url,
            title,
            result,
          });
          return;
        }

        setViewer({ state: 'unsupported', versionId: targetVersionId, title, result });
      } catch (e) {
        if (e?.name === 'AbortError' || !isCurrent()) return;
        setViewer({
          state: 'blocked',
          versionId: targetVersionId,
          result: { ok: false, kind: classifyError(e) },
        });
      }
    })();

    return () => {
      ctrl.abort();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    user?.id,
    folderData?.id,
    docData?.id,
    docData?.currentVersionId,
    folderMatches,
    caps.canOpenDocument,
    caps.documentBlock,
    waitingForRequestedVersion,
    activeVersionId,
    viewerReload,
  ]);

  function selectVersion(nextVersionId, currentVersionId) {
    setPendingSave(null);
    const next = new URLSearchParams(searchParams);
    if (!nextVersionId || String(nextVersionId) === String(currentVersionId)) {
      next.delete('version');
    } else {
      next.set('version', String(nextVersionId));
    }
    setSearchParams(next, { replace: true });
  }

  async function download(f, d, targetVersionId, targetMime, opener) {
    if (!caps.canOpenDocument || !targetVersionId) return;
    fileActionRef.current = opener;
    if (!USE_MOCK && !(await ensureDeviceAccess())) return;
    dlAbortRef.current?.abort();
    const ctrl = new AbortController();
    dlAbortRef.current = ctrl;
    const reqScope = pageScopeKey;
    const seq = ++dlSeqRef.current;
    const sessionEpoch = getAuthEpoch();
    const isRouteActive = captureRoute();
    const isCurrent = () => !ctrl.signal.aborted
      && activePageScopeRef.current === reqScope
      && dlSeqRef.current === seq
      && isRouteActive();

    setDownloading(true);
    try {
      const res = await downloadVersion({
        folderId: f.id,
        documentId: d.id,
        versionId: targetVersionId,
        fallbackName: d.title,
        fallbackMimeType: targetMime || d.mimeType,
        userId: user.id,
        signal: ctrl.signal,
        authEpoch: sessionEpoch,
        canSave: isCurrent,
      });
      if (res?.aborted || !isCurrent()) return;
      const { confirmSave, ...result } = res;
      if (confirmSave) {
        setPendingSave({ ...result, confirmSave, versionId: targetVersionId });
      }
    } catch (e) {
      if (e?.name === 'AbortError' || !isCurrent()) return;
      toast(staffFileErrorMessage(e, 'Could not download file.'), 'error');
    } finally {
      if (activePageScopeRef.current === reqScope && dlSeqRef.current === seq && getAuthEpoch() === sessionEpoch) {
        setDownloading(false);
      }
    }
  }

  async function submitNote(e) {
    e.preventDefault();
    const trimmed = noteBody.trim();
    if (!caps.canAddNote || noteBusy || !trimmed) return;
    if (Array.from(trimmed).length > 2000) {
      setNoteError('Clinical note must be 2,000 characters or fewer.');
      return;
    }
    const visitToken = noteVisitTokenRef.current;
    const targetDocId = documentId;
    setNoteBusy(true);
    setNoteError('');
    try {
      await api.createDocumentNote(targetDocId, trimmed);
      if (noteVisitTokenRef.current !== visitToken) return;
      setNoteBody('');
      notesState.reload();
      toast('Clinical note added.');
    } catch (err) {
      if (noteVisitTokenRef.current !== visitToken) return;
      setNoteError(err?.message || 'Could not add clinical note.');
    } finally {
      if (noteVisitTokenRef.current === visitToken) {
        setNoteBusy(false);
      }
    }
  }

  async function deleteNote(note) {
    if (deletingNoteId || !canRemoveNote(folderData, user, note)) return;
    const noteId = note.id;
    const visitToken = noteVisitTokenRef.current;
    const targetDocId = documentId;
    setDeletingNoteId(noteId);
    setNoteError('');
    try {
      await api.deleteDocumentNote(targetDocId, noteId);
      if (noteVisitTokenRef.current !== visitToken) return;
      notesState.reload();
      toast('Clinical note removed.');
    } catch (err) {
      if (noteVisitTokenRef.current !== visitToken) return;
      setNoteError(err?.message || 'Could not remove clinical note.');
    } finally {
      if (noteVisitTokenRef.current === visitToken) {
        setDeletingNoteId(null);
      }
    }
  }

  async function remove() {
    if (!caps.canDeleteDocument || deleting) return;
    setDeleting(true);
    setDeleteError('');
    try {
      const res = await api.deleteDocument(documentId);
      toast(res?.status === 'CLEANUP_PENDING' ? 'Document removed; cleanup in progress.' : 'Document deleted.');
      nav(`/folders/${folderId}`);
    } catch (e) {
      setDeleteError(e.message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Async state={doc} page={{ what: 'document', backTo: `/folders/${folderId}`, backLabel: 'Treatment folder' }}>
      {(d) => (
        <Async state={folder} page={{ what: 'folder', backTo: '/folders', backLabel: 'Treatment folders' }}>
          {(f) => {
            if (d.folderId && String(d.folderId) !== String(f.id)) {
              return (
                <>
                  <PageHeader title="Document folder mismatch" />
                  <Notice tone="danger" action={<Button size="sm" to={`/folders/${d.folderId}/documents/${d.id}`}>Open in folder</Button>}>
                    This document belongs to a different treatment folder.
                  </Notice>
                </>
              );
            }

            const isHistorical = Boolean(activeVersionId && d.currentVersionId && String(activeVersionId) !== String(d.currentVersionId));
            const activeVersionNumber = selectedVersion?.number ?? d.currentVersion ?? 1;
            const activeMime = viewer.result?.metadata?.mimeType ?? selectedVersion?.mimeType ?? d.mimeType;
            const activeSize = viewer.result?.metadata?.size ?? selectedVersion?.size ?? d.size;
            const activeAuthor = selectedVersion?.updatedBy ?? d.uploadedBy ?? '—';
            const activeRecordedAt = selectedVersion?.createdAt ?? d.updatedAt;
            const downloadDisabled = downloading || !activeVersionId || !caps.canOpenDocument;

            const statusTone = viewer.result?.demo
              ? 'info'
              : viewer.result?.ok && !viewer.result?.partial && !viewer.result?.legacy
                ? 'ok'
                : viewer.result?.kind === 'INTEGRITY_ERROR'
                  ? 'danger'
                  : 'warn';

            async function goUploadVersion() {
              if (caps.canUploadVersion && await ensureDeviceAccess()) nav(`/folders/${f.id}/upload?documentId=${d.id}`);
            }

            return (
              <>
                <nav className="breadcrumbs" aria-label="Breadcrumb">
                  <Link to="/folders">Treatment folders</Link>
                  <span aria-hidden="true">/</span>
                  <Link to={`/folders/${f.id}`}>{f.name}</Link>
                  <span aria-hidden="true">/</span>
                  <span className="mono">v{activeVersionNumber}</span>
                </nav>

                <PageHeader
                  title={d.title}
                  sub={(
                    <span className="folder-meta">
                      <span>{d.categoryLabel}</span>
                      {f.patientRef && <span>Patient <span className="mono">{f.patientRef}</span></span>}
                      {f.treatmentRef && <span>Episode <span className="mono">{f.treatmentRef}</span></span>}
                    </span>
                  )}
                >
                  <RestrictedButton
                    allowed={caps.canUploadVersion}
                    reason={caps.uploadVersionReason}
                    variant="primary"
                    onClick={goUploadVersion}
                  >
                    <Icon name="upload" size={15} />
                    <span>Upload version</span>
                  </RestrictedButton>
                  <RestrictedButton
                    allowed={caps.canEditDocument}
                    reason={caps.editDocumentReason}
                    onClick={() => setModal('edit')}
                  >
                    <Icon name="edit" size={15} />
                    <span>Edit details</span>
                  </RestrictedButton>
                  <RestrictedButton
                    allowed={caps.canDeleteDocument}
                    reason={caps.deleteDocumentReason}
                    variant="danger"
                    onClick={() => { setDeleteError(''); setModal('delete'); }}
                  >
                    <Icon name="trash" size={15} />
                    <span>Delete</span>
                  </RestrictedButton>
                </PageHeader>

                <div className="doc-workspace">
                  <section className="viewer-pane" aria-label="Clinical document viewer">
                    <header className="viewer-toolbar">
                      <div className="viewer-toolbar__meta">
                        <strong className="mono">Version {activeVersionNumber}</strong>
                        <StatusBadge status={isHistorical ? 'VIEWING' : 'CURRENT'} />
                        {viewer.state !== 'loading' && viewer.result && !viewer.result.demo && (
                          <Badge tone={statusTone}>{verificationLabel(viewer.result)}</Badge>
                        )}
                        {isHistorical && (
                          <button
                            type="button"
                            className="linkbtn linkbtn--compact"
                            onClick={() => selectVersion(d.currentVersionId, d.currentVersionId)}
                          >
                            Return to current
                          </button>
                        )}
                      </div>
                      <div className="viewer-toolbar__actions">
                        {versionRows.length >= 2 && (
                          <RestrictedButton allowed={caps.canOpenDocument} reason={caps.openDocumentReason}
                            size="sm" to={`/folders/${f.id}/documents/${d.id}/compare`}>
                            <Icon name="columns" size={14} />
                            <span>Compare</span>
                          </RestrictedButton>
                        )}
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={downloadDisabled}
                          onClick={(e) => download(f, d, activeVersionId, activeMime, e.currentTarget)}
                        >
                          <Icon name="download" size={15} />
                          <span>{downloading ? 'Downloading…' : 'Download'}</span>
                        </Button>
                      </div>
                    </header>

                    <div className="viewer-canvas">
                      {viewer.state === 'loading' && (
                        <div className="viewer-state-card" role="status" aria-live="polite">
                          <span className="spinner" aria-hidden="true" />
                          <strong>Opening clinical record…</strong>
                        </div>
                      )}

                      {viewer.state === 'demo' && (
                        <article className="sample-sheet" aria-label={`Sample clinical record: ${d.title}`}>
                          <header className="sample-sheet__head">
                            <div>
                              <span className="sample-sheet__kicker">MedKey · Clinical Document Record</span>
                              <h2>{d.title}</h2>
                            </div>
                          </header>

                          <dl className="sample-sheet__grid">
                            <div>
                              <dt>Category</dt>
                              <dd>{d.categoryLabel || '—'}</dd>
                            </div>
                            <div>
                              <dt>Document version</dt>
                              <dd className="mono">v{activeVersionNumber}{isHistorical ? ' (Historical)' : ' (Current)'}</dd>
                            </div>
                            <div>
                              <dt>Patient code</dt>
                              <dd className="mono">{f.patientRef || '—'}</dd>
                            </div>
                            <div>
                              <dt>Episode code</dt>
                              <dd className="mono">{f.treatmentRef || '—'}</dd>
                            </div>
                            <div>
                              <dt>Treatment folder</dt>
                              <dd>{f.name} <span className="mono">({f.code})</span></dd>
                            </div>
                            <div>
                              <dt>Uploaded by</dt>
                              <dd>{activeAuthor}</dd>
                            </div>
                            <div>
                              <dt>Recorded timestamp</dt>
                              <dd className="tabular">{fmtDateTime(activeRecordedAt)}</dd>
                            </div>
                            <div>
                              <dt>Format &amp; size</dt>
                              <dd className="tabular">{fmtType(activeMime, d.title)} · {fmtSize(activeSize)}</dd>
                            </div>
                          </dl>
                        </article>
                      )}

                      {viewer.state === 'pdf' && viewer.url && (
                        <iframe
                          title={viewer.title || d.title}
                          src={viewer.url}
                          className="viewer-pdf-frame"
                        />
                      )}

                      {viewer.state === 'image' && viewer.url && (
                        <div className="viewer-image-stage">
                          <img className="viewer-image" src={viewer.url} alt={viewer.title || d.title} />
                        </div>
                      )}

                      {viewer.state === 'text' && (
                        <pre className="viewer-text">{viewer.text}</pre>
                      )}

                      {viewer.state === 'hold' && (
                        <div className="viewer-state-card">
                          <FileVerification result={viewer.result} />
                          <p className="muted-note">Inline preview is held when verification metadata is incomplete. You can review and save a copy to your workstation.</p>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={downloadDisabled}
                            onClick={(e) => download(f, d, activeVersionId, activeMime, e.currentTarget)}
                          >
                            <Icon name="download" size={14} />
                            <span>Review &amp; download</span>
                          </Button>
                        </div>
                      )}

                      {viewer.state === 'unsupported' && (
                        <div className="viewer-state-card">
                          <FileVerification result={viewer.result} />
                          <p className="muted-note">
                            {fmtType(activeMime, viewer.title || d.title)} files open outside the browser. Download to view on your workstation.
                          </p>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={downloadDisabled}
                            onClick={(e) => download(f, d, activeVersionId, activeMime, e.currentTarget)}
                          >
                            <Icon name="download" size={14} />
                            <span>Download file</span>
                          </Button>
                        </div>
                      )}

                      {viewer.state === 'blocked' && (
                        <div className="viewer-state-card">
                          <FileVerification result={viewer.result} />
                          {caps.canOpenDocument && viewer.result?.kind !== 'ROTATING' && viewer.result?.kind !== 'INTEGRITY_ERROR' && (
                            <Button size="sm" onClick={() => setViewerReload((n) => n + 1)}>
                              <Icon name="refresh" size={14} />
                              <span>Retry</span>
                            </Button>
                          )}
                        </div>
                      )}

                      {viewer.state === 'empty' && (
                        <div className="viewer-state-card">
                          <strong>No document version available</strong>
                        </div>
                      )}
                    </div>
                  </section>

                  <aside className="inspector-rail" aria-label="Document metadata, versions, and notes">
                    <div className="inspector-tabs" role="tablist" aria-label="Document inspector">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={inspectorTab === 'details'}
                        className={`inspector-tab${inspectorTab === 'details' ? ' is-active' : ''}`}
                        onClick={() => setInspectorTab('details')}
                      >
                        Details
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={inspectorTab === 'notes'}
                        className={`inspector-tab${inspectorTab === 'notes' ? ' is-active' : ''}`}
                        onClick={() => setInspectorTab('notes')}
                      >
                        <span>Notes</span>
                        <span className="inspector-tab__count tabular">{(notesState.data ?? []).length}</span>
                      </button>
                    </div>

                    {inspectorTab === 'details' ? (
                      <>
                        <section className="inspector-card">
                          <h2>Record details</h2>
                          <dl className="inspector-kv">
                            <div>
                              <dt>Category</dt>
                              <dd>{d.categoryLabel || '—'}</dd>
                            </div>
                            <div>
                              <dt>File type</dt>
                              <dd>{fmtType(activeMime, viewer.result?.metadata?.fileName ?? d.title)}</dd>
                            </div>
                            <div>
                              <dt>Size</dt>
                              <dd className="tabular">{fmtSize(activeSize)}</dd>
                            </div>
                            <div>
                              <dt>Uploaded by</dt>
                              <dd>{activeAuthor}</dd>
                            </div>
                            <div>
                              <dt>Created</dt>
                              <dd className="tabular">{fmtDate(d.createdAt)}</dd>
                            </div>
                            <div>
                              <dt>Updated</dt>
                              <dd className="tabular">{fmtDate(activeRecordedAt)}</dd>
                            </div>
                          </dl>
                        </section>

                        <section className="inspector-card">
                          <div className="inspector-card__head">
                            <h2>Versions</h2>
                            <span className="inspector-card__links">
                              {versionRows.length >= 2 && (
                                <Link className="linkbtn linkbtn--compact" to={`/folders/${f.id}/documents/${d.id}/compare`}>
                                  Compare
                                </Link>
                              )}
                              <Link className="linkbtn linkbtn--compact" to={`/folders/${f.id}/documents/${d.id}/versions`}>
                                <span>All</span>
                                <Icon name="chevron-right" size={14} />
                              </Link>
                            </span>
                          </div>

                          {vers.loading && !vers.data ? (
                            <p className="muted-note">Loading versions…</p>
                          ) : versionRows.length === 0 ? (
                            <p className="muted-note">Version {d.currentVersion ?? 1}</p>
                          ) : (
                            <div className="version-timeline" role="list" aria-label="Document versions">
                              {versionRows.map((v) => {
                                const isCurrentVer = String(v.id) === String(d.currentVersionId);
                                const isViewingVer = String(v.id) === String(activeVersionId);
                                return (
                                  <button
                                    key={v.id}
                                    type="button"
                                    role="listitem"
                                    className={`version-step${isViewingVer ? ' is-selected' : ''}`}
                                    aria-current={isViewingVer ? 'true' : undefined}
                                    onClick={() => selectVersion(v.id, d.currentVersionId)}
                                  >
                                    <div className="version-step__top">
                                      <strong className="mono">v{v.number}</strong>
                                      <span className="version-step__badges">
                                        {isCurrentVer && <StatusBadge status="CURRENT" />}
                                        {!isCurrentVer && isViewingVer && <StatusBadge status="VIEWING" />}
                                      </span>
                                    </div>
                                    <span className="version-step__meta">
                                      <span>{v.updatedBy || '—'}</span>
                                      <span className="tabular">{fmtDate(v.createdAt)}</span>
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </section>
                      </>
                    ) : (
                      <section className="inspector-card notes-panel" role="tabpanel" aria-label="Clinical notes">
                        <h2>Clinical notes</h2>

                        {notesState.loading && !notesState.data ? (
                          <p className="muted-note">Loading notes…</p>
                        ) : notesState.error ? (
                          <Notice tone="danger">{notesState.error.message || 'Could not load clinical notes.'}</Notice>
                        ) : (notesState.data ?? []).length === 0 ? (
                          <p className="muted-note">No clinical notes yet.</p>
                        ) : (
                          <ul className="notes-list">
                            {(notesState.data ?? []).map((note) => (
                              <li key={note.id} className="note-item">
                                <div className="note-item__head">
                                  <span className="note-item__author">
                                    <strong>{note.authorName}</strong>
                                    {note.authorRole && <RoleBadge role={note.authorRole} />}
                                  </span>
                                  {canRemoveNote(folderData, user, note) && (
                                    <button
                                      type="button"
                                      className="linkbtn linkbtn--compact note-item__del"
                                      disabled={deletingNoteId === note.id}
                                      onClick={() => deleteNote(note)}
                                    >
                                      {deletingNoteId === note.id ? 'Removing…' : 'Delete'}
                                    </button>
                                  )}
                                </div>
                                <p className="note-item__body">{note.body}</p>
                                <span className="note-item__time tabular">{fmtDateTime(note.createdAt)}</span>
                              </li>
                            ))}
                          </ul>
                        )}

                        <form className="note-composer" onSubmit={submitNote}>
                          <label htmlFor="clinical-note-input" className="sr-only">Add clinical note</label>
                          <textarea
                            id="clinical-note-input"
                            className="textarea note-composer__input"
                            rows={3}
                            maxLength={2000}
                            placeholder={caps.canAddNote ? 'Add clinical note…' : caps.addNoteReason}
                            value={noteBody}
                            disabled={!caps.canAddNote || noteBusy}
                            onChange={(e) => setNoteBody(e.target.value)}
                          />
                          {noteError && <div className="field-err" role="alert">{noteError}</div>}
                          <div className="note-composer__foot">
                            <span className="muted-note tabular">{Array.from(noteBody.trim()).length}/2000</span>
                            <RestrictedButton
                              allowed={caps.canAddNote}
                              reason={caps.addNoteReason}
                              variant="primary"
                              size="sm"
                              type="submit"
                              disabled={caps.canAddNote ? (noteBusy || !noteBody.trim()) : false}
                            >
                              {noteBusy ? 'Adding…' : 'Add note'}
                            </RestrictedButton>
                          </div>
                        </form>
                      </section>
                    )}
                  </aside>
                </div>

                {caps.canOpenDocument && pendingSave && String(pendingSave.versionId) === String(activeVersionId) && (
                  <ConfirmUnverifiedDownload
                    result={pendingSave}
                    onClose={() => setPendingSave(null)}
                    returnFocusTo={fileActionRef.current}
                  />
                )}

                {modal === 'edit' && caps.canEditDocument && (
                  <EditMeta
                    doc={d}
                    onClose={() => setModal(null)}
                    onDone={() => { setModal(null); doc.reload(); }}
                  />
                )}

                {modal === 'delete' && caps.canDeleteDocument && (
                  <Modal
                    title={`Delete “${d.title}”?`}
                    lead="All versions of this document will be permanently removed."
                    busy={deleting}
                    onClose={() => setModal(null)}
                  >
                    {deleteError && <Notice tone="danger">{deleteError}</Notice>}
                    <div className="form-actions">
                      <Button disabled={deleting} onClick={() => setModal(null)}>Cancel</Button>
                      <Button variant="danger solid" disabled={deleting} onClick={remove}>
                        <Icon name="trash" size={15} />
                        <span>{deleting ? 'Deleting…' : 'Delete document'}</span>
                      </Button>
                    </div>
                  </Modal>
                )}
              </>
            );
          }}
        </Async>
      )}
    </Async>
  );
}

export function EditMeta({ doc, onClose, onDone }) {
  const toast = useToast();
  const [title, setTitle] = useState(doc.title ?? '');
  const [category, setCategory] = useState(normalizeCategoryValue(doc.category));
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  const documentName = title.trim();
  const titleError = Array.from(documentName).length > 255 ? 'Use 255 characters or fewer for the document title.' : '';

  async function save(e) {
    e.preventDefault();
    if (busy || !documentName || titleError) return;
    setSaveError('');
    setBusy(true);
    try {
      const payload = USE_MOCK
        ? { title: documentName, category: CATEGORY_OPTIONS.find((c) => c.value === category)?.label ?? category }
        : { documentName, category };
      await api.updateDocumentMetadata(doc.id, payload);
      toast('Document updated.');
      onDone();
    } catch (x) {
      setSaveError(x?.message || 'Could not save changes. Please try again.');
      setBusy(false);
    }
  }

  return (
    <Modal title="Edit title and category" onClose={onClose} busy={busy}>
      <form onSubmit={save}>
        <Field label="Document title" htmlFor="et" error={titleError}>
          <input id="et" className="input" required autoFocus data-initial-focus value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Category" htmlFor="ec">
          <select id="ec" className="select" value={category} onChange={(e) => setCategory(e.target.value)}>
            {CATEGORY_OPTIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        </Field>
        {saveError && <Notice tone="danger">{saveError}</Notice>}
        <div className="form-actions">
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || !documentName || !!titleError}>
            {busy ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
