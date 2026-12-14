import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icons';
import { demoNames } from '../utils/demoNames';

const documents = [
  ['Discharge summary.pdf', 'Version 2'],
  ['Imaging report.pdf', 'Version 1'],
  ['Referral letter.pdf', 'Version 1'],
];
const members = [
  [demoNames.riley, 'Owner'],
  [demoNames.alex, 'Viewer'],
];

export function FolderSample() {
  const [showMembers, setShowMembers] = useState(false);
  return (
          <div className="sh-sheet">
            <h3><Icon name="folder" size={23} /> Discharge handoff</h3>
            <div className="sh-switch" aria-label="Preview content" role="group">
              <button aria-pressed={!showMembers} onClick={() => setShowMembers(false)}>Documents (3)</button>
              <button aria-pressed={showMembers} onClick={() => setShowMembers(true)}>Members (2)</button>
            </div>
            <ul>{(showMembers ? members : documents).map(([name, detail]) => <li key={name}><span>{name}</span><small>{detail}</small></li>)}</ul>
          </div>
  );
}

export default function ShareLanding() {
  return (
    <div className="share-home">
      <a href="#share-main" className="skip-link">Skip to content</a>
      <header className="sh-bar">
        <Link to="/" className="sh-brand"><Icon name="folder" size={30} /> MedShare</Link>
        <nav aria-label="Main navigation"><a href="#sample">Folder preview</a><Link className="sh-login" to="/login">Sign in <span aria-hidden="true">↗</span></Link></nav>
      </header>
      <main id="share-main">
        <section className="sh-hero">
          <div className="sh-intro">
            <p className="sh-kicker">Encrypted folder sharing</p>
            <h1>One folder.<br />Shared care<span>.</span></h1>
            <p className="sh-copy">Bring reports, scans and referrals together in one encrypted folder. Choose who on your team can open the files.</p>
            <Link className="sh-button" to="/folders">Open my folders <span aria-hidden="true">→</span></Link>
          </div>
          <figure className="sh-object">
            <img src={import.meta.env.BASE_URL + 'images/shared-folder.webp'} alt="An open vermilion folder holding a set of clinical documents" fetchPriority="high" />
          </figure>
        </section>
        <section id="sample" className="sh-sample">
          <div><p className="sh-kicker">Sample folder</p><h2>A closer look<br />at the handoff.</h2><p className="sh-copy">Explore the documents and access list for a sample discharge folder.</p></div>
          <FolderSample />
        </section>
      </main>
      <footer className="sh-footer"><strong>MedShare</strong><Link to="/hospital">Explore MedCore HIS <span aria-hidden="true">↗</span></Link></footer>
    </div>
  );
}
