import { Link } from 'react-router-dom';
import { Icon } from '../components/Icons';
import { FolderSample } from './ShareLanding';

function PageFrame({ theme, children }) {
  return <div className={'share-home fc ' + theme}>
    <a className="skip-link" href="#content">Skip to content</a>
    <header className="fc-bar">
      <Link className="fc-logo" to="/"><Icon name="folder" size={27} />MedShare</Link>
      <nav aria-label="Main navigation"><a href="#sample">Folder preview</a><Link to="/login">Sign in ↗</Link></nav>
    </header>
    <main id="content">{children}</main>
    <footer className="sh-footer"><strong>MedShare</strong><Link to="/hospital">Explore MedCore HIS ↗</Link></footer>
  </div>;
}

export function VaultLanding() {
  return <PageFrame theme="fc-vault">
    <section className="vault-hero">
      <div className="vault-copy"><p className="fc-label">End-to-end encrypted folders</p>
        <h1>Shared with<br />your circle.</h1>
        <p>Give the people caring for a patient one place to open reports, scans and referrals.</p>
        <Link className="fc-action" to="/folders">Open my folders <span aria-hidden="true">↗</span></Link>
      </div>
    </section>
    <section id="sample" className="vault-sample"><div><p className="fc-label">Sample folder</p><h2>Inside the folder</h2><p>Browse the files and see who has access.</p></div><FolderSample /></section>
  </PageFrame>;
}

export function IndexLanding() {
  return <PageFrame theme="fc-index">
    <section className="index-heading"><p className="fc-label">Encrypted document sharing</p>
      <h1>The folder <em>index.</em></h1>
      <div className="index-lead"><p>One shared record for every handoff. Keep the files together and access in your team’s hands.</p>
        <Link className="fc-action" to="/folders">Open my folders <span aria-hidden="true">→</span></Link></div>
    </section>
    <section id="sample" className="index-sample">
      <div className="index-note"><p className="fc-label">From the sample collection</p><h2>Discharge<br /><em>handoff</em></h2><p>A working preview of a shared folder. Select Members to inspect its access list.</p></div>
      <FolderSample />
    </section>
  </PageFrame>;
}
