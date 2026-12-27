import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api.js';
import { useAuth } from '../auth/AuthContext.js';
import { useCart } from '../cart/CartContext.js';
import { ProductArt } from '../components/ProductArt.js';
import { formatMoney } from '../format.js';

const PENDING_KEY_PREFIX = 'stocksafe.idempotency.';

function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `order-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function getOrCreatePendingKey(signature: string): string {
  if (!signature) return createIdempotencyKey();
  try {
    const storageKey = `${PENDING_KEY_PREFIX}${signature}`;
    const existing = window.sessionStorage.getItem(storageKey);
    if (existing) return existing;
    const created = createIdempotencyKey();
    window.sessionStorage.setItem(storageKey, created);
    return created;
  } catch {
    return createIdempotencyKey();
  }
}

function clearPendingKey(signature: string): void {
  if (!signature) return;
  try {
    window.sessionStorage.removeItem(`${PENDING_KEY_PREFIX}${signature}`);
  } catch {
    // Ignore storage errors.
  }
}

export function CartPage() {
  const { items, totalUnits, previewTotalMinor, currency, updateQuantity, removeItem, clearCart } =
    useCart();
  const { token } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const cartSignature = useMemo(
    () => items.map((item) => `${item.productId}:${item.quantity}`).join('|'),
    [items],
  );
  // Persist the Idempotency-Key per cart attempt in sessionStorage so refresh/retry reuses it.
  const idempotencyKeyRef = useRef<string>(getOrCreatePendingKey(cartSignature));

  useEffect(() => {
    idempotencyKeyRef.current = getOrCreatePendingKey(cartSignature);
  }, [cartSignature]);

  const placeOrderMutation = useMutation({
    mutationFn: () => {
      if (!token) {
        throw new Error('Please log in to place an order.');
      }
      return api.createOrder(
        token,
        idempotencyKeyRef.current,
        items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
      );
    },
    onSuccess: (data) => {
      clearPendingKey(cartSignature);
      clearCart();
      idempotencyKeyRef.current = createIdempotencyKey();
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      navigate(`/orders/${data.order.id}`);
    },
    onError: (err: unknown) => {
      if (err instanceof ApiError) {
        setError(`${err.message} (ref: ${err.requestId})`);
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Could not place order. Please try again.');
      }
    },
  });

  const handlePlaceOrder = () => {
    setError(null);
    if (!token) {
      navigate('/login', { state: { from: '/cart' } });
      return;
    }
    placeOrderMutation.mutate();
  };

  return (
    <section aria-labelledby="cart-heading">
      <div className="row space-between" style={{ marginBottom: '1rem' }}>
        <h1 id="cart-heading" className="page-title" style={{ margin: 0 }}>
          Your Cart
        </h1>
        {items.length > 0 && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              clearPendingKey(cartSignature);
              clearCart();
            }}
            disabled={placeOrderMutation.isPending}
          >
            Clear cart
          </button>
        )}
      </div>

      {error && (
        <div className="alert alert-error" role="alert" style={{ marginBottom: '1rem' }}>
          {error}
        </div>
      )}

      {items.length === 0 ? (
        <div
          className="empty-state card-elevated"
          style={{ maxWidth: '520px', margin: '1rem auto' }}
        >
          <p
            style={{
              fontSize: '1.05rem',
              fontWeight: 700,
              margin: '0 0 0.35rem',
              color: 'var(--ink)',
            }}
          >
            Your cart is empty.
          </p>
          <p className="muted" style={{ margin: '0 0 1.25rem' }}>
            Explore live limited-stock drops and lock your hold for 10 minutes at checkout.
          </p>
          <Link className="btn btn-primary" to="/">
            Browse products
          </Link>
        </div>
      ) : (
        <div className="two-col">
          <div className="card card-elevated">
            <h2 className="section-heading">Items ({totalUnits})</h2>
            <div>
              {items.map((item) => (
                <div key={item.productId} className="cart-row">
                  <div className="cart-item-meta">
                    <ProductArt sku={item.productId} name={item.name} variant="thumb" />
                    <div>
                      <strong style={{ fontSize: '1rem' }}>{item.name}</strong>
                      <div className="muted">
                        Preview price: {formatMoney(item.previewUnitPriceMinor, item.currency)} each
                      </div>
                      <div className="muted" style={{ fontSize: '0.8rem' }}>
                        Max available: {item.maxAvailable}
                      </div>
                    </div>
                  </div>
                  <div className="row">
                    <label htmlFor={`qty-${item.productId}`} className="muted">
                      Qty
                    </label>
                    <input
                      id={`qty-${item.productId}`}
                      className="qty-input"
                      type="number"
                      min={1}
                      max={Math.max(1, item.maxAvailable)}
                      value={item.quantity}
                      onChange={(e) => {
                        const next = Number(e.target.value);
                        if (Number.isInteger(next) && next >= 1) {
                          updateQuantity(item.productId, next);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => removeItem(item.productId)}
                      aria-label={`Remove ${item.name}`}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <aside className="card card-elevated summary-card" aria-label="Order summary">
            <h2 className="section-heading">Order Summary</h2>
            <div className="summary-line">
              <span>Units</span>
              <span className="mono">{totalUnits}</span>
            </div>
            <div className="summary-line">
              <span>Reservation hold</span>
              <span className="badge badge-warn">10 min</span>
            </div>
            <div className="summary-total">
              <span style={{ fontWeight: 700 }}>Estimated total</span>
              <span className="price">{formatMoney(previewTotalMinor, currency)}</span>
            </div>
            <div className="trust-note">
              Final price and stock are confirmed by the server. Retries safely reuse one{' '}
              <code>Idempotency-Key</code>.
            </div>
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: '100%', padding: '0.75rem 1rem' }}
              onClick={handlePlaceOrder}
              disabled={placeOrderMutation.isPending}
            >
              {placeOrderMutation.isPending
                ? 'Placing order…'
                : token
                  ? 'Place order'
                  : 'Log in to place order'}
            </button>
            <Link to="/" className="muted" style={{ textAlign: 'center', fontSize: '0.86rem' }}>
              ← Continue browsing drops
            </Link>
          </aside>
        </div>
      )}
    </section>
  );
}
