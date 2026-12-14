import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigationType } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { base64url, canonicalBytes } from '../crypto/encoding';
import { decryptAesGcm, encryptAesGcm, generateDek } from '../crypto/primitives/aes-gcm';
import { generateSigningPair, signRecord, verifyRecord } from '../crypto/primitives/ecdsa';
import { sha256 } from '../crypto/primitives/sha256';
import { useAsync } from '../utils/hooks';
import { HospitalBrand, HOSPITAL_EPISODES, HOSPITAL_MODULES, hospitalModulePath, SuiteDots } from '../components/HospitalSuite';
import { MedShareMark } from '../components/MedShareLogo';
import { Icon } from '../components/Icons';
import { Badge, Button, StatusBadge } from '../components/ui';
import { demoNames } from '../utils/demoNames';

const NAV = [
  ['#verification', 'Workspace preview'],
  ['#capabilities', 'Hospital Modules'],
  ['#architecture', 'Architecture'],
];

const WORKSPACE_TABS = [
  { id: 'emr', label: 'EMR Wards & Clinics', icon: 'medical-cross' },
  { id: 'diagnostics', label: 'Lab / PACS', icon: 'activity' },
  { id: 'medshare', label: 'MedShare E2EE', icon: 'lock', live: true },
];

const PREVIEW_DIAGNOSTICS = [
  {
    id: 'ORD-LIS-884',
    modality: 'LIS',
    title: 'Histopathology biopsy panel',
    episodeRef: 'EP-2091',
    patientRef: 'PT-74109',
    route: 'Pathology Lab → Oncology 6A',
    status: 'Finalized',
    docIndex: 1,
    summary: 'Immunohistochemistry markers signed by pathology attending for oncology board review.',
  },
  {
    id: 'ORD-PACS-412',
    modality: 'PACS',
    title: 'Thoracic CT with IV contrast',
    episodeRef: 'EP-2104',
    patientRef: 'PT-63920',
    route: 'Radiology PACS → General Medicine 3C',
    status: 'Signed',
    docIndex: 2,
    summary: 'Diagnostic imaging series and impression ready for cross-department ward consultation.',
  },
  {
    id: 'ORD-LIS-902',
    modality: 'LIS',
    title: 'High-sensitivity troponin panel',
    episodeRef: 'EP-2048',
    patientRef: 'PT-88412',
    route: 'Biochemistry Lab → Cardiology 4B',
    status: 'Finalized',
    docIndex: 0,
    summary: 'Pre-procedure cardiac biomarkers attached to coronary angiography consultation.',
  },
];

const TEAM = {
  riley: { userId: 142, name: demoNames.riley, department: 'Cardiology', keyId: 'ENC-ST-00142' },
  alex: { userId: 157, name: demoNames.alex, department: 'Oncology', keyId: 'ENC-ST-00157' },
  sam: { userId: 181, name: demoNames.sam, department: 'Cardiology', keyId: 'ENC-ST-00181' },
};

const DOCUMENTS = [
  {
    id: 'angiography',
    title: 'Coronary angiography report',
    category: 'Procedure report',
    episodeRef: 'EP-2048',
    patientRef: 'PT-88412',
    versions: 3,
    author: 'riley',
    recipients: ['riley', 'alex', 'sam'],
  },
  {
    id: 'pathology',
    title: 'Oncology pathology consult',
    category: 'Consult note',
    episodeRef: 'EP-2091',
    patientRef: 'PT-74109',
    versions: 2,
    author: 'alex',
    recipients: ['riley', 'alex'],
  },
  {
    id: 'ct-summary',
    title: 'Thoracic CT diagnostic report',
    category: 'Diagnostic report',
    episodeRef: 'EP-2104',
    patientRef: 'PT-63920',
    versions: 1,
    author: 'sam',
    recipients: ['riley', 'sam'],
  },
  {
    id: 'outpatient-ecg',
    title: 'Outpatient ambulatory ECG follow-up',
    category: 'Clinic note',
    episodeRef: 'EP-2118',
    patientRef: 'PT-51904',
    versions: 2,
    author: 'riley',
    recipients: ['riley', 'sam'],
  },
];

const CHECKS = [
  ['ECDSA P-256', 'Author signature'],
  ['AES-256-GCM', 'Encrypted file integrity'],
];

const ZONES = [
  {
    title: 'MedCore HIS context',
    icon: 'building',
    entries: [
      ['Ward & clinic workflows', 'Sample EMR, LIS, PACS, and outpatient episodes supply patient and episode references.'],
      ['Shared Hospital IAM', 'Hospital staff and administrators authenticate through the project’s IAM module.'],
      ['Department scoping', 'Clinicians route cross-department consults straight into matching encrypted folders.'],
    ],
  },
  {
    title: 'Clinician browser vault',
    icon: 'laptop',
    entries: [
      ['AES-256-GCM encryption', 'Encrypts clinical file content and the original filename inside the browser before upload.'],
      ['RSA-OAEP-3072 wrapping', 'Wraps each per-version data key separately for every active folder recipient.'],
      ['ECDSA P-256 & Argon2id', 'Signs manifests and policies, and seals private-key backups with a recovery passphrase before upload.'],
    ],
  },
  {
    title: 'MedShare API & storage',
    icon: 'lock',
    entries: [
      ['Ciphertext & envelopes', 'Stores encrypted document blobs, wrapped DEKs, signed manifests, and audit records.'],
      ['Encrypted private-key backups', 'Stores Argon2id passphrase-sealed recovery bundles; the server never receives the passphrase or plaintext private keys.'],
      ['Routing metadata', 'Display titles, categories, patient/episode codes, and descriptions remain server-visible.'],
    ],
  },
];

function ModuleCTA({ user, className = '' }) {
  const label = !user
    ? 'Staff sign-in'
    : user.isAdmin
      ? 'Open Hospital IAM'
      : 'Open workspace';
  return (
    <Link to={hospitalModulePath(user)} className={`btn primary ${className}`}>
      <span>{label}</span>
      <Icon name="chevron-right" size={17} />
    </Link>
  );
}

// Generate and verify a synthetic encrypted document version locally via WebCrypto.
// Recipient entries are illustrative metadata; live RSA-OAEP DEK wrapping runs inside the authenticated workspace.
async function checkSample(doc, version) {
  const [key, signer] = await Promise.all([generateDek(), generateSigningPair()]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const documentId = `demo-${doc.id}`;
  const aad = canonicalBytes({ documentId, version });
  const sample = new TextEncoder().encode(`Sample clinical document ${documentId} v${version}`);
  const ciphertext = await encryptAesGcm(key, nonce, aad, sample);
  const digest = new Uint8Array(await sha256(ciphertext));
  const signed = await signRecord({
    purpose: 'DOCUMENT_VERSION_UPLOAD',
    documentId,
    versionNumber: version,
    policyVersion: 3,
    signerKeyId: TEAM[doc.author].keyId.replace('ENC', 'SIGN'),
    aead: { alg: 'AES-256-GCM', nonce: base64url(nonce) },
    ciphertextSha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    ciphertextSize: ciphertext.byteLength,
    recipients: doc.recipients.map((id) => ({ userId: TEAM[id].userId, keyId: TEAM[id].keyId })),
  }, signer.privateKey);
  await verifyRecord(signed, signer.publicKey);
  const plaintext = new Uint8Array(await decryptAesGcm(key, nonce, aad, ciphertext));
  if (plaintext.length !== sample.length || !plaintext.every((byte, index) => byte === sample[index])) {
    throw new Error('The sample integrity check failed.');
  }
  return signed;
}

function WorkspacePreview({
  activeTab,
  setActiveTab,
  selectedWardIdx,
  setSelectedWardIdx,
  selectedDiagIdx,
  setSelectedDiagIdx,
  diagFilter,
  setDiagFilter,
  tabRefs,
}) {
  const [selectedDocIdx, setSelectedDocIdx] = useState(0);
  const [version, setVersion] = useState(DOCUMENTS[0].versions);
  const medshareHeadingRef = useRef(null);
  const focusRafRef = useRef(0);

  useEffect(() => () => cancelAnimationFrame(focusRafRef.current), []);

  const wardEpisode = HOSPITAL_EPISODES[selectedWardIdx] ?? HOSPITAL_EPISODES[0];
  const filteredDiagnostics = diagFilter === 'ALL'
    ? PREVIEW_DIAGNOSTICS
    : PREVIEW_DIAGNOSTICS.filter((item) => item.modality === diagFilter);
  const diagOrder = filteredDiagnostics[selectedDiagIdx] ?? filteredDiagnostics[0];
  const doc = DOCUMENTS[selectedDocIdx] ?? DOCUMENTS[0];
  const recipients = doc.recipients.map((id) => TEAM[id]);
  const current = version === doc.versions;
  const proof = useAsync(
    () => (activeTab === 'medshare' ? checkSample(doc, version) : Promise.resolve(null)),
    [activeTab, doc, version],
  );
  const verification = proof.data
    ? 'Verified on this device'
    : proof.error
      ? 'Local verification failed'
      : 'Checking sample in this browser…';

  function handleTabKeyDown(event, index) {
    let next = null;
    if (event.key === 'ArrowRight') next = (index + 1) % WORKSPACE_TABS.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + WORKSPACE_TABS.length) % WORKSPACE_TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = WORKSPACE_TABS.length - 1;
    if (next === null) return;
    event.preventDefault();
    setActiveTab(WORKSPACE_TABS[next].id);
    tabRefs.current[next]?.focus();
  }

  function openInMedShare(docIndex) {
    const safeIdx = Math.min(Math.max(docIndex, 0), DOCUMENTS.length - 1);
    setSelectedDocIdx(safeIdx);
    setVersion(DOCUMENTS[safeIdx].versions);
    setActiveTab('medshare');
    cancelAnimationFrame(focusRafRef.current);
    focusRafRef.current = requestAnimationFrame(() => {
      medshareHeadingRef.current?.focus({ preventScroll: true });
    });
  }

  return (
    <div className="app-frame">
      <div className="app-frame-bar">
        <div className="app-frame-brand">
          <SuiteDots />
          <b>MedCore HIS</b>
          <span aria-hidden="true">/</span>
          <span>Clinical Operations Platform</span>
        </div>
        <div className="app-frame-badges">
          <Badge>Synthetic data</Badge>
          {activeTab === 'medshare' && <Badge tone="ok">Local verification demo</Badge>}
        </div>
      </div>

      <div className="app-frame-tabs" role="tablist" aria-label="MedCore HIS module previews">
        {WORKSPACE_TABS.map((tab, index) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              ref={(node) => { tabRefs.current[index] = node; }}
              id={`his-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`his-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              className={`app-frame-tab${selected ? ' is-active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              <Icon name={tab.icon} size={16} />
              <span>{tab.label}</span>
              {tab.live && <span className="tab-live-tag">Live module</span>}
            </button>
          );
        })}
      </div>

      <div
        id="his-panel-emr"
        role="tabpanel"
        aria-labelledby="his-tab-emr"
        hidden={activeTab !== 'emr'}
        className="app-frame-body"
      >
        <section className="sample-list" aria-label="Ward and clinic episodes">
          <h3>Active ward &amp; clinic episodes</h3>
          {HOSPITAL_EPISODES.map((ep, index) => (
            <button
              key={ep.id}
              type="button"
              className="sample-document"
              aria-pressed={selectedWardIdx === index}
              onClick={() => setSelectedWardIdx(index)}
            >
              <span className="sample-icon"><Icon name={ep.hisSource === 'OPD' ? 'clock' : 'medical-cross'} size={18} /></span>
              <span>
                <strong>{ep.hisName}</strong>
                <small>{ep.ward} · {ep.bed}</small>
              </span>
              <span className="mono">{ep.hisEpisode}</span>
              <Icon name="chevron-right" size={14} />
            </button>
          ))}
        </section>
        <section className="sample-detail" aria-labelledby="preview-ward-h">
          <header className="sample-detail-header">
            <div>
              <h3 id="preview-ward-h">{wardEpisode.hisName}</h3>
              <p className="muted-note">{wardEpisode.ward} · {wardEpisode.attending}</p>
            </div>
            <Badge tone="info">{wardEpisode.status}</Badge>
          </header>
          <p className="gap-t-sm muted-note">{wardEpisode.summary}</p>
          <dl className="kv-list kv-compact kv-narrow gap-t-sm">
            <div className="kv"><dt>Patient Ref</dt><dd className="mono">{wardEpisode.hisPatient}</dd></div>
            <div className="kv"><dt>Episode Ref</dt><dd className="mono">{wardEpisode.hisEpisode}</dd></div>
            <div className="kv"><dt>Care handoff</dt><dd>{wardEpisode.department}</dd></div>
            <div className="kv"><dt>Location</dt><dd>{wardEpisode.ward} · {wardEpisode.bed}</dd></div>
          </dl>
          <div className="preview-handoff-row">
            <Button variant="primary" size="sm" onClick={() => openInMedShare(selectedWardIdx)}>
              <Icon name="lock" size={15} />
              <span>Inspect handoff in MedShare E2EE</span>
            </Button>
          </div>
        </section>
      </div>

      <div
        id="his-panel-diagnostics"
        role="tabpanel"
        aria-labelledby="his-tab-diagnostics"
        hidden={activeTab !== 'diagnostics'}
        className="app-frame-body"
      >
        <section className="sample-list" aria-label="Lab and PACS queue">
          <div className="card-head-row gap-b-xs">
            <h3>Lab &amp; PACS queue</h3>
            <div className="preview-filter-pills" role="group" aria-label="Filter diagnostics">
              {['ALL', 'LIS', 'PACS'].map((key) => (
                <button
                  key={key}
                  type="button"
                  className={`preview-pill${diagFilter === key ? ' is-on' : ''}`}
                  aria-pressed={diagFilter === key}
                  onClick={() => { setDiagFilter(key); setSelectedDiagIdx(0); }}
                >
                  {key === 'ALL' ? 'All' : key}
                </button>
              ))}
            </div>
          </div>
          {filteredDiagnostics.map((order, index) => (
            <button
              key={order.id}
              type="button"
              className="sample-document"
              aria-pressed={order.id === diagOrder.id}
              onClick={() => setSelectedDiagIdx(index)}
            >
              <span className="sample-icon"><Icon name={order.modality === 'LIS' ? 'activity' : 'eye'} size={18} /></span>
              <span>
                <strong>{order.title}</strong>
                <small>{order.modality} · {order.status}</small>
              </span>
              <span className="mono">{order.episodeRef}</span>
              <Icon name="chevron-right" size={14} />
            </button>
          ))}
        </section>
        <section className="sample-detail" aria-labelledby="preview-diag-h">
          <header className="sample-detail-header">
            <div>
              <h3 id="preview-diag-h">{diagOrder.title}</h3>
              <p className="muted-note">{diagOrder.route}</p>
            </div>
            <Badge tone={diagOrder.modality === 'LIS' ? 'ok' : 'info'}>{diagOrder.modality} · {diagOrder.status}</Badge>
          </header>
          <p className="gap-t-sm muted-note">{diagOrder.summary}</p>
          <dl className="kv-list kv-compact kv-narrow gap-t-sm">
            <div className="kv"><dt>Order ID</dt><dd className="mono">{diagOrder.id}</dd></div>
            <div className="kv"><dt>Patient Ref</dt><dd className="mono">{diagOrder.patientRef}</dd></div>
            <div className="kv"><dt>Linked Episode</dt><dd className="mono">{diagOrder.episodeRef}</dd></div>
          </dl>
          <div className="preview-handoff-row">
            <Button variant="primary" size="sm" onClick={() => openInMedShare(diagOrder.docIndex)}>
              <Icon name="lock" size={15} />
              <span>Inspect encrypted package in MedShare</span>
            </Button>
          </div>
        </section>
      </div>

      <div
        id="his-panel-medshare"
        role="tabpanel"
        aria-labelledby="his-tab-medshare"
        hidden={activeTab !== 'medshare'}
        className="app-frame-body"
      >
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {activeTab === 'medshare' ? `${doc.title}, version ${version}. ${verification}` : ''}
        </p>
        <section className="sample-list" aria-label="Sample encrypted clinical documents">
          <h3>Encrypted episode documents</h3>
          {DOCUMENTS.map((entry, index) => (
            <button
              key={entry.id}
              type="button"
              className="sample-document"
              aria-pressed={selectedDocIdx === index}
              onClick={() => { setSelectedDocIdx(index); setVersion(entry.versions); }}
            >
              <span className="sample-icon"><Icon name="file" size={18} /></span>
              <span>
                <strong>{entry.title}</strong>
                <small>{entry.category} · {entry.episodeRef}</small>
              </span>
              <span className="mono">v{entry.versions}</span>
              <Icon name="chevron-right" size={14} />
            </button>
          ))}
        </section>
        <section className="sample-detail" aria-labelledby="sample-title">
          <header className="sample-detail-header">
            <div>
              <h3 id="sample-title" ref={medshareHeadingRef} tabIndex={-1}>{doc.title}</h3>
              <p className="muted-note">Uploaded by {TEAM[doc.author].name} · {doc.patientRef} / {doc.episodeRef}</p>
            </div>
            <label className="sample-version">
              <span>Version</span>
              <select className="select" value={version} onChange={(event) => setVersion(Number(event.target.value))}>
                {Array.from({ length: doc.versions }, (_, index) => doc.versions - index).map((v) => (
                  <option key={v} value={v}>v{v}</option>
                ))}
              </select>
            </label>
          </header>
          <div className="sample-proof" data-verified={Boolean(proof.data)}>
            <Icon name="shield" size={22} />
            <div>
              <strong>{verification}</strong>
              <p>Local verification demo · browser AES-GCM round trip &amp; ECDSA P-256 signature</p>
            </div>
            {proof.error ? (
              <Button size="sm" onClick={proof.reload}>Retry</Button>
            ) : current ? (
              <StatusBadge status="CURRENT" />
            ) : (
              <Badge>Earlier version</Badge>
            )}
          </div>
          <ul className="sample-checks">
            {CHECKS.map(([algorithm, label]) => (
              <li key={algorithm}>
                <Icon name={proof.data ? 'check' : 'shield'} size={17} />
                <span>{label}{proof.data ? ' verified' : ''}</span>
                <span className="mono">{algorithm}</span>
              </li>
            ))}
          </ul>
          <h4>Illustrative DEK envelope recipients (sample metadata)</h4>
          <p className="muted-note gap-b-xs">Live RSA-OAEP-3072 recipient wrapping runs inside the signed-in MedShare workspace.</p>
          <ul className="sample-recipients">
            {recipients.map((member) => (
              <li key={member.keyId}>
                <Icon name="key" size={16} />
                <span><strong>{member.name}</strong><small>{member.department}</small></span>
                <span className="mono">{member.keyId}</span>
              </li>
            ))}
          </ul>
          <details className="technical sample-technical" key={doc.id}>
            <summary>Technical details</summary>
            <p className="muted-note">Sample CryptoManifest excerpt</p>
            {proof.data ? (
              <pre>{JSON.stringify(proof.data, null, 2)}</pre>
            ) : (
              <p className="muted-note">{proof.error ? 'Sample manifest unavailable.' : 'Preparing sample manifest…'}</p>
            )}
          </details>
        </section>
      </div>
    </div>
  );
}

export default function Landing() {
  const { user } = useAuth();
  const { hash, state } = useLocation();
  const navType = useNavigationType();
  const [activeTab, setActiveTab] = useState('emr');
  const [selectedWardIdx, setSelectedWardIdx] = useState(0);
  const [selectedDiagIdx, setSelectedDiagIdx] = useState(0);
  const [diagFilter, setDiagFilter] = useState('ALL');
  const mainRef = useRef(null);
  const tabRefs = useRef([]);
  const jumpRafRef = useRef(0);

  useEffect(() => () => cancelAnimationFrame(jumpRafRef.current), []);

  useEffect(() => {
    if (!hash && (!state?.fromWorkspace || navType === 'POP')) return undefined;
    const frame = requestAnimationFrame(() => {
      if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
      else {
        window.scrollTo(0, 0);
        mainRef.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [hash, navType, state]);

  function jumpToPreview(tabId, previewIndex = 0) {
    setActiveTab(tabId);
    if (tabId === 'emr') setSelectedWardIdx(previewIndex);
    else if (tabId === 'diagnostics') {
      setDiagFilter('ALL');
      setSelectedDiagIdx(previewIndex);
    }
    document.getElementById('verification')?.scrollIntoView({ behavior: 'smooth' });
    const tabIdx = WORKSPACE_TABS.findIndex((t) => t.id === tabId);
    cancelAnimationFrame(jumpRafRef.current);
    jumpRafRef.current = requestAnimationFrame(() => {
      if (tabIdx >= 0) tabRefs.current[tabIdx]?.focus({ preventScroll: true });
    });
  }

  return (
    <div className="landing">
      <a href="#clinical-overview" className="skip-link">Skip to hospital platform overview</a>
      <header className="lp-nav">
        <div className="lp-wrap lp-nav__bar">
          <Link to="/" className="lp-nav__brand" aria-label="MedCore HIS overview">
            <HospitalBrand detailed />
          </Link>
          <nav className="lp-nav__links" aria-label="Platform sections">
            {NAV.map(([href, label]) => <a key={href} className="lp-nav__link" href={href}>{label}</a>)}
          </nav>
          <div className="lp-nav__actions">
            <ModuleCTA user={user} className="lp-nav__cta" />
          </div>
        </div>
      </header>

      <main id="clinical-overview" ref={mainRef} tabIndex={-1}>
        <section className="lp-wrap lp-hero lp-hero--his" aria-labelledby="hero-title">
          <div className="lp-hero-copy">
            <p className="lp-eyebrow"><Icon name="building" size={18} /> MedCore Hospital Information System</p>
            <h1 id="hero-title">MedCore Hospital Management Platform</h1>
            <p className="lp-intro">
              Explore hospital workflows across outpatient clinics, inpatient wards, and diagnostics, and see how care teams share encrypted clinical documents across departments through MedShare.
            </p>
            <div className="lp-hero-actions">
              <ModuleCTA user={user} />
              <a className="lp-text-action" href="#verification">
                <span>Explore the workspace</span>
                <Icon name="chevron-right" size={16} />
              </a>
            </div>
          </div>
          <figure className="hero-stage">
            <img
              className="lp-hero-photo"
              src={`${import.meta.env.BASE_URL}images/hero-clinical-stage.jpg`}
              alt="Hospital clinicians reviewing patient care workflows at a workstation"
              width="1200"
              height="896"
            />
            <figcaption>
              <SuiteDots />
              <span>
                <b>MedCore HIS Suite</b>
                <span>OPD · EMR Wards · LIS Lab · PACS Imaging · MedShare E2EE · Hospital IAM</span>
              </span>
            </figcaption>
          </figure>
        </section>

        <section className="dark-band" id="verification" aria-labelledby="lp-ver-h">
          <div className="lp-wrap">
            <div className="lp-section-heading section-split">
              <h2 id="lp-ver-h">Inside the hospital workspace.</h2>
              <p>Start in EMR Wards and Clinics, check finalized Lab and PACS orders, then switch to MedShare E2EE to inspect browser-side document verification.</p>
            </div>
            <WorkspacePreview
              activeTab={activeTab}
              setActiveTab={setActiveTab}
              selectedWardIdx={selectedWardIdx}
              setSelectedWardIdx={setSelectedWardIdx}
              selectedDiagIdx={selectedDiagIdx}
              setSelectedDiagIdx={setSelectedDiagIdx}
              diagFilter={diagFilter}
              setDiagFilter={setDiagFilter}
              tabRefs={tabRefs}
            />
          </div>
        </section>

        <section className="lp-wrap lp-section" id="capabilities" aria-labelledby="lp-cap-h">
          <div className="lp-section-heading section-split">
            <h2 id="lp-cap-h">Hospital modules in one suite.</h2>
            <p>MedShare plugs directly into MedCore HIS alongside core hospital departments so clinicians launch encrypted document sharing without leaving their hospital account.</p>
          </div>

          <ul className="his-directory" aria-label="MedCore HIS module directory">
            {HOSPITAL_MODULES.map((mod) => {
              const isLive = Boolean(mod.active);
              const canOpenLiveRoute = Boolean(user && mod.route && (!mod.route.startsWith('/admin') || user.isAdmin));
              return (
                <li key={mod.id} className={`his-dir-row${isLive ? ' his-dir-row--live' : ''}`}>
                  <div className="his-dir-main">
                    <span className="his-dir-icon"><Icon name={mod.icon} size={20} /></span>
                    <div>
                      <h3>{mod.name}</h3>
                      <p>{mod.context}</p>
                    </div>
                  </div>
                  <div className="his-dir-meta">
                    <Badge tone={mod.tone}>{mod.availability}</Badge>
                    {isLive ? (
                      <Link to={user ? '/dashboard' : '/login'} className="btn primary sm">
                        <span>{!user ? 'Sign in to open' : user.isAdmin ? 'View MedShare (read-only)' : 'Open MedShare'}</span>
                        <Icon name="chevron-right" size={15} />
                      </Link>
                    ) : mod.id === 'iam' ? (
                      user?.isAdmin ? (
                        <Link to="/admin/accounts" className="btn sm">
                          <span>Open Hospital IAM</span>
                        </Link>
                      ) : user ? (
                        <span className="muted-note">Admin role only</span>
                      ) : (
                        <Link to="/login" state={{ from: '/admin/accounts' }} className="btn sm">
                          <span>Admin sign-in</span>
                        </Link>
                      )
                    ) : canOpenLiveRoute ? (
                      <Link to={mod.route} className="btn sm">
                        <span>Open module</span>
                      </Link>
                    ) : mod.previewTab ? (
                      <button type="button" className="btn sm" onClick={() => jumpToPreview(mod.previewTab, mod.previewIndex ?? 0)}>
                        <span>Preview workflow</span>
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="architecture" id="architecture" aria-labelledby="lp-arch-h">
          <div className="lp-wrap">
            <div className="lp-section-heading section-split">
              <h2 id="lp-arch-h">How MedShare integrates into MedCore HIS.</h2>
              <p>Surrounding hospital workflows pass patient and episode context. Unencrypted private keys and clinical file contents remain inside the clinician’s browser, while MedShare stores ciphertext, passphrase-sealed key backups, and verified policy signatures.</p>
            </div>
            <div className="architecture-flow" aria-hidden="true">
              <span>MedCore HIS context</span>
              <span className="architecture-arrow">→ Synthetic episode context →</span>
              <span>Clinician browser vault</span>
              <span className="architecture-arrow">→ Encrypted exchange →</span>
              <span>MedShare API &amp; storage</span>
            </div>
            <ol className="architecture-zones" aria-label="MedCore HIS to clinician browser to MedShare API architecture">
              {ZONES.map(({ title, icon, entries }) => (
                <li key={title}>
                  <div className="zone-title"><Icon name={icon} size={25} /><h3>{title}</h3></div>
                  <dl>{entries.map(([name, detail]) => <div key={name}><dt>{name}</dt><dd>{detail}</dd></div>)}</dl>
                </li>
              ))}
            </ol>
            <p className="architecture-footnote">
              This thesis demo uses simulated hospital workflows to demonstrate handoffs into the implemented MedShare and Hospital IAM modules.
            </p>
          </div>
        </section>

        <section className="close-type" aria-labelledby="lp-close-h">
          <div className="lp-wrap">
            <div className="lp-section-heading">
              <h2 id="lp-close-h">Open the hospital workspace.</h2>
              <p>Sign in with your MedCore HIS account. Clinical staff enter MedShare directly. Administrators open Hospital IAM Accounts.</p>
            </div>
            <ModuleCTA user={user} />
          </div>
        </section>
      </main>

      <footer className="footer--dark">
        <div className="lp-wrap">
          <Link to="/" className="footer-brand">
            <MedShareMark size={36} />
            <span><strong>MedCore HIS</strong><small>Hospital Management Platform · MedShare E2EE</small></span>
          </Link>
          <nav aria-label="Footer">
            <a href="#verification">Workspace preview</a>
            <a href="#capabilities">Hospital Modules</a>
            <a href="#architecture">Architecture</a>
            <Link to="/login#account-help">Sign-in help</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
