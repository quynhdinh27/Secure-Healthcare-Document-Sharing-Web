import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { nDoc, nFolder } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { useDeviceAccess } from '../components/DeviceAccessProvider';
import { Async, Button, ErrorState, Field, Loading, Notice, PageHeader, RoleBadge } from '../components/ui';
import { Icon } from '../components/Icons';
import { useToast } from '../components/Providers';
import { uploadNewDocument, uploadNewVersion } from '../services/documents';
import { ACCEPT, CATEGORY_OPTIONS, MAX_CIPHERTEXT_BYTES } from '../utils/constants';
import { fmtSize } from '../utils/format';
import { useAsync } from '../utils/hooks';
import { getFolderCapabilities } from '../utils/permissions';

export default function UploadDocument() {
  const { folderId } = useParams();
  const [sp] = useSearchParams();
  const documentId = sp.get('documentId');
  const { user } = useAuth();
  const { ensureDeviceAccess } = useDeviceAccess();
  const nav = useNavigate();
  const toast = useToast();
  const input = useRef(null);
  const choose = useRef(null);
  const folder = useAsync(() => api.getFolder(folderId).then(nFolder), [folderId]);
  const caps = getFolderCapabilities(folder.data, { isAdmin: user.isAdmin });
  const writable = documentId ? caps.canUploadVersion : caps.canUpload;
  const reason = documentId ? caps.uploadVersionReason : caps.uploadReason;
  const doc = useAsync(
    () => (writable && documentId ? api.getDocument(documentId).then(nDoc) : Promise.resolve(null)),
    [folderId, documentId, writable],
  );

  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('');
  const [file, setFile] = useState(null);
  const [over, setOver] = useState(false);
  const [step, setStep] = useState(null);
  const [err, setErr] = useState('');
  const [fileError, setFileError] = useState('');
  const [busy, setBusy] = useState(false);

  const scopeKey = `${user?.id ?? ''}:${folderId}:${documentId ?? ''}`;
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const submitSeqRef = useRef(0);
  const abortRef = useRef(null);

  useEffect(() => {
    submitSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setTitle('');
    setCategory('');
    setFile(null);
    setErr('');
    setFileError('');
    setBusy(false);
    setOver(false);
    setStep(null);
    if (input.current) input.current.value = '';
  }, [scopeKey]);

  useEffect(() => () => {
    submitSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const maxCiphertextBytes = folder.data?.maxCiphertextBytes ?? MAX_CIPHERTEXT_BYTES;
  const headroomBytes = maxCiphertextBytes > 2 * 1024 * 1024 ? 1024 * 1024 : 64 * 1024;
  const maxPlaintextBytes = Math.max(1, maxCiphertextBytes - headroomBytes);

  const clearSelection = () => {
    setFile(null);
    if (input.current) input.current.value = '';
  };

  const pickFile = (f) => {
    if (!f || busy) return;
    setFileError('');
    if (!/\.(pdf|jpe?g|png)$/i.test(f.name)) {
      clearSelection();
      return setFileError('Choose a PDF, JPG, or PNG file.');
    }
    if (f.size > maxPlaintextBytes) {
      clearSelection();
      return setFileError(`Maximum file size is ${fmtSize(maxPlaintextBytes)}.`);
    }
    setFile(f);
  };

  const folderPath = `/folders/${folderId}`;
  const matchingTarget = !doc.data?.folderId || String(doc.data.folderId) === String(folderId);
  const cancelTo = documentId && doc.data?.currentVersionId && matchingTarget
    ? `${folderPath}/documents/${documentId}` : folderPath;
  const canSubmit = writable && file && !fileError && file.size <= maxPlaintextBytes
    && (documentId ? matchingTarget && doc.data?.currentVersionId : title.trim() && category);

  async function submit(e) {
    e.preventDefault();
    if (busy || !canSubmit) return;
    if (!(await ensureDeviceAccess())) return;

    setBusy(true);
    setStep({ completed: 0, label: 'Preparing upload…' });
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const reqScope = scopeKey;
    const seq = ++submitSeqRef.current;
    const sessionEpoch = getAuthEpoch();
    const isCurrent = () => !ctrl.signal.aborted
      && activeScopeRef.current === reqScope
      && submitSeqRef.current === seq
      && getAuthEpoch() === sessionEpoch;
    let checkedPolicy = USE_MOCK;
    const onStepSafe = (message) => {
      if (!isCurrent()) return;
      if (message === 'Verifying signed folder policy…') {
        checkedPolicy = true;
        setStep({ completed: 1, label: 'Preparing document…' });
        return;
      }
      if (message === 'Encrypting on this device…') {
        if (checkedPolicy) setStep({ completed: 1, label: 'Preparing document…' });
        return;
      }
      if (message.startsWith('Uploading')) {
        setStep({ completed: 2, label: 'Uploading…' });
      }
    };
    setErr('');
    try {
      if (documentId) {
        if (doc.data?.folderId && String(doc.data.folderId) !== String(folderId)) {
          throw new Error('This document does not belong to this folder.');
        }
        await uploadNewVersion({
          folderId,
          documentId,
          baseVersionId: doc.data.currentVersionId,
          file,
          userId: user.id,
          onStep: onStepSafe,
          signal: ctrl.signal,
          authEpoch: sessionEpoch,
        });
        if (!isCurrent()) return;
        toast('New version uploaded.');
        nav(`/folders/${folderId}/documents/${documentId}`);
      } else {
        const r = await uploadNewDocument({
          folderId,
          title: title.trim(),
          category,
          file,
          userId: user.id,
          onStep: onStepSafe,
          signal: ctrl.signal,
          authEpoch: sessionEpoch,
        });
        if (!isCurrent()) return;
        toast('Document uploaded.');
        nav(r?.documentId ? `/folders/${folderId}/documents/${r.documentId}` : `/folders/${folderId}`);
      }
    } catch (x) {
      if (x?.name === 'AbortError' || !isCurrent()) return;
      setErr(x.message);
    } finally {
      if (isCurrent()) {
        setBusy(false);
        setStep(null);
      }
    }
  }

  return (
    <Async state={folder} page={{ what: 'folder', backTo: '/folders', backLabel: 'Treatment folders' }}>
      {(f) => (
        <>
          <nav className="breadcrumbs" aria-label="Breadcrumb">
            <Link to="/folders">Treatment folders</Link>
            <span aria-hidden="true">/</span>
            <Link to={folderPath}>{f.name}</Link>
            {documentId && doc.data && matchingTarget && (
              <>
                <span aria-hidden="true">/</span>
                <Link to={`${folderPath}/documents/${documentId}`}>{doc.data.title}</Link>
              </>
            )}
          </nav>

          <PageHeader title={documentId ? 'Upload new version' : 'Upload document'} />

          <section className="case-banner" aria-label="Target folder context">
            <dl className="case-strip">
              <div className="case-strip__cell">
                <dt>Treatment folder</dt>
                <dd>{f.name}</dd>
              </div>
              <div className="case-strip__cell">
                <dt>Patient code</dt>
                <dd className="mono">{f.patientRef || '—'}</dd>
              </div>
              <div className="case-strip__cell">
                <dt>Episode code</dt>
                <dd className="mono">{f.treatmentRef || '—'}</dd>
              </div>
              <div className="case-strip__cell">
                <dt>{documentId && doc.data && matchingTarget ? 'Target record' : 'Folder code'}</dt>
                <dd className={documentId && doc.data && matchingTarget ? undefined : 'mono'}>
                  {documentId && doc.data && matchingTarget
                    ? `${doc.data.title}${doc.data.currentVersion ? ` (v${doc.data.currentVersion})` : ''}`
                    : (f.code || '—')}
                </dd>
              </div>
              <div className="case-strip__cell">
                <dt>Your role</dt>
                <dd><RoleBadge role={f.role} /></dd>
              </div>
            </dl>
          </section>

          {!writable ? (
            <Notice tone="warn" action={<Button to={folderPath}>Back to folder</Button>}>
              {reason}.
            </Notice>
          ) : documentId && doc.error ? (
            <div className="stack">
              <ErrorState error={{ message: 'Could not load document.' }} onRetry={doc.reload} />
              <Button to={cancelTo}>Cancel</Button>
            </div>
          ) : documentId && doc.loading ? (
            <Loading label="Loading document…" />
          ) : documentId && (!matchingTarget || !doc.data?.currentVersionId) ? (
            <Notice tone="danger" action={<Button to={folderPath}>Back to folder</Button>}>
              {matchingTarget ? 'Current version is unavailable.' : 'This document belongs to another folder.'}
            </Notice>
          ) : (
            <form className="card card--form upload-form" onSubmit={submit}>
              <fieldset disabled={busy} className="form-fields">
                <legend className="sr-only">Document upload</legend>
                <Field label="Clinical file" htmlFor="choose-file" help={`PDF, JPG, or PNG · up to ${fmtSize(maxPlaintextBytes)}`} error={fileError}>
                  <div
                    className={`dropzone${over ? ' over' : ''}`}
                    onDragOver={(e) => { e.preventDefault(); if (!busy) setOver(true); }}
                    onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOver(false); }}
                    onDrop={(e) => { e.preventDefault(); setOver(false); pickFile(e.dataTransfer.files[0]); }}
                  >
                    <Icon name={file ? 'file' : 'upload'} size={22} />
                    <div className="file-selection">
                      {file ? <><b>{file.name}</b><span>{fmtSize(file.size)}</span></> : <span>Drag a file here or choose from your workstation</span>}
                    </div>
                    <div className="file-controls" ref={choose}>
                      <Button id="choose-file" size="sm" aria-label={file ? 'Replace file' : 'Choose file'} onClick={() => input.current?.click()}>
                        {file ? 'Replace file' : 'Choose file'}
                      </Button>
                      {file && <Button size="sm" onClick={() => { clearSelection(); setFileError(''); choose.current?.querySelector('button')?.focus(); }}>Remove</Button>}
                    </div>
                    <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => { pickFile(e.target.files[0]); e.target.value = ''; }} />
                  </div>
                </Field>
                {!documentId && (
                  <>
                    <Field label="Document title" htmlFor="t">
                      <input id="t" className="input" required placeholder="e.g. Cardiology discharge summary" value={title} onChange={(e) => setTitle(e.target.value)} />
                    </Field>
                    <Field label="Category" htmlFor="c">
                      <select id="c" className="select" required value={category} onChange={(e) => setCategory(e.target.value)}>
                        <option value="">Select category</option>
                        {CATEGORY_OPTIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                      </select>
                    </Field>
                  </>
                )}
              </fieldset>
              {err && <Notice tone="danger">{err}</Notice>}
              {busy && (
                <div className="upload-progress">
                  <span role="status">{step?.label}</span>
                  <progress max={3} value={step?.completed ?? 0} aria-label="Upload progress" />
                </div>
              )}
              <div className="form-actions">
                <Button to={cancelTo} disabled={busy}>Cancel</Button>
                <Button variant="primary" type="submit" disabled={busy || !canSubmit}>
                  {busy ? 'Uploading…' : documentId ? 'Upload version' : 'Upload document'}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </Async>
  );
}
