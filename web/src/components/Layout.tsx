import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.js';
import { useCart } from '../cart/CartContext.js';

export function Layout() {
  const { user, logout } = useAuth();
  const { totalUnits } = useCart();
  const navigate = useNavigate();

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  const initial = user?.email.slice(0, 1).toUpperCase() ?? 'U';

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <header className="site-header">
        <div className="header-inner">
          <Link className="brand" to="/">
            <span className="brand-mark" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                <path
                  d="M12 2L4 5.5v6c0 5.2 3.4 9.7 8 11 4.6-1.3 8-5.8 8-11v-6L12 2Z"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinejoin="round"
                />
                <path
                  d="M8.5 12l2.5 2.5L16 9.5"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            StockSafe
          </Link>
          <nav className="nav-links" aria-label="Primary">
            <NavLink to="/" end>
              Products
            </NavLink>
            <NavLink to="/cart">Cart ({totalUnits})</NavLink>
            {user ? (
              <>
                <NavLink to="/orders">My Orders</NavLink>
                {user.role === 'admin' && <NavLink to="/admin">Admin</NavLink>}
                <span className="nav-divider" aria-hidden="true" />
                <span className="nav-user-pill">
                  <span className="nav-avatar" aria-hidden="true">
                    {initial}
                  </span>
                  <span className="nav-user-email" title={user.email}>
                    {user.email}
                  </span>
                </span>
                <button type="button" className="nav-link-btn" onClick={handleLogout}>
                  Log out
                </button>
              </>
            ) : (
              <>
                <span className="nav-divider" aria-hidden="true" />
                <NavLink to="/login">Log in</NavLink>
                <NavLink to="/register" className="nav-cta">
                  Register
                </NavLink>
              </>
            )}
          </nav>
        </div>
      </header>
      <main id="main-content" className="container">
        <Outlet />
      </main>
      <footer className="site-footer">
        <div className="footer-inner">
          <span>
            <strong>StockSafe</strong> — Event-Driven Order &amp; Payment Platform
          </span>
          <span>Atomic stock locking · Idempotent checkout · Raw-body HMAC webhooks</span>
        </div>
      </footer>
    </div>
  );
}
