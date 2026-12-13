import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { nDoc, nFolder } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { classifyError, ConfirmUnverifiedDownload, FileVerification } from '../components/FileVerification';
import { Async, Button, Field, Modal, Notice, PageHeader, StatusBadge } from '../components/ui';
import { Icon } from '../components/Icons';
import { useRouteGuard, useToast } from '../components/Providers';
import { downloadVersion, getFileVerification, openVersion } from '../services/documents';
import { CATEGORY_OPTIONS, SAFE_PREVIEW_MIMES, normalizeCategoryValue } from '../utils/constants';
import { fmtDate, fmtSize, fmtType, saveBlob } from '../utils/format';
import { rememberFolder, useAsync } from '../utils/hooks';
import { canWrite } from './FolderDetail';

export default function DocumentDetails() {
  const { folderId, documentId } = useParams();
  const { user } = useAuth();
  const nav = useNavigate();
  const location = useLocation();
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const toast = useToast();
  const captureRoute = useRouteGuard();


  const scopeKey = `${user?.id ?? ''}:${folderId}:${documentId}:${location.key}`;
  const folder = useAsync(() => api.getFolder(folderId).then(nFolder), [folderId]);
  const doc = useAsync(() => api.getDocument(documentId).then(nDoc), [documentId]);
  useEffect(() => {
    if (folder.data?.id && doc.data && (!doc.data.folderId || String(doc.data.folderId) === String(folder.data.id))) {
      rememberFolder(folder.data.id);
    }
  }, [folder.data?.id, doc.data]);

  const [busy, setBusy] = useState('');
  const [verification, setVerification] = useState(null);
  const [preview, setPreview] = useState(null);
  const [modal, setModal] = useState(null);
  const [pendingSave, setPendingSave] = useState(null);

  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const opSeqRef = useRef(0);
  const abortRef = useRef(null);
  const previewUrlRef = useRef(null);
  const fileActionRef = useRef(null);

  useEffect(() => {
    opSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreview(null);
    setVerification(null);
    setModal(null);
    setPendingSave(null);
    setBusy('');
  }, [scopeKey]);

  useEffect(() => () => {
    opSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
  }, []);

  function closePreview() {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreview(null);
  }

  async function download(f, d, opener) {
    fileActionRef.current = opener;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const reqScope = scopeKey;
    const seq = ++opSeqRef.current;
    const sessionEpoch = getAuthEpoch();
    const isRouteActive = captureRoute();
    const isCurrent = () => !ctrl.signal.aborted && activeScopeRef.current === reqScope && opSeqRef.current === seq && isRouteActive();
    const record = (result) => setVerification({ versionId: d.currentVersionId, result });
    setBusy('download');
    try {
      const res = await downloadVersion({
        folderId: f.id,
        documentId: d.id,
        versionId: d.currentVersionId,
        fallbackName: d.title,
        fallbackMimeType: d.mimeType,
        userId: user.id,
        signal: ctrl.signal,
        authEpoch: sessionEpoch,
        canSave: isCurrent,
      });
      if (res?.aborted || !isCurrent()) return;
      const { confirmSave, ...result } = res;
      record(result);
      if (confirmSave) setPendingSave({ ...result, confirmSave, versionId: d.currentVersionId });
    } catch (e) {
      if (e?.name === 'AbortError' || !isCurrent()) return;
      record({ ok: false, kind: classifyError(e), error: e.message });
    } finally {
      if (activeScopeRef.current === reqScope && opSeqRef.current === seq && getAuthEpoch() === sessionEpoch) setBusy('');
    }
  }

  async function openPreview(f, d, opener) {
    fileActionRef.current = opener;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const reqScope = scopeKey;
    const seq = ++opSeqRef.current;
    const sessionEpoch = getAuthEpoch();
    const isRouteActive = captureRoute();
    const isCurrent = () => !ctrl.signal.aborted && activeScopeRef.current === reqScope && opSeqRef.current === seq && isRouteActive();
    const record = (result) => setVerification({ versionId: d.currentVersionId, result });
    setBusy('preview');
    try {
      const out = await openVersion({
        folderId: f.id,
        documentId: d.id,
        versionId: d.currentVersionId,
        userId: user.id,
        fallbackMimeType: d.mimeType,
        signal: ctrl.signal,
        authEpoch: sessionEpoch,
      });
      if (!isCurrent()) return;
      if (out.demo) {
        record({ demo: true, error: 'Use Verify & download to save the sample file.' });
        return;
      }
      const result = getFileVerification(out);
      record(result);
      const mime = String(out.metadata?.mimeType || out.blob?.type || '').toLowerCase();
      const title = out.metadata?.fileName || d.title;

      if (mime === 'application/pdf') {
        setPreview({
          kind: 'pdf',
          blob: out.blob,
          title,
          result,
          canSave: isCurrent,
          versionId: d.currentVersionId,
        });
        return;
      }
      if (!SAFE_PREVIEW_MIMES.has(mime)) {
        record({ ...result, error: 'Use Verify & download to open this format in an application on your device.' });
        return;
      }
      if (mime === 'text/plain') {
        const text = await out.blob.text();
        if (!isCurrent()) return;
        setPreview({ kind: 'text', text, title, result });
        return;
      }
      const buf = await out.blob.arrayBuffer();
      if (!isCurrent()) return;
      const safeBlob = new Blob([buf], { type: mime });
      const url = URL.createObjectURL(safeBlob);
      if (!isCurrent()) {
        URL.revokeObjectURL(url);
        return;
      }
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = url;
      setPreview({ kind: 'image', url, title, result });
    } catch (e) {
      if (e?.name === 'AbortError' || !isCurrent()) return;
      record({ ok: false, kind: classifyError(e), error: e.message });
    } finally {
      if (activeScopeRef.current === reqScope && opSeqRef.current === seq && getAuthEpoch() === sessionEpoch) setBusy('');
    }
  }

  async function remove() {
    if (deleting) return;
    setDeleting(true);
    setDeleteError('');
    try {
      const res = await api.deleteDocument(documentId);
      if (res?.status === 'CLEANUP_PENDING') {
        toast('Document removed from folder; background ciphertext cleanup is retrying automatically.', 'error');
      } else {
        toast('Document and all versions deleted.');
      }
      nav(`/folders/${folderId}`);
    } catch (e) {
      setDeleteError(e.message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Async state={doc}>
      {(d) => (
        <Async state={folder}>
          {(f) => {
            if (d.folderId && String(d.folderId) !== String(f.id)) {
              return (
                <>
                  <PageHeader title="Document folder mismatch" sub="This document does not belong to the requested treatment folder." />
                  <Notice tone="danger" action={<Button size="sm" to={`/folders/${d.folderId}/documents/${d.id}`}>Open in actual folder</Button>}>
                    Refused to display this document under <b>{f.name}</b> because its clinical record belongs to another treatment folder.
                  </Notice>
                </>
              );
            }

            const w = f.permissions?.updateDocument ?? canWrite(f.role);
            const verificationResult = verification?.versionId === d.currentVersionId ? verification?.result : null;
            const mime = String(verificationResult?.metadata?.mimeType || d.mimeType || '').toLowerCase();
            const pdf = mime === 'application/pdf';
            const unknown = !mime || mime === 'application/octet-stream';
            const canPreview = SAFE_PREVIEW_MIMES.has(mime) || unknown;
            const rotating = String(f.cryptoState).toUpperCase() !== 'READY';
            const actionDisabled = !!busy || !d.currentVersionId || rotating;
            const current = verificationResult ?? (rotating ? { kind: 'ROTATING' } : null);
            return (
              <>
                <nav className="breadcrumbs" aria-label="Breadcrumb">
                  <Link to="/folders">Treatment folders</Link><span aria-hidden="true">/</span><Link to={`/folders/${f.id}`}>{f.name}</Link>
                </nav>
                <PageHeader title={d.title} sub={`${d.categoryLabel}${d.currentVersion ? ` · Version ${d.currentVersion}` : ''}`} />
                <section className="record-actions" aria-labelledby="open-file">
                  <h2 id="open-file">Open clinical file</h2>
                  <div className="head-actions">
                    <Button variant="primary" disabled={actionDisabled} onClick={(e) => download(f, d, e.currentTarget)}>
                      <Icon name="download" size={15} />
                      {busy === 'download' ? 'Verifying file…' : 'Verify & download'}
                    </Button>
                    {canPreview && (
                      <Button disabled={actionDisabled} onClick={(e) => openPreview(f, d, e.currentTarget)}>
                        <Icon name="eye" size={15} />
                        {busy === 'preview' ? 'Opening preview…' : 'Preview on this device'}
                      </Button>
                    )}
                  </div>
                  {pdf && <p className="muted-note">Open the downloaded file in your hospital’s PDF reader.</p>}
                  {unknown && !rotating && <p className="muted-note">MedShare identifies the file type after decryption. PDFs and other formats open in a local application.</p>}
                  <FileVerification result={current} returnTo={location.pathname} technical />
                </section>

                <section className="record-metadata" aria-labelledby="file-details">
                  <div className="card-head-row gap-b-md">
                    <h2 id="file-details">File details</h2>
                    <div className="head-actions">
                      <Button to={`/folders/${f.id}/documents/${d.id}/versions`}>Version history</Button>
                      {w && (
                        <details className="action-menu">
                          <summary className="btn">Manage document</summary>
                          <div className="action-menu-items">
                            {!rotating && <Button to={`/folders/${f.id}/upload?documentId=${d.id}`}>Upload new version</Button>}
                            <Button onClick={() => setModal('edit')}>Edit title &amp; category</Button>
                            {f.role === 'OWNER' && <Button variant="danger" onClick={() => { setDeleteError(''); setModal('delete'); }}>Delete document</Button>}
                          </div>
                        </details>
                      )}
                    </div>
                  </div>
                  <dl className="kv-list">
                    {[
                      ['File type', fmtType(verificationResult?.metadata?.mimeType ?? d.mimeType, verificationResult?.metadata?.fileName ?? d.title)],
                      ['File size', fmtSize(verificationResult?.metadata?.size ?? d.size)],
                      ['Uploaded by', d.uploadedBy],
                      ['Created on', fmtDate(d.createdAt)],
                      ['Last updated', fmtDate(d.updatedAt)],
                    ].map(([key, value]) => <div className="kv" key={key}><dt>{key}</dt><dd>{value ?? '—'}</dd></div>)}
                    {d.status !== 'AVAILABLE' && <div className="kv"><dt>Status</dt><dd><StatusBadge status={d.status} /></dd></div>}
                  </dl>
                </section>

                {pendingSave && pendingSave.versionId === d.currentVersionId && (
                  <ConfirmUnverifiedDownload result={pendingSave} onClose={() => setPendingSave(null)} returnFocusTo={fileActionRef.current} />
                )}

                {preview && (
                  <Modal
                    title={preview.kind === 'pdf' ? 'PDF ready to save' : `Preview · ${preview.title}`}
                    lead={preview.kind === 'pdf' ? 'Review the verification result before saving the PDF and opening it in your hospital’s PDF reader.' : undefined}
                    wide
                    onClose={closePreview}
                    returnFocusTo={fileActionRef.current}
                  >
                    <FileVerification result={preview.result} />
                    {preview.kind === 'image' && (
                      <img className="preview-img" src={preview.url} alt={preview.title} />
                    )}
                    {preview.kind === 'text' && (
                      <pre className="preview-pre">
                        {preview.text}
                      </pre>
                    )}
                    <div className="form-actions">
                      <Button data-initial-focus variant={preview.kind === 'pdf' ? undefined : 'primary'} onClick={closePreview}>Close</Button>
                      {preview.kind === 'pdf' && (preview.result.ok || preview.result.partial || preview.result.legacy) && (
                        <Button
                          variant="primary"
                          onClick={() => {
                            if (!preview.canSave() || d.currentVersionId !== preview.versionId) return;
                            saveBlob(preview.blob, preview.title);
                            closePreview();
                          }}
                        >
                          <Icon name="download" size={15} />
                          <span>{preview.result.partial || preview.result.legacy ? 'Save anyway' : 'Save verified PDF'}</span>
                        </Button>
                      )}
                    </div>
                  </Modal>
                )}

                {modal === 'edit' && (
                  <EditMeta doc={d} onClose={() => setModal(null)} onDone={() => { setModal(null); doc.reload(); }} />
                )}

                {modal === 'delete' && (
                  <Modal
                    title={`Delete “${d.title}”?`}
                    lead={`All encrypted versions of “${d.title}” in ${f.name} will be permanently removed. This cannot be undone.`}
                    busy={deleting}
                    onClose={() => setModal(null)}
                  >
                    {deleteError && <Notice tone="danger">{deleteError}</Notice>}
                    <div className="form-actions">
                      <Button disabled={deleting} onClick={() => setModal(null)}>Cancel</Button>
                      <Button variant="danger solid" disabled={deleting} onClick={remove}>
                        <Icon name="trash" size={15} />
                        <span>Delete all versions</span>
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
      toast('Document metadata updated.');
      onDone();
    } catch (x) {
      setSaveError(x?.message || 'Couldn’t save the document changes. Try again.');
      setBusy(false);
    }
  }

  return (
    <Modal title="Edit title and category" lead="Updates display metadata only. Changing file contents requires uploading a new encrypted version." onClose={onClose} busy={busy}>
      <form onSubmit={save}>
        <Field label="Document title" htmlFor="et" error={titleError}>
          <input id="et" className="input" required autoFocus data-initial-focus value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Document category" htmlFor="ec">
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
