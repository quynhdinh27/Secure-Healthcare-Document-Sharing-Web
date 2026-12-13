import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { nDoc, nFolder } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { getDeviceAccess, SECURITY_ACTION } from '../components/deviceAccess';
import { Async, Button, ErrorState, Field, Loading, Notice, PageHeader } from '../components/ui';
import { Icon } from '../components/Icons';
import { useToast } from '../components/Providers';
import { uploadNewDocument, uploadNewVersion } from '../services/documents';
import { ACCEPT, CATEGORY_OPTIONS, MAX_CIPHERTEXT_BYTES } from '../utils/constants';
import { fmtSize } from '../utils/format';
import { useAsync } from '../utils/hooks';
import { canWrite } from './FolderDetail';

/** Dùng cho cả upload tài liệu mới và upload version mới (?documentId=...). */
export default function UploadDocument() {
  const { folderId } = useParams();
  const [sp] = useSearchParams();
  const documentId = sp.get('documentId');
  const { user } = useAuth();
  const nav = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const input = useRef(null);
  const choose = useRef(null);
  const folder = useAsync(() => api.getFolder(folderId).then(nFolder), [folderId]);
  const doc = useAsync(() => (documentId ? api.getDocument(documentId).then(nDoc) : Promise.resolve(null)), [documentId]);

  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('');
  const [file, setFile] = useState(null);
  const [over, setOver] = useState(false);
  const [step, setStep] = useState(null);
  const [err, setErr] = useState('');
  const [fileError, setFileError] = useState('');
  const [busy, setBusy] = useState(false);
  const writable = folder.data?.permissions?.updateDocument ?? canWrite(folder.data?.role);
  const canUpload = folder.data?.permissions?.upload ?? (
    writable && folder.data?.status === 'ACTIVE' && String(folder.data?.cryptoState).toUpperCase() === 'READY'
  );
  const device = useAsync(() => canUpload ? getDeviceAccess(user.id) : Promise.resolve(null), [user.id, canUpload]);
  const scopeKey = `${user?.id ?? ''}:${folderId}:${documentId ?? ''}`;
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const submitSeqRef = useRef(0);
  const abortRef = useRef(null);

  // Reset form state, abort active network calls, and invalidate any in-flight upload on scope change.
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
  // Reserve 1 MiB headroom on standard limits, or 64 KiB when MAX_UPLOAD_MB is configured as low as 1-2 MiB
  // so container header, signed AuthorRecord, and 16-byte GCM tag always fit under the ciphertext cap.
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
      return setFileError(`Choose a file no larger than ${fmtSize(maxPlaintextBytes)}.`);
    }
    setFile(f);
  };

  const folderPath = `/folders/${folderId}`;
  const matchingTarget = !doc.data?.folderId || String(doc.data.folderId) === String(folderId);
  const cancelTo = documentId && doc.data?.currentVersionId && matchingTarget
    ? `${folderPath}/documents/${documentId}` : folderPath;
  const canSubmit = file && !fileError && file.size <= maxPlaintextBytes && device.data === 'READY'
    && (documentId ? matchingTarget && doc.data?.currentVersionId : title.trim() && category);

  async function submit(e) {
    e.preventDefault();
    if (busy || !canSubmit) return;
    setBusy(true);
    setStep({ completed: 0, label: 'Checking device access…' });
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
      } else if (message === 'Encrypting on this device…') {
        // The live new-document service also emits this before fetching the signed policy.
        if (checkedPolicy) setStep({ completed: 1, label: message });
        return;
      }
      setStep({ completed: message.startsWith('Uploading encrypted ') ? 2 : 0, label: message });
    };
    setErr('');
    try {
      if (documentId) {
        if (doc.data?.folderId && String(doc.data.folderId) !== String(folderId)) {
          throw new Error('Target document does not belong to this treatment folder.');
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
        toast('New encrypted version uploaded.');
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
        toast('Document encrypted and uploaded.');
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
    <Async state={folder}>
      {(f) => (
        <>
          <nav className="breadcrumbs" aria-label="Breadcrumb">
            <Button variant="text" to={folderPath}>{f.name}</Button>
          </nav>
          <PageHeader
            title={documentId ? 'Upload new version' : 'Upload document'}
            sub={documentId && doc.data && matchingTarget ? doc.data.title : undefined}
          />
          {!writable ? (
            <Notice tone="warn" action={<Button to={folderPath}>Return to folder</Button>}>
              Only folder owners and editors can upload documents.
            </Notice>
          ) : !canUpload ? (
            <Notice tone="warn" action={<Button to={folderPath}>Return to folder</Button>}>
              Uploads are paused for this folder.
            </Notice>
          ) : documentId && doc.error ? (
            <div className="stack">
              <ErrorState error={{ message: 'Couldn’t load the document for this new version.' }} onRetry={doc.reload} />
              <Button to={cancelTo}>Cancel</Button>
            </div>
          ) : documentId && doc.loading ? (
            <Loading label="Loading document for new version…" />
          ) : documentId && (!matchingTarget || !doc.data?.currentVersionId) ? (
            <Notice tone="danger" action={<Button to={folderPath}>Return to folder</Button>}>
              {matchingTarget ? 'The current version is unavailable.' : 'This document belongs to a different treatment folder.'}
            </Notice>
          ) : device.loading ? (
            <Loading label="Checking device access…" />
          ) : device.data !== 'READY' ? (
            <div className="stack">
              <Notice tone="warn" action={device.data === 'UNAVAILABLE'
                ? <Button onClick={device.reload}>Check again</Button>
                : <Button to="/security" state={{ returnTo: location.pathname + location.search }}>{SECURITY_ACTION[device.data]}</Button>}>
                {device.data === 'UNAVAILABLE' ? 'MedShare couldn’t check this device.' : 'Prepare this device before uploading an encrypted file.'}
              </Notice>
              <Button to={cancelTo}>Cancel</Button>
            </div>
          ) : (
            <form className="card card--form upload-form" onSubmit={submit}>
              <fieldset disabled={busy} className="form-fields">
                <legend className="sr-only">File and document information</legend>
                <Field label="Clinical file" htmlFor="choose-file" help={`PDF, JPG, or PNG up to ${fmtSize(maxPlaintextBytes)}.`} error={fileError}>
                  <div
                    className={`dropzone${over ? ' over' : ''}`}
                    onDragOver={(e) => { e.preventDefault(); if (!busy) setOver(true); }}
                    onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOver(false); }}
                    onDrop={(e) => { e.preventDefault(); setOver(false); pickFile(e.dataTransfer.files[0]); }}
                  >
                    <Icon name={file ? 'file' : 'upload'} size={24} />
                    <div className="file-selection">
                      {file ? <><b>{file.name}</b><span>{fmtSize(file.size)}</span></> : <span>Drag a clinical file here</span>}
                    </div>
                    <div className="file-controls" ref={choose}>
                      <Button id="choose-file" aria-label={file ? 'Replace file' : 'Choose file'} onClick={() => input.current?.click()}>
                        {file ? 'Replace file' : 'Choose file'}
                      </Button>
                      {file && <Button onClick={() => { clearSelection(); setFileError(''); choose.current?.querySelector('button')?.focus(); }}>Remove</Button>}
                    </div>
                    <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => { pickFile(e.target.files[0]); e.target.value = ''; }} />
                  </div>
                </Field>
                {!documentId && (
                  <>
                    <Field label="Document title" htmlFor="t" help="The server uses this title to list the document. Avoid patient names and other identifying details.">
                      <input id="t" className="input" required placeholder="e.g. Cardiology discharge summary" value={title} onChange={(e) => setTitle(e.target.value)} />
                    </Field>
                    <Field label="Document category" htmlFor="c" help="The server uses the category to filter the folder.">
                      <select id="c" className="select" required value={category} onChange={(e) => setCategory(e.target.value)}>
                        <option value="">Select a clinical category</option>
                        {CATEGORY_OPTIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                      </select>
                    </Field>
                  </>
                )}
              </fieldset>
              <p className="muted-note">MedShare encrypts the file and its original filename on this device before upload.</p>
              {err && <Notice tone="danger">{err}</Notice>}
              {busy && (
                <div className="upload-progress">
                  <span role="status">{step?.label}</span>
                  <progress max={3} value={step?.completed ?? 0} aria-label="Upload steps completed" />
                </div>
              )}
              <div className="form-actions">
                <Button to={cancelTo} disabled={busy}>Cancel</Button>
                <Button variant="primary" type="submit" disabled={busy || !canSubmit}>
                  {busy ? 'Upload in progress…' : documentId ? 'Upload new version' : 'Encrypt & upload'}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </Async>
  );
}
