import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api.js';
import { useAuth } from '../auth/AuthContext.js';

interface LocationState {
  readonly from?: string;
}

export function LoginPage() {
  const { setSession } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as LocationState | null)?.from ?? '/';

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const response = await api.login({ email: email.trim(), password });
      setSession(response);
      navigate(from, { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(`${err.message} (ref: ${err.requestId})`);
      } else {
        setError('Login failed. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-wrapper">
      <section className="card form-card" aria-labelledby="login-heading">
        <div className="auth-header">
          <span className="badge badge-ok">Secure Sign-In</span>
          <h1 id="login-heading" className="page-title" style={{ margin: '0.2rem 0 0' }}>
            Log in
          </h1>
          <p className="muted" style={{ margin: 0 }}>
            Access your reserved holds, orders, and checkout status.
          </p>
        </div>
        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}
        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="stack">
          <div className="field">
            <label htmlFor="login-email">Email</label>
            <input
              id="login-email"
              type="email"
              autoComplete="email"
              placeholder="you@example.com"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="login-password">Password</label>
            <input
              id="login-password"
              type="password"
              autoComplete="current-password"
              placeholder="Enter your password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', padding: '0.72rem 1rem' }}
            disabled={submitting}
          >
            {submitting ? 'Logging in…' : 'Log in'}
          </button>
        </form>
        <p className="muted" style={{ margin: '0.25rem 0 0', textAlign: 'center' }}>
          New here? <Link to="/register">Create an account</Link>
        </p>
      </section>
    </div>
  );
}
