import { useRef, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { USE_MOCK } from '../api/client';
import { Field, Loading, Notice } from '../components/ui';
import { Icon } from '../components/Icons';
import PortalHeader from '../components/PortalHeader';
import { demoNames } from '../utils/demoNames';

export function safeRedirectTarget(from, isAdmin) {
  const fallback = isAdmin ? '/admin/accounts' : '/folders';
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
  if (
    target.origin !== window.location.origin
    || pathname.startsWith('//')
    || pathname === '/'
    || /^\/login\/?$/i.test(pathname)
    || (!isAdmin && /^\/admin(?:\/|$)/i.test(pathname))
    || (isAdmin && /^\/(?:home|folders|dashboard|history|members|account|his)(?:\/|$)/i.test(pathname))
  ) {
    return fallback;
  }
  return target.pathname + target.search + target.hash;
}

const DEMO_USERS = [
  { email: 'riley@hospital.org', label: demoNames.riley, dept: 'Cardiology · Owner' },
  { email: 'alex@hospital.org', label: demoNames.alex, dept: 'Surgery · Editor' },
  { email: 'sam@hospital.org', label: demoNames.sam, dept: 'Respiratory · Staff' },
  { email: 'admin@hospital.org', label: demoNames.admin, dept: 'System Admin' },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function Login() {
  const { user, ready, login } = useAuth();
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

  if (!ready) {
    return (
      <div className="portal-loading">
        <Loading label="Checking session…" />
      </div>
    );
  }

  if (user) {
    const fromParam = new URLSearchParams(loc.search).get('from');
    return <Navigate to={safeRedirectTarget(loc.state?.from ?? fromParam, user.isAdmin)} replace />;
  }

  async function resetDemo() {
    const { resetMock } = await import('../api/mock.js');
    await resetMock();
    window.location.reload();
  }

  function validateEmail(val) {
    const t = val.trim();
    if (!t) return 'Enter your hospital email.';
    if (!EMAIL_RE.test(t)) return 'Enter a valid hospital email.';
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

    const submittedEmail = email.trim();
    const submittedPassword = password;
    setBusy(true);
    setErr('');
    try {
      const signedInUser = await login(submittedEmail, submittedPassword);
      setPassword('');
      if (!signedInUser) {
        setErr('Sign-in was interrupted. Please try again.');
      }
    } catch (x) {
      setPassword('');
      if (x.status === 401 || x.code === 'INVALID_CREDENTIALS' || x.code === 'ACCOUNT_DISABLED' || x.code === 'ACCOUNT_INACTIVE') {
        setErr('Incorrect email or password, or account is disabled.');
      } else if (!x.status || x.status >= 500) {
        setErr('Unable to reach the hospital authentication service.');
      } else {
        setErr(x.message || 'Sign-in failed. Please try again.');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="publicpage signin">
      <PortalHeader login />
      <div className="signstage">
        <section className="paper-login" aria-labelledby="signin-title">
          <div className="tabbed-back">
            <div className="tab-inside"><Icon name="lock" size={17} /> Staff portal</div>
          </div>
          <form className="entry-card" onSubmit={submit} noValidate>
            <h1 id="signin-title">Welcome back</h1>
            <p>Sign in with your hospital account.</p>

            {loc.state?.notice && <Notice tone="ok">{loc.state.notice}</Notice>}
            {err && <Notice tone="danger">{err}</Notice>}

            <Field label="Hospital email" htmlFor="email" error={emailErr} errorId="email-error">
              <div className="input-icon">
                <Icon name="users" size={19} />
                <input
                  ref={emailRef}
                  id="email"
                  className="input"
                  type="email"
                  required
                  autoFocus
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
              </div>
            </Field>

            <Field label="Password" htmlFor="pw" error={pwErr} errorId="pw-error">
              <div className="input-icon">
                <Icon name="lock" size={19} />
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
                  className="pass-eye"
                  aria-label={showPw ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPw((s) => !s)}
                >
                  <Icon name={showPw ? 'eye-off' : 'eye'} size={17} />
                </button>
              </div>
            </Field>

            <button className="access-btn" type="submit" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
              <Icon name="arrow-left" size={21} />
            </button>

            <details className="login-help" id="account-help" open={loc.hash === '#account-help' || undefined}>
              <summary>Need help signing in?</summary>
              <p>Contact Hospital IT Support (Ext. 4100) to verify your account or reset your password.</p>
            </details>
          </form>
        </section>
      </div>

      {USE_MOCK && (
        <section className="portal-demo-strip" aria-label="Demo accounts">
          <div className="portal-demo-strip__head">
            <span className="portal-demo-strip__title">Demo environment quick-fill</span>
            <button type="button" className="linkbtn linkbtn--compact" onClick={resetDemo}>
              Reset demo data
            </button>
          </div>
          <div className="demo-pills">
            {DEMO_USERS.map((d) => (
              <button
                key={d.email}
                type="button"
                className={`demo-pill${email === d.email ? ' is-selected' : ''}`}
                disabled={busy}
                onClick={() => {
                  setEmail(d.email);
                  setPassword('demo-password');
                  setEmailErr('');
                  setPwErr('');
                  setErr('');
                }}
              >
                <strong>{d.label}</strong>
                <span>{d.dept}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
