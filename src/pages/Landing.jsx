import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { MedShareLogo } from '../components/MedShareLogo';
import { Icon } from '../components/Icons';

const NAV_LINKS = [
  { href: '#verification', headingId: 'lp-ver-h', label: 'Verification' },
  { href: '#architecture', headingId: 'lp-arch-h', label: 'Architecture' },
  { href: '#rotation', headingId: 'lp-rot-h', label: 'Key rotation' },
  { href: '#capabilities', headingId: 'lp-cap-h', label: 'Capabilities' },
];

const sample = {
  example: true,
  recordId: 'DEMO-01',
  version: 2,
  checks: {
    manifestSignature: 'passed',
    ciphertextHash: 'matched',
    authorSignature: 'passed',
  },
};

const capabilities = [
  ['Treatment folders', 'Bring referral letters, reports, and clinical images together for a care episode.'],
  ['Folder access', 'Folder owners assign access. Editors can add files, and viewers can read and download shared records.'],
  ['Version history', 'Upload a new version while keeping earlier versions available to current members.'],
  ['Activity logs', 'Review your sign-ins and activity. Folder owners can review the activity recorded for their folders.'],
];

function useMediaMatch(query) {
  const [matches, setMatches] = useState(() => (
    typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia(query).matches
      : false
  ));
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mq = window.matchMedia(query);
    const sync = () => setMatches(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, [query]);
  return matches;
}

export default function Landing() {
  const { user } = useAuth();
  const loc = useLocation();
  const navType = useNavigationType();
  const navigate = useNavigate();
  const isDesktopNav = useMediaMatch('(min-width: 1024px)');
  const [menuOpen, setMenuOpen] = useState(false);

  const mainRef = useRef(null);
  const headerRef = useRef(null);
  const brandLinkRef = useRef(null);
  const menuBtnRef = useRef(null);
  const menuSheetRef = useRef(null);
  const wasMenuOpenRef = useRef(false);
  const menuCloseActionRef = useRef({ type: 'dismiss', headingId: null });

  useEffect(() => {
    if (!loc.state?.fromWorkspace || navType === 'POP') return undefined;
    const raf = requestAnimationFrame(() => {
      window.scrollTo({ top: 0, behavior: 'auto' });
      mainRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [loc.state, navType]);

  const workspacePath = user ? (user.isAdmin ? '/admin/accounts' : '/dashboard') : '/login';
  const primaryLabel = user ? 'Open workspace' : 'Sign in';

  useEffect(() => {
    if (isDesktopNav && menuOpen) {
      const activeInsideSheet = Boolean(menuSheetRef.current?.contains(document.activeElement));
      menuCloseActionRef.current = { type: activeInsideSheet ? 'resize-focus' : 'resize', headingId: null };
      setMenuOpen(false);
    }
  }, [isDesktopNav, menuOpen]);

  // Mobile nav Escape, focus trap, scroll lock, and destination-aware focus restoration
  useEffect(() => {
    if (!menuOpen) {
      if (wasMenuOpenRef.current) {
        wasMenuOpenRef.current = false;
        const action = menuCloseActionRef.current;
        menuCloseActionRef.current = { type: 'dismiss', headingId: null };
        if (action.type === 'dismiss') {
          menuBtnRef.current?.focus();
        } else if (action.type === 'resize-focus') {
          requestAnimationFrame(() => {
            brandLinkRef.current?.focus();
          });
        } else if (action.type === 'navigate' && action.headingId) {
          requestAnimationFrame(() => {
            const targetHeading = document.getElementById(action.headingId);
            targetHeading?.scrollIntoView({ block: 'start' });
            targetHeading?.focus({ preventScroll: true });
          });
        }
      }
      return undefined;
    }

    wasMenuOpenRef.current = true;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusRaf = requestAnimationFrame(() => {
      menuSheetRef.current?.querySelector('a, button')?.focus();
    });

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        menuCloseActionRef.current = { type: 'dismiss', headingId: null };
        setMenuOpen(false);
        return;
      }
      if (e.key === 'Tab' && headerRef.current) {
        const focusable = Array.from(
          headerRef.current.querySelectorAll('a[href]:not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"])'),
        ).filter((el) => el.offsetParent !== null && !el.classList.contains('skip-link'));
        if (!focusable.length) return;
        const firstEl = focusable[0];
        const lastEl = focusable[focusable.length - 1];
        if (e.shiftKey && (document.activeElement === firstEl || !headerRef.current.contains(document.activeElement))) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && (document.activeElement === lastEl || !headerRef.current.contains(document.activeElement))) {
          e.preventDefault();
          firstEl.focus();
        }
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(focusRaf);
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  function handleMobileSectionJump(e, item) {
    e.preventDefault();
    menuCloseActionRef.current = { type: 'navigate', headingId: item.headingId };
    setMenuOpen(false);
    if (loc.hash !== item.href) navigate(item.href, { state: loc.state });
  }

  return (
    <div className="lp-page">
      <header ref={headerRef} className="lp-nav">
        <div className="lp-wrap lp-nav__bar">
          <a
            className="skip-link"
            href="#lp-main"
            tabIndex={menuOpen ? -1 : undefined}
            aria-hidden={menuOpen || undefined}
          >
            Skip to content
          </a>

          <Link ref={brandLinkRef} to="/" className="lp-nav__brand" aria-label="MedShare home" onClick={() => {
            if (!menuOpen) return;
            menuCloseActionRef.current = { type: 'dismiss', headingId: null };
            setMenuOpen(false);
          }}>
            <MedShareLogo size={36} tone="light" />
          </Link>

          <nav className="lp-nav__links" aria-label="Primary">
            {NAV_LINKS.map((item) => (
              <a key={item.href} href={item.href} className="lp-nav__link">
                {item.label}
              </a>
            ))}
          </nav>

          <div className="lp-nav__actions">
            <Link to={workspacePath} className="btn primary lp-nav__cta">
              {primaryLabel}
            </Link>
            <button
              ref={menuBtnRef}
              type="button"
              className="lp-nav__toggle"
              aria-label={menuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? 'lp-mobile-menu' : undefined}
              onClick={() => {
                menuCloseActionRef.current = { type: 'dismiss', headingId: null };
                setMenuOpen((o) => !o);
              }}
            >
              <Icon name={menuOpen ? 'x' : 'menu'} size={20} />
            </button>
          </div>
        </div>

        {menuOpen && (
          <div id="lp-mobile-menu" ref={menuSheetRef} className="lp-mobile-sheet" role="region" aria-label="Mobile navigation">
            <div className="lp-wrap lp-mobile-sheet__inner">
              {NAV_LINKS.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  className="lp-mobile-sheet__link"
                  onClick={(e) => handleMobileSectionJump(e, item)}
                >
                  {item.label}
                </a>
              ))}
              <div className="lp-mobile-sheet__actions">
                <Link
                  to={workspacePath}
                  className="btn primary block"
                  onClick={() => {
                    menuCloseActionRef.current = { type: 'route', headingId: null };
                    setMenuOpen(false);
                  }}
                >
                  {primaryLabel}
                </Link>
              </div>
            </div>
          </div>
        )}
      </header>

      <main ref={mainRef} id="lp-main" tabIndex={-1} inert={menuOpen ? '' : undefined}>
        <section className="lp-wrap lp-hero" aria-labelledby="lp-hero-h">
          <div className="lp-hero-copy">
            <h1 id="lp-hero-h">Clinical records, shared securely</h1>
            <p>MedShare encrypts files in your browser so authorized care teams can open them.</p>
            <div className="lp-hero-actions">
              <Link to={workspacePath} className="btn primary">{primaryLabel}<Icon name="chevron-right" size={16} /></Link>
              <a href="#workflow" className="lp-text-action">How it works</a>
            </div>
          </div>
          <img
            className="lp-hero-photo"
            src={`${import.meta.env.BASE_URL}images/hero-clinical-stage.jpg`}
            alt="Two hospital care team members reviewing a record together on a tablet"
            width="1200"
            height="896"
            fetchpriority="high"
          />
        </section>

        <div className="lp-workflow" id="workflow">
          <ol className="lp-wrap" aria-label="How to share a clinical file">
            {['Set up this device', 'Open a treatment folder', 'Encrypt and upload'].map((label) => (
              <li key={label}>{label}</li>
            ))}
          </ol>
        </div>

        <section className="lp-wrap lp-section" id="verification" aria-labelledby="lp-ver-h">
          <div className="lp-section-heading">
            <h2 id="lp-ver-h" tabIndex={-1}>Verify the file before it opens</h2>
            <p>Your browser checks the record’s signature and encrypted file hash. You can review the result in the file details or version history.</p>
          </div>
          <div className="lp-sample">
            <div className="lp-sample-header">
              <h3>Sample record</h3>
              <span className="mono">DEMO-01 · v2</span>
            </div>
            <p className="lp-sample-name">Discharge summary</p>
            <dl>
              <div><dt>Manifest signature</dt><dd>Passed</dd></div>
              <div><dt>Encrypted file hash</dt><dd>Matched</dd></div>
              <div><dt>Author signature</dt><dd>Passed</dd></div>
            </dl>
            <details className="technical">
              <summary>Technical details</summary>
              <pre>{JSON.stringify(sample, null, 2)}</pre>
            </details>
          </div>
        </section>

        <div className="lp-neutral-section">
          <section className="lp-wrap lp-section" id="architecture" aria-labelledby="lp-arch-h">
            <div className="lp-section-heading">
              <h2 id="lp-arch-h" tabIndex={-1}>What stays on the device</h2>
              <p>File contents and original filenames are encrypted before they leave your browser. The server keeps the information needed to route, organize, and audit shared records.</p>
            </div>
            <div className="lp-comparison">
              <div>
                <h3>In your browser</h3>
                <ul>
                  <li>Opens and encrypts clinical files and original filenames</li>
                  <li>Uses private keys to decrypt files and sign changes</li>
                  <li>Checks signatures and hashes before opening a record</li>
                </ul>
              </div>
              <div>
                <h3>On the server</h3>
                <ul>
                  <li>Encrypted files, encrypted key backups, and signed manifests</li>
                  <li>Display titles, categories, and treatment folder codes</li>
                  <li>Folder permissions and audit events</li>
                </ul>
              </div>
            </div>
          </section>
        </div>

        <section className="lp-wrap lp-section" id="rotation" aria-labelledby="lp-rot-h">
          <div className="lp-section-heading">
            <h2 id="lp-rot-h" tabIndex={-1}>Who updates a folder’s keys</h2>
            <p>When membership changes or a key is compromised, document access pauses while retained versions are re-encrypted.</p>
          </div>
          <dl className="lp-editorial-list">
            <div>
              <dt>Prepare the update</dt>
              <dd>A folder owner or an eligible editor re-encrypts the retained versions for the members who will have access.</dd>
            </div>
            <div>
              <dt>Verify and activate</dt>
              <dd>The folder owner verifies the prepared versions and activates the update. Authorized members can then open files again.</dd>
            </div>
          </dl>
        </section>

        <section className="lp-wrap lp-section lp-capabilities" id="capabilities" aria-labelledby="lp-cap-h">
          <div className="lp-section-heading">
            <h2 id="lp-cap-h" tabIndex={-1}>Tools for clinical handovers</h2>
          </div>
          <dl className="lp-editorial-list">
            {capabilities.map(([title, description]) => (
              <div key={title}><dt>{title}</dt><dd>{description}</dd></div>
            ))}
          </dl>
        </section>
      </main>

      <footer className="lp-footer" inert={menuOpen ? '' : undefined}>
        <div className="lp-wrap">
          <Link to="/" className="lp-nav__brand" aria-label="MedShare home"><MedShareLogo size={30} /></Link>
          <Link to={workspacePath} className="lp-text-action">{primaryLabel}<Icon name="chevron-right" size={16} /></Link>
        </div>
      </footer>
    </div>
  );
}
