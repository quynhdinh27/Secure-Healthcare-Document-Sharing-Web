import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { MedKeyLogo } from './MedKey';
import { Modal } from './ui';
import { Icon } from './Icons';

export default function PortalHeader({ login = false }) {
  const [support, setSupport] = useState(false);
  return (
    <header className="portalnav edge">
      <Link to="/" aria-label="MedKey home">
        <MedKeyLogo />
      </Link>
      <nav aria-label="Hospital portal">
        {login ? (
          <Link to="/" className="return-link">
            <Icon name="arrow-left" /> Back to home
          </Link>
        ) : (
          <>
            <a href="#tour">How it works</a>
            <a href="#rights">Access &amp; privacy</a>
          </>
        )}
        <button className="support" type="button" onClick={() => setSupport(true)}>
          IT support <Icon name="arrow-left" size={17} />
        </button>
      </nav>
      {support &&
        createPortal(
          <Modal title="Hospital IT support" onClose={() => setSupport(false)}>
            <p>
              Call Hospital IT at <strong>extension 4100</strong> for a new staff account, a password reset or help
              with sign-in.
            </p>
          </Modal>,
          document.body,
        )}
    </header>
  );
}
