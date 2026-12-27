import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { Icon } from '../components/Icons';
import { FileIcon, FolderIcon, Initials, MedKeyLogo } from '../components/MedKey';
import PortalHeader from '../components/PortalHeader';
import Login from './Login';
import { demoNames } from '../utils/demoNames';

// Illustrative content only. The public tour never requests clinical data.
const features = [
  {
    icon: 'file',
    title: 'Documents',
    description: 'Keep reports, images and prescriptions for the same episode of care together.',
    rows: [
      ['Discharge summary.pdf', 'Medical report', 'v3'],
      ['Blood test results.pdf', 'Laboratory result', 'v2'],
      ['Chest X-ray.png', 'Medical image', 'v1'],
    ],
  },
  {
    icon: 'users',
    title: 'Care team',
    description: 'See who owns the folder, who can edit it and who can only view files.',
    rows: [
      [demoNames.riley, 'Cardiology', 'Owner'],
      [demoNames.alex, 'Surgery', 'Editor'],
      [demoNames.jamie, 'Radiology', 'Viewer'],
    ],
  },
  {
    icon: 'clock',
    title: 'Version history',
    description: 'Check who uploaded each version and when it changed.',
    rows: [
      ['Discharge summary.pdf', `${demoNames.riley} · Nov 14`, 'v3'],
      ['Discharge summary.pdf', `${demoNames.alex} · Nov 10`, 'v2'],
      ['Discharge summary.pdf', `${demoNames.riley} · Nov 2`, 'v1'],
    ],
  },
];

const questions = [
  [
    'Who can open a treatment folder?',
    'The folder owner grants access to individual care team members and assigns each person a role. You may also need to approve your workstation before opening documents.',
  ],
  [
    'Can I change a document?',
    'Owners and editors can add files and upload new versions. Viewers can read and download documents.',
  ],
  [
    'How are files protected?',
    'MedKey encrypts files in your browser before upload. Your browser decrypts them when you open a document you have access to.',
  ],
  [
    'How do I get a staff account?',
    'Contact Hospital IT at extension 4100. If you can sign in but cannot find a folder, ask its owner to check your access.',
  ],
];

function FolderTour() {
  const [selected, setSelected] = useState(0);
  const current = features[selected];
  return (
    <section className="tour edge" id="tour" aria-labelledby="tour-title" tabIndex={-1}>
      <div>
        <h2 id="tour-title">Inside a treatment folder</h2>
        <div className="features" role="group" aria-label="Explore the sample folder">
          {features.map(({ icon, title, description }, i) => (
            <button
              key={title}
              onClick={() => setSelected(i)}
              aria-pressed={i === selected}
              aria-controls="samplepanel"
            >
              <Icon name={icon} size={21} />
              <span>
                <b>{title}</b>
                {i === selected && <span>{description}</span>}
              </span>
              <Icon name="chevron-right" />
            </button>
          ))}
        </div>
      </div>
      <section className="example" aria-label="Sample folder">
        <div className="example-title">
          <FolderIcon />
          <div className="text">
            <b>Cardiology follow-up</b>
            <small>Sample folder</small>
          </div>
          <Icon name="lock" size={20} />
        </div>
        <div id="samplepanel" aria-live="polite" aria-atomic="true">
          <span className="panelname">{current.title}</span>
          {current.rows.map(([title, subtitle, tag]) => (
            <div className="mrow" key={tag}>
              {current.icon === 'users' ? <Initials name={title} /> : <FileIcon name={title} />}
              <div className="text">
                <b>{title}</b>
                <small>{subtitle}</small>
              </div>
              <code>{tag}</code>
            </div>
          ))}
        </div>
      </section>
    </section>
  );
}

export default function MedKeyLanding() {
  const { user, ready } = useAuth();
  const { search, state, hash } = useLocation();
  if (
    !ready ||
    user ||
    state?.from ||
    state?.notice ||
    new URLSearchParams(search).has('from') ||
    hash === '#account-help'
  ) {
    return <Login />;
  }

  return (
    <main className="publicpage" id="portal-top">
      <div className="mast">
        <PortalHeader />
        <section className="hero edge" aria-labelledby="home-title">
          <div className="intro">
            <h1 id="home-title">
              Patient records,
              <br />
              <span>shared securely.</span>
            </h1>
            <p>Give your care team one end-to-end encrypted folder for reports, scans and clinical notes.</p>
            <div className="hero-actions">
              <Link className="access-btn" to="/login">
                Staff sign in <Icon name="arrow-left" size={21} />
              </Link>
              <a className="tour-btn" href="#tour">
                <span className="long-cta">Explore a sample folder</span>
                <span className="short-cta">View sample</span>
                <Icon name="arrow-left" />
              </a>
            </div>
          </div>
          <figure className="heroart">
            <img
              src={`${import.meta.env?.BASE_URL ?? '/'}images/clinical-folder.webp`}
              width="1254"
              height="1254"
              alt="Blue medical folder with a patient chart and a chest X-ray"
            />
          </figure>
        </section>
      </div>
      <FolderTour />
      <section className="questions" id="rights" tabIndex={-1} aria-labelledby="rights-title">
        <div className="edge">
          <h2 id="rights-title">Access &amp; privacy</h2>
          <div className="qa-list">
            {questions.map(([q, a]) => (
              <details key={q}>
                <summary>
                  {q}
                  <Icon name="plus" size={20} />
                </summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>
      <footer className="portalfoot edge">
        <MedKeyLogo />
        <a className="tour-btn" href="#portal-top">
          Back to top <Icon name="arrow-left" size={17} />
        </a>
      </footer>
    </main>
  );
}
