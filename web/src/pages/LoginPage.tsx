import { type FormEvent, useEffect, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { BrandMark } from '../components/Layout';
import { Icon } from '../components/Icon';
import { usePageTitle } from '../lib/hooks';

export function LoginPage() {
  usePageTitle('Sign in');
  const { user, login, completeMfa, loading } = useAuth();
  const ssoConfig = useQuery({
    queryKey: ['auth-config'],
    queryFn: () => api.get<{ ssoEnabled: boolean }>('/auth/config'),
  });
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mfaChallenge, setMfaChallenge] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setError(null);
  }, [email, password]);

  if (!loading && user) {
    const from = (location.state as { from?: string } | null)?.from;
    return <Navigate to={from && from !== '/login' ? from : '/'} replace />;
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      if (mfaChallenge) {
        await completeMfa(mfaChallenge, mfaCode.trim());
      } else {
        const challenge = await login(email.trim(), password);
        if (challenge) {
          setMfaChallenge(challenge.challengeToken);
          setSubmitting(false);
          return;
        }
      }
      const from = (location.state as { from?: string } | null)?.from;
      navigate(from && from !== '/login' ? from : '/', { replace: true });
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'Unable to sign in. Check the server is running.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="login-page">
      <section className="login-context" aria-label="About IncidentDeck">
        <div className="login-brand">
          <BrandMark large />
          <span className="brand-word">
            Incident<span>Deck</span>
          </span>
        </div>
        <div className="login-pitch">
          <span className="eyebrow">LOCAL-FIRST INCIDENT RESPONSE</span>
          <h1>
            Calm operations
            <br />
            under pressure.
          </h1>
          <p>
            Ingest telemetry, detect failure bursts, and run the response from one auditable
            workspace. No cloud dependency, no third-party control plane.
          </p>
        </div>
        <ul className="login-points">
          <li>
            <Icon name="activity" size={17} />
            <div>
              <strong>Deterministic alerting</strong>
              <span>Thresholds, windows and cooldowns evaluated against persisted events.</span>
            </div>
          </li>
          <li>
            <Icon name="shield" size={17} />
            <div>
              <strong>Append-only accountability</strong>
              <span>Every acknowledgement, assignment and resolution is preserved.</span>
            </div>
          </li>
          <li>
            <Icon name="server" size={17} />
            <div>
              <strong>Runs on your machine</strong>
              <span>SQLite persistence. Health checks, backups and migrations included.</span>
            </div>
          </li>
        </ul>
        <div className="login-context-foot">
          <span className="environment-dot" />
          Single-node deployment · data stays local
        </div>
      </section>

      <section className="login-form-side">
        <div className="login-card">
          <header>
            <span className="eyebrow">OPERATOR ACCESS</span>
            <h2>Sign in to IncidentDeck</h2>
            <p>Use the operator credentials created by local setup.</p>
          </header>

          <form onSubmit={handleSubmit} className="login-form" noValidate>
            <div className="field">
              <label htmlFor="email">Work email</label>
              <div className="input-icon-wrap">
                <Icon name="user" size={16} />
                <input
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  className="input input-with-icon"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="you@company.local"
                  required
                  autoFocus
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="password">Password</label>
              <div className="input-icon-wrap">
                <Icon name="key" size={16} />
                <input
                  id="password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  className="input input-with-icon input-with-action"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="Enter your password"
                  required
                />
                <button
                  type="button"
                  className="input-action"
                  onClick={() => setShowPassword((value) => !value)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            {mfaChallenge ? (
              <div className="field">
                <label htmlFor="mfa-login-code">Authenticator code</label>
                <div className="input-icon-wrap">
                  <Icon name="shield" size={16} />
                  <input
                    id="mfa-login-code"
                    name="mfa-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    className="input input-with-icon"
                    value={mfaCode}
                    onChange={(event) => setMfaCode(event.target.value)}
                    placeholder="123456"
                    required
                    autoFocus
                  />
                </div>
                <span className="field-hint">Password accepted — enter the 6-digit code from your authenticator app, or a backup code.</span>
              </div>
            ) : null}

            {error ? (
              <div className="login-error" role="alert">
                <Icon name="alert" size={16} />
                {error}
              </div>
            ) : null}

            <button type="submit" className="button button-primary login-submit" disabled={submitting}>
              {submitting ? <span className="button-spinner" /> : null}
              {submitting ? 'Verifying…' : mfaChallenge ? 'Verify code' : 'Sign in'}
              {!submitting ? <Icon name="arrowUpRight" size={16} /> : null}
            </button>
            {ssoConfig.data?.ssoEnabled ? (
              <a className="button button-secondary login-submit" href="/api/auth/oidc/login">
                Continue with SSO
                <Icon name="arrowUpRight" size={16} />
              </a>
            ) : null}
          </form>

          <div className="login-note">
            <Icon name="shield" size={15} />
            <span>Sessions are HTTP-only and expire automatically. Failed attempts are rate limited.</span>
          </div>
        </div>
        <p className="login-help">
          First run? Execute <code>npm run setup</code> to create credentials and seed the local database.
        </p>
      </section>
    </div>
  );
}
