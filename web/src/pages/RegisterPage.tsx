import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api.js';
import { useAuth } from '../auth/AuthContext.js';

export function RegisterPage() {
  const { setSession } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const response = await api.register({ email: email.trim(), password });
      setSession(response);
      navigate('/', { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(`${err.message} (ref: ${err.requestId})`);
      } else {
        setError('Registration failed. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-wrapper">
      <section className="card form-card" aria-labelledby="register-heading">
        <div className="auth-header">
          <span className="badge badge-ok">Customer Account</span>
          <h1 id="register-heading" className="page-title" style={{ margin: '0.2rem 0 0' }}>
            Create account
          </h1>
          <p className="muted" style={{ margin: 0 }}>
            Sign up in seconds to claim limited-stock drops.
          </p>
        </div>
        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}
        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="stack">
          <div className="field">
            <label htmlFor="register-email">Email</label>
            <input
              id="register-email"
              type="email"
              autoComplete="email"
              placeholder="you@example.com"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="register-password">Password</label>
            <input
              id="register-password"
              type="password"
              autoComplete="new-password"
              placeholder="Create a strong password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-describedby="password-help"
            />
            <span id="password-help" className="muted" style={{ fontSize: '0.82rem' }}>
              At least 10 characters with uppercase, lowercase, digit, and special character.
            </span>
          </div>
          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', padding: '0.72rem 1rem' }}
            disabled={submitting}
          >
            {submitting ? 'Creating account…' : 'Register'}
          </button>
        </form>
        <p className="muted" style={{ margin: '0.25rem 0 0', textAlign: 'center' }}>
          Already have an account? <Link to="/login">Log in</Link>
        </p>
      </section>
    </div>
  );
}
