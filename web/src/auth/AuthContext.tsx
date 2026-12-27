import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, type AuthResponse, type User } from '../api.js';

/**
 * Token storage trade-off (F1):
 * We store the short-lived (15-minute) JWT in `sessionStorage` so a page refresh in the same tab
 * keeps checkout/order state intact (required in F2) while clearing the token automatically when
 * the tab closes (narrower persistence than `localStorage`).
 *
 * Security limitation: ANY web storage (`sessionStorage` or `localStorage`) is readable by
 * JavaScript injected via XSS. The stronger production alternative is an `HttpOnly; Secure;
 * SameSite=Lax` cookie issued by the auth/gateway service (paired with CSRF protection), or an
 * in-memory access token backed by an `HttpOnly` refresh cookie.
 */
const TOKEN_STORAGE_KEY = 'stocksafe.accessToken';

export interface AuthContextValue {
  readonly token: string | null;
  readonly user: User | null;
  readonly isLoading: boolean;
  readonly setSession: (response: AuthResponse) => void;
  readonly logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function readStoredToken(): string | null {
  try {
    return window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredToken(token: string | null): void {
  try {
    if (token) {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota/privacy mode failures; session stays in memory for this view.
  }
}

export function AuthProvider({ children }: { readonly children: ReactNode }) {
  const [token, setToken] = useState<string | null>(() => readStoredToken());
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(() => readStoredToken() !== null);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    writeStoredToken(null);
    setIsLoading(false);
  }, []);

  const setSession = useCallback((response: AuthResponse) => {
    setToken(response.accessToken);
    setUser(response.user);
    writeStoredToken(response.accessToken);
    setIsLoading(false);
  }, []);

  useEffect(() => {
    if (!token) {
      setUser(null);
      setIsLoading(false);
      return;
    }
    if (user) {
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    api
      .me(token)
      .then((res) => {
        if (!cancelled) {
          setUser(res.user);
          setIsLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          if (err instanceof ApiError && err.status === 401) {
            logout();
          } else {
            setIsLoading(false);
          }
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token, user, logout]);

  return (
    <AuthContext.Provider value={{ token, user, isLoading, setSession, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
