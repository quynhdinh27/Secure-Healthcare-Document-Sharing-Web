import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/endpoints';
import { getAuthEpoch, USE_MOCK } from '../api/client';
import { nDoc, nFolder, nVersion } from '../api/normalize';
import { useAuth } from '../auth/AuthContext';
import { useDeviceAccess } from '../components/DeviceAccessProvider';
import { classifyError, ConfirmUnverifiedDownload, FileVerification, staffFileErrorMessage, verificationLabel } from '../components/FileVerification';
import { Async, Badge, Button, Notice, PageHeader, StatusBadge } from '../components/ui';
import { Icon } from '../components/Icons';
import { useRouteGuard, useToast } from '../components/Providers';
import { downloadVersion, getFileVerification, openVersion } from '../services/documents';
import { fmtDateTime, fmtSize, fmtType } from '../utils/format';
import { rememberFolder, useAsync } from '../utils/hooks';
import { getFolderCapabilities } from '../utils/permissions';

export function formatSizeDelta(leftSize, rightSize) {
  if (leftSize == null || rightSize == null) return null;
  const a = Number(leftSize);
  const b = Number(rightSize);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const diff = b - a;
  if (diff === 0) return { label: 'Same size', tone: 'neutral', changed: false };
  const sign = diff > 0 ? '+' : '−';
  return { label: `${sign}${fmtSize(Math.abs(diff))}`, tone: diff > 0 ? 'accent' : 'warn', changed: true };
}

export function resolveCompareViewerOutcome(result) {
  // R2-12: Partial and legacy files have ok: false — handle limited verification BEFORE generic failure
  // so "Review & download" remains reachable for real partial/legacy files.
  if (result?.partial || result?.legacy) return 'hold';
  if (!result?.ok) return 'blocked';
  return 'ready';
}

function ComparePane({
  sideLabel,
  folder,
  doc,
  version,
  otherVersion,
  isCurrent,
  documentBlock,
  userId,
  ensureDeviceAccess,
}) {
  const toast = useToast();
  const captureRoute = useRouteGuard();
  const [viewer, setViewer] = useState({ state: 'loading', versionId: null, result: null });
  const [zoomFull, setZoomFull] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [pendingSave, setPendingSave] = useState(null);
  const [reloadTick, setReloadTick] = useState(0);

  const paneScope = `${userId ?? ''}:${folder?.id ?? ''}:${doc?.id ?? ''}:${version?.id ?? ''}`;
  const activePaneScopeRef = useRef(paneScope);
  activePaneScopeRef.current = paneScope;

  const viewSeqRef = useRef(0);
  const viewAbortRef = useRef(null);
  const blobUrlRef = useRef(null);
  const dlSeqRef = useRef(0);
  const dlAbortRef = useRef(null);
  const dlBtnRef = useRef(null);

  function revokeBlob() {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
  }

  useEffect(() => () => {
    viewSeqRef.current += 1;
    viewAbortRef.current?.abort();
    viewAbortRef.current = null;
    dlSeqRef.current += 1;
    dlAbortRef.current?.abort();
    dlAbortRef.current = null;
    revokeBlob();
  }, []);

  useEffect(() => {
    setZoomFull(false);
    setPendingSave(null);
    setDownloading(false);
    dlSeqRef.current += 1;
    dlAbortRef.current?.abort();
    dlAbortRef.current = null;
    viewSeqRef.current += 1;
    viewAbortRef.current?.abort();
    viewAbortRef.current = null;
    revokeBlob();

    if (!folder || !doc || !version?.id) {
      setViewer({ state: 'empty', versionId: null, result: null });
      return undefined;
    }
    if (documentBlock) {
      setViewer({ state: 'blocked', versionId: version.id, result: { ok: false, kind: documentBlock } });
      return undefined;
    }

    const ctrl = new AbortController();
    viewAbortRef.current = ctrl;
    const seq = viewSeqRef.current;
    const sessionEpoch = getAuthEpoch();
    const targetVersionId = version.id;
    const fallbackMime = version.mimeType || doc.mimeType;
    const fallbackTitle = doc.title;
    const isCurrentReq = () => !ctrl.signal.aborted && viewSeqRef.current === seq && getAuthEpoch() === sessionEpoch;

    setViewer({ state: 'loading', versionId: targetVersionId, result: null });

    (async () => {
      try {
        if (!USE_MOCK) {
          const ready = await ensureDeviceAccess();
          if (!isCurrentReq()) return;
          if (!ready) {
            setViewer({ state: 'blocked', versionId: targetVersionId, result: { ok: false, kind: 'MISSING_KEY' } });
            return;
          }
        }
        const out = await openVersion({
          folderId: folder.id,
          documentId: doc.id,
          versionId: targetVersionId,
          userId,
          fallbackMimeType: fallbackMime,
          signal: ctrl.signal,
          authEpoch: sessionEpoch,
        });
        if (!isCurrentReq()) return;

        if (out.demo) {
          setViewer({ state: 'demo', versionId: targetVersionId, result: { ok: true, demo: true } });
          return;
        }

        const result = getFileVerification(out);
        const outcome = resolveCompareViewerOutcome(result);
        if (outcome === 'hold') {
          setViewer({ state: 'hold', versionId: targetVersionId, result });
          return;
        }
        if (outcome === 'blocked') {
          setViewer({ state: 'blocked', versionId: targetVersionId, result });
          return;
        }

        const mime = String(out.metadata?.mimeType || out.blob?.type || fallbackMime || '').toLowerCase();
        const title = out.metadata?.fileName || fallbackTitle;

        if (mime === 'text/plain') {
          const text = await out.blob.text();
          if (!isCurrentReq()) return;
          setViewer({ state: 'text', versionId: targetVersionId, text, title, result });
          return;
        }

        if (mime === 'application/pdf' || mime === 'image/png' || mime === 'image/jpeg') {
          const buf = await out.blob.arrayBuffer();
          if (!isCurrentReq()) return;
          const safeBlob = new Blob([buf], { type: mime });
          const url = URL.createObjectURL(safeBlob);
          if (!isCurrentReq()) {
            URL.revokeObjectURL(url);
            return;
          }
          revokeBlob();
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
        if (e?.name === 'AbortError' || !isCurrentReq()) return;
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
  }, [folder?.id, doc?.id, version?.id, documentBlock, userId, reloadTick]);

  async function handleDownload(e) {
    if (documentBlock || !version?.id || !folder?.id || !doc?.id || downloading) return;
    dlBtnRef.current = e.currentTarget;
    dlAbortRef.current?.abort();
    const ctrl = new AbortController();
    dlAbortRef.current = ctrl;
    const reqScope = paneScope;
    const targetFolderId = folder.id;
    const targetDocId = doc.id;
    const targetVersionId = version.id;
    const targetTitle = doc.title;
    const targetMime = version.mimeType || doc.mimeType;
    const targetUserId = userId;
    const sessionEpoch = getAuthEpoch();
    const seq = ++dlSeqRef.current;
    const isRouteActive = captureRoute();
    const isCurrent = () => !ctrl.signal.aborted
      && activePaneScopeRef.current === reqScope
      && dlSeqRef.current === seq
      && getAuthEpoch() === sessionEpoch
      && isRouteActive();

    setDownloading(true);
    try {
      if (!USE_MOCK) {
        const ready = await ensureDeviceAccess();
        if (!ready || !isCurrent()) return;
      }
      const res = await downloadVersion({
        folderId: targetFolderId,
        documentId: targetDocId,
        versionId: targetVersionId,
        userId: targetUserId,
        fallbackName: targetTitle,
        fallbackMimeType: targetMime,
        signal: ctrl.signal,
        authEpoch: sessionEpoch,
        canSave: isCurrent,
      });
      if (res?.aborted || !isCurrent()) return;
      const { confirmSave, ...result } = res ?? {};
      if (confirmSave) {
        setPendingSave({ ...result, confirmSave, versionId: targetVersionId });
      } else if (res?.ok) {
        toast('Download started.');
      }
    } catch (err) {
      if (err?.name === 'AbortError' || !isCurrent()) return;
      toast(staffFileErrorMessage(err, 'Could not download this version.'), 'error');
    } finally {
      if (activePaneScopeRef.current === reqScope && dlSeqRef.current === seq && getAuthEpoch() === sessionEpoch) {
        setDownloading(false);
      }
    }
  }

  const activeMime = version?.mimeType || doc?.mimeType;
  // R2-15: Preserve each selected version's own size (including 0) without falling back to current doc.size.
  const activeSize = version?.size ?? null;
  const activeAuthor = version?.updatedBy || doc?.updatedBy || '—';
  const activeRecordedAt = version?.createdAt || doc?.updatedAt;

  const otherMime = otherVersion?.mimeType || doc?.mimeType;
  const otherSize = otherVersion?.size ?? null;
  const otherAuthor = otherVersion?.updatedBy || doc?.updatedBy || '—';
  const otherRecordedAt = otherVersion?.createdAt || doc?.updatedAt;

  const statusTone = viewer.result?.ok && !viewer.result.partial && !viewer.result.legacy
    ? 'ok'
    : viewer.result?.partial || viewer.result?.legacy
      ? 'warn'
      : 'danger';

  const sameAuthor = activeAuthor === otherAuthor;
  const sameDate = fmtDateTime(activeRecordedAt) === fmtDateTime(otherRecordedAt);
  const sameFormatSize = fmtType(activeMime, doc?.title) === fmtType(otherMime, doc?.title)
    && fmtSize(activeSize) === fmtSize(otherSize);

  return (
    <section className="compare-pane" aria-label={`${sideLabel}: version ${version?.number ?? ''}`}>
      <header className="compare-pane__head">
        <div className="compare-pane__meta">
          <span className="compare-pane__side">{sideLabel}</span>
          <strong className="mono">v{version?.number ?? '—'}</strong>
          <StatusBadge status={isCurrent ? 'CURRENT' : 'VIEWING'} />
          {viewer.state !== 'loading' && viewer.result && !viewer.result.demo && (
            <Badge tone={statusTone}>{verificationLabel(viewer.result)}</Badge>
          )}
        </div>
        <div className="compare-pane__actions">
          {viewer.state === 'image' && (
            <Button size="sm" onClick={() => setZoomFull((z) => !z)}>
              {zoomFull ? 'Fit' : '100%'}
            </Button>
          )}
          <Button size="sm" disabled={!!documentBlock || downloading || !version?.id} onClick={handleDownload}>
            <Icon name="download" size={14} />
            <span>{downloading ? 'Saving…' : 'Download'}</span>
          </Button>
        </div>
      </header>

      <div className="compare-pane__canvas">
        {viewer.state === 'loading' && (
          <div className="viewer-state-card" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            <strong>Opening v{version?.number}…</strong>
          </div>
        )}

        {viewer.state === 'demo' && (
          <article className="sample-sheet sample-sheet--compare" aria-label={`Sample record v${version?.number}`}>
            <header className="sample-sheet__head">
              <div>
                <span className="sample-sheet__kicker">MedKey · Version {version?.number}</span>
                <h2>{doc.title}</h2>
              </div>
            </header>
            <dl className="sample-sheet__grid">
              <div className="compare-field compare-field--diff">
                <dt>Document version</dt>
                <dd className="mono">v{version?.number}{isCurrent ? ' (Current)' : ' (Historical)'}</dd>
              </div>
              <div>
                <dt>Category</dt>
                <dd>{doc.categoryLabel || '—'}</dd>
              </div>
              <div>
                <dt>Patient code</dt>
                <dd className="mono">{folder.patientRef || '—'}</dd>
              </div>
              <div>
                <dt>Episode code</dt>
                <dd className="mono">{folder.treatmentRef || '—'}</dd>
              </div>
              <div className={sameAuthor ? undefined : 'compare-field compare-field--diff'}>
                <dt>Uploaded by</dt>
                <dd>{activeAuthor}</dd>
              </div>
              <div className={sameDate ? undefined : 'compare-field compare-field--diff'}>
                <dt>Recorded timestamp</dt>
                <dd className="tabular">{fmtDateTime(activeRecordedAt)}</dd>
              </div>
              <div className={sameFormatSize ? undefined : 'compare-field compare-field--diff'}>
                <dt>Format &amp; size</dt>
                <dd className="tabular">{fmtType(activeMime, doc.title)} · {fmtSize(activeSize)}</dd>
              </div>
              <div>
                <dt>Treatment folder</dt>
                <dd>{folder.name} <span className="mono">({folder.code})</span></dd>
              </div>
            </dl>
          </article>
        )}

        {viewer.state === 'pdf' && viewer.url && (
          <iframe
            title={`${doc.title} v${version?.number}`}
            src={viewer.url}
            className="viewer-pdf-frame compare-pdf-frame"
          />
        )}

        {viewer.state === 'image' && viewer.url && (
          <div className={`viewer-image-stage${zoomFull ? ' is-zoomed' : ''}`}>
            <img
              className={`viewer-image${zoomFull ? ' is-zoomed' : ''}`}
              src={viewer.url}
              alt={`${doc.title} v${version?.number}`}
            />
          </div>
        )}

        {viewer.state === 'text' && (
          <pre className="viewer-text">{viewer.text}</pre>
        )}

        {viewer.state === 'hold' && (
          <div className="viewer-state-card">
            <FileVerification result={viewer.result} />
            <Button size="sm" variant="primary" disabled={!!documentBlock || downloading} onClick={handleDownload}>
              <Icon name="download" size={14} />
              <span>Review &amp; download</span>
            </Button>
          </div>
        )}

        {viewer.state === 'unsupported' && (
          <div className="viewer-state-card">
            <strong>Preview not available for this file format</strong>
            <Button size="sm" variant="primary" disabled={!!documentBlock || downloading} onClick={handleDownload}>
              <Icon name="download" size={14} />
              <span>Download v{version?.number}</span>
            </Button>
          </div>
        )}

        {viewer.state === 'blocked' && (
          <div className="viewer-state-card">
            <FileVerification result={viewer.result} />
            {!documentBlock && (
              <Button size="sm" onClick={() => setReloadTick((n) => n + 1)}>
                <Icon name="refresh" size={14} />
                <span>Try again</span>
              </Button>
            )}
          </div>
        )}
      </div>

      {!documentBlock && pendingSave && String(pendingSave.versionId) === String(version?.id) && (
        <ConfirmUnverifiedDownload
          result={pendingSave}
          onClose={() => setPendingSave(null)}
          returnFocusTo={dlBtnRef.current}
        />
      )}
    </section>
  );
}

export default function CompareVersions() {
  const { folderId, documentId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user } = useAuth();
  const { ensureDeviceAccess } = useDeviceAccess();
  const nav = useNavigate();

  const folder = useAsync(() => api.getFolder(folderId).then(nFolder), [folderId]);
  const doc = useAsync(() => api.getDocument(documentId).then(nDoc), [documentId]);
  const vers = useAsync(
    () => api.listDocumentVersions(documentId).then((list) => list.map(nVersion)),
    [documentId],
  );

  useEffect(() => {
    if (folder.data?.id && doc.data && (!doc.data.folderId || String(doc.data.folderId) === String(folder.data.id))) {
      rememberFolder(folder.data.id);
    }
  }, [folder.data?.id, doc.data]);

  const sortedVersions = useMemo(
    () => [...(vers.data ?? [])].sort((a, b) => (b.number ?? 0) - (a.number ?? 0)),
    [vers.data],
  );

  const requestedLeft = searchParams.get('left');
  const requestedRight = searchParams.get('right');

  const defaultRight = sortedVersions[0] ?? null;
  const defaultLeft = sortedVersions[1] ?? sortedVersions[0] ?? null;

  const leftVersion = sortedVersions.find((v) => String(v.id) === String(requestedLeft)) ?? defaultLeft;
  const rightVersion = sortedVersions.find((v) => String(v.id) === String(requestedRight)) ?? defaultRight;

  function updateSelection(nextLeftId, nextRightId) {
    const next = new URLSearchParams(searchParams);
    if (nextLeftId) next.set('left', String(nextLeftId));
    else next.delete('left');
    if (nextRightId) next.set('right', String(nextRightId));
    else next.delete('right');
    setSearchParams(next, { replace: true });
  }

  function swapSides() {
    if (!leftVersion || !rightVersion) return;
    updateSelection(rightVersion.id, leftVersion.id);
  }

  return (
    <Async state={folder} page={{ what: 'folder', backTo: '/folders', backLabel: 'Treatment folders' }}>
      {(f) => (
        <Async state={doc} page={{ what: 'document', backTo: `/folders/${folderId}`, backLabel: 'Treatment folder' }}>
          {(d) => {
            if (d.folderId && String(d.folderId) !== String(f.id)) {
              return (
                <>
                  <PageHeader
                    title="Document not in this folder"
                    crumbs={[
                      { label: 'Treatment folders', to: '/folders' },
                      { label: f.name, to: `/folders/${f.id}` },
                    ]}
                  />
                  <Notice tone="danger">This document belongs to a different treatment folder.</Notice>
                </>
              );
            }

            const { documentBlock } = getFolderCapabilities(f, { isAdmin: user.isAdmin });
            const docUrl = `/folders/${f.id}/documents/${d.id}`;

            return (
              <>
                <PageHeader
                  title={`Compare versions — ${d.title}`}
                  crumbs={[
                    { label: 'Treatment folders', to: '/folders' },
                    { label: f.name, to: `/folders/${f.id}` },
                    { label: d.title, to: docUrl },
                    { label: 'Compare' },
                  ]}
                >
                  <Button to={docUrl}>
                    <Icon name="arrow-left" size={14} />
                    <span>Back to document</span>
                  </Button>
                </PageHeader>

                <Async state={vers}>
                  {() => {
                    if (sortedVersions.length < 2) {
                      return (
                        <div className="compare-empty-card">
                          <Notice tone="info">
                            At least two versions are required for side-by-side comparison.
                          </Notice>
                          <div style={{ marginTop: 14 }}>
                            <Button variant="primary" onClick={() => nav(docUrl)}>
                              Back to document
                            </Button>
                          </div>
                        </div>
                      );
                    }

                    const leftMime = leftVersion?.mimeType || d.mimeType;
                    const rightMime = rightVersion?.mimeType || d.mimeType;
                    const leftAuthor = leftVersion?.updatedBy || d.updatedBy || '—';
                    const rightAuthor = rightVersion?.updatedBy || d.updatedBy || '—';
                    const leftFormat = fmtType(leftMime, d.title);
                    const rightFormat = fmtType(rightMime, d.title);
                    const sizeDelta = formatSizeDelta(leftVersion?.size, rightVersion?.size);
                    const sameVersion = String(leftVersion?.id) === String(rightVersion?.id);
                    const authorDiff = leftAuthor !== rightAuthor;
                    const formatDiff = leftFormat !== rightFormat;

                    return (
                      <>
                        <section className="compare-controls" aria-label="Version selection">
                          <label className="compare-select">
                            <span className="compare-select__label">Left version</span>
                            <select
                              className="select"
                              aria-label="Left version"
                              value={leftVersion?.id ?? ''}
                              onChange={(e) => updateSelection(e.target.value, rightVersion?.id)}
                            >
                              {sortedVersions.map((v) => (
                                <option key={v.id} value={v.id}>
                                  v{v.number}{String(v.id) === String(d.currentVersionId) ? ' (Current)' : ''} — {fmtDateTime(v.createdAt)}
                                </option>
                              ))}
                            </select>
                          </label>

                          <Button
                            size="sm"
                            className="compare-swap-btn"
                            onClick={swapSides}
                            aria-label="Swap left and right versions"
                            title="Swap versions"
                          >
                            <Icon name="swap" size={14} />
                            <span>Swap</span>
                          </Button>

                          <label className="compare-select">
                            <span className="compare-select__label">Right version</span>
                            <select
                              className="select"
                              aria-label="Right version"
                              value={rightVersion?.id ?? ''}
                              onChange={(e) => updateSelection(leftVersion?.id, e.target.value)}
                            >
                              {sortedVersions.map((v) => (
                                <option key={v.id} value={v.id}>
                                  v{v.number}{String(v.id) === String(d.currentVersionId) ? ' (Current)' : ''} — {fmtDateTime(v.createdAt)}
                                </option>
                              ))}
                            </select>
                          </label>
                        </section>

                        <section className="compare-delta" aria-label="Version metadata comparison">
                          <div className={`compare-delta__cell${sameVersion ? '' : ' is-diff'}`}>
                            <span className="compare-delta__label">Version</span>
                            <strong className="mono">v{leftVersion?.number} → v{rightVersion?.number}</strong>
                          </div>
                          <div className={`compare-delta__cell${authorDiff ? ' is-diff' : ''}`}>
                            <span className="compare-delta__label">Uploaded by</span>
                            <strong>{authorDiff ? `${leftAuthor} → ${rightAuthor}` : rightAuthor}</strong>
                          </div>
                          <div className={`compare-delta__cell${sameVersion ? '' : ' is-diff'}`}>
                            <span className="compare-delta__label">Recorded</span>
                            <strong className="tabular">{fmtDateTime(leftVersion?.createdAt)} → {fmtDateTime(rightVersion?.createdAt)}</strong>
                          </div>
                          <div className={`compare-delta__cell${sizeDelta?.changed ? ' is-diff' : ''}`}>
                            <span className="compare-delta__label">File size</span>
                            <div className="compare-delta__val">
                              <strong className="tabular">{fmtSize(leftVersion?.size)} → {fmtSize(rightVersion?.size)}</strong>
                              {sizeDelta && (
                                <Badge tone={sizeDelta.tone}>{sizeDelta.label}</Badge>
                              )}
                            </div>
                          </div>
                          <div className={`compare-delta__cell${formatDiff ? ' is-diff' : ''}`}>
                            <span className="compare-delta__label">Format</span>
                            <strong>{formatDiff ? `${leftFormat} → ${rightFormat}` : rightFormat}</strong>
                          </div>
                        </section>

                        <div className="compare-grid">
                          <ComparePane
                            sideLabel="Left"
                            folder={f}
                            doc={d}
                            version={leftVersion}
                            otherVersion={rightVersion}
                            isCurrent={String(leftVersion?.id) === String(d.currentVersionId)}
                            documentBlock={documentBlock}
                            userId={user.id}
                            ensureDeviceAccess={ensureDeviceAccess}
                          />
                          <ComparePane
                            sideLabel="Right"
                            folder={f}
                            doc={d}
                            version={rightVersion}
                            otherVersion={leftVersion}
                            isCurrent={String(rightVersion?.id) === String(d.currentVersionId)}
                            documentBlock={documentBlock}
                            userId={user.id}
                            ensureDeviceAccess={ensureDeviceAccess}
                          />
                        </div>
                      </>
                    );
                  }}
                </Async>
              </>
            );
          }}
        </Async>
      )}
    </Async>
  );
}
