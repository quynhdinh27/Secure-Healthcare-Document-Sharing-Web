import { useRef, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { USE_MOCK } from '../api/client';
import { Button, Field, Notice } from '../components/ui';
import { Icon } from '../components/Icons';
import { MedShareLogo } from '../components/MedShareLogo';

function safeRedirectTarget(from, isAdmin) {
  const fallback = isAdmin ? '/admin/accounts' : '/dashboard';
  if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('//') || /[\\\s]/.test(from)) {
    return fallback;
  }
  const target = new URL(from, window.location.origin);
  let pathname;
  try {
    pathname = decodeURI(target.pathname);
  } catch {
    return fallback;
  }
  if (target.origin !== window.location.origin || pathname.startsWith('//')
      || /^\/login\/?$/i.test(pathname) || (!isAdmin && /^\/admin(?:\/|$)/i.test(pathname))) {
    return fallback;
  }
  return target.pathname + target.search + target.hash;
}

const DEMO_USERS = [
  { email: 'riley@hospital.org', label: 'Dr. Riley (Owner)' },
  { email: 'alex@hospital.org', label: 'Dr. Alex (Staff)' },
  { email: 'sam@hospital.org', label: 'Nurse Sam (Viewer)' },
  { email: 'admin@hospital.org', label: 'Hospital Admin' },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function Login() {
  const { user, login } = useAuth();
  const loc = useLocation();
  const emailRef = useRef(null);
  const pwRef = useRef(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [emailErr, setEmailErr] = useState('');
  const [pwErr, setPwErr] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  if (user) {
    return <Navigate to={safeRedirectTarget(loc.state?.from, user.isAdmin)} replace />;
  }

  async function resetDemo() {
    const { resetMock } = await import('../api/mock.js');
    await resetMock();
    window.location.reload();
  }

  function validateEmail(val) {
    const t = val.trim();
    if (!t) return 'Enter your hospital email address.';
    if (!EMAIL_RE.test(t)) return 'Enter a valid hospital email address.';
    return '';
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const eMsg = validateEmail(email);
    const pMsg = password ? '' : 'Enter your password.';
    setEmailErr(eMsg);
    setPwErr(pMsg);
    if (eMsg) {
      emailRef.current?.focus();
      return;
    }
    if (pMsg) {
      pwRef.current?.focus();
      return;
    }

    setBusy(true);
    setErr('');
    try {
      const signedInUser = await login(email.trim(), password);
      if (!signedInUser) {
        setErr('Sign-in was interrupted by a session change. Please sign in again.');
      }
    } catch (x) {
      if (x.status === 401 || x.code === 'INVALID_CREDENTIALS' || x.code === 'ACCOUNT_DISABLED') {
        setErr('Email or password is incorrect, or this hospital account is disabled.');
      } else if (!x.status || x.status >= 500) {
        setErr('Cannot reach the MedShare authentication server. Check your hospital network and try again.');
      } else {
        setErr(x.message || 'Sign-in failed. Refresh the page and try again.');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <header className="login-topbar">
        <div className="lp-wrap login-topbar__bar">
          <Link to="/" className="lp-nav__brand" aria-label="MedShare overview">
            <MedShareLogo size={36} tone="light" />
          </Link>
          <Link to="/" className="login-back-link">
            <Icon name="arrow-left" size={15} />
            <span>Back to overview</span>
          </Link>
        </div>
      </header>

      <main className="login-main">
        <div className="lp-wrap login-inner">
          <form className="login-card" onSubmit={submit} noValidate>
            <h1>Sign in to MedShare</h1>
            <p className="sub">Use your hospital account to access MedShare.</p>
            {err && <Notice tone="danger">{err}</Notice>}
            <Field
              label="Hospital email"
              htmlFor="email"
              error={emailErr}
              errorId="email-error"
            >
              <input
                ref={emailRef}
                id="email"
                className="input"
                type="email"
                required
                readOnly={busy}
                autoComplete="username"
                placeholder="name@hospital.org"
                aria-invalid={emailErr ? 'true' : undefined}
                aria-describedby={emailErr ? 'email-error' : undefined}
                value={email}
                onBlur={() => email.trim() && setEmailErr(validateEmail(email))}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (emailErr) setEmailErr('');
                }}
              />
            </Field>
            <Field label="Password" htmlFor="pw" error={pwErr} errorId="pw-error">
              <div className="input-wrap">
                <input
                  ref={pwRef}
                  id="pw"
                  className="input"
                  type={showPw ? 'text' : 'password'}
                  required
                  readOnly={busy}
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  aria-invalid={pwErr ? 'true' : undefined}
                  aria-describedby={pwErr ? 'pw-error' : undefined}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (pwErr) setPwErr('');
                  }}
                />
                <button
                  type="button"
                  className="input-toggle"
                  aria-label={showPw ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPw((s) => !s)}
                >
                  <Icon name={showPw ? 'eye-off' : 'eye'} size={17} />
                </button>
              </div>
            </Field>
            <Button variant="primary" block type="submit" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
            </Button>
            <details className="login-help">
              <summary>Need help signing in?</summary>
              <p>Contact your Hospital Administrator for a password reset or help with an inactive account.</p>
            </details>
            {USE_MOCK && (
              <div className="demo-box">
                <b>Demo mock mode</b> — quick-fill an account (any password):
                <div className="demo-pills">
                  {DEMO_USERS.map((d) => (
                    <button
                      key={d.email}
                      type="button"
                      className="demo-pill"
                      onClick={() => {
                        setEmail(d.email);
                        setPassword('demo-password');
                        setEmailErr('');
                        setPwErr('');
                        setErr('');
                      }}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
                <div className="demo-reset">
                  <button type="button" className="linkbtn" onClick={resetDemo}>
                    Reset mock dataset
                  </button>
                </div>
              </div>
            )}
          </form>

          <picture className="login-showcase">
            <source media="(min-width: 961px)" srcSet={`${import.meta.env.BASE_URL}images/login-vault-stage.jpg`} />
            <img
              src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs="
              alt=""
              width="1199"
              height="1312"
            />
          </picture>
        </div>
      </main>
    </div>
  );
}
