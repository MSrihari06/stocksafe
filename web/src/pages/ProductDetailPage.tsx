import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api.js';
import { useCart } from '../cart/CartContext.js';
import { ProductArt } from '../components/ProductArt.js';
import { formatMoney } from '../format.js';

export function ProductDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { addItem } = useCart();
  const [quantity, setQuantity] = useState(1);
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['product', id],
    queryFn: () => api.getProduct(id ?? ''),
    enabled: Boolean(id),
  });

  if (isLoading) {
    return (
      <div className="empty-state" role="status" aria-live="polite">
        Loading product…
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="alert alert-error" role="alert">
        <p style={{ margin: '0 0 0.5rem' }}>
          {error instanceof Error ? error.message : 'Product not found.'}
        </p>
        <div className="row">
          <button type="button" className="btn btn-secondary" onClick={() => void refetch()}>
            Retry
          </button>
          <Link className="btn btn-secondary" to="/">
            Back to products
          </Link>
        </div>
      </div>
    );
  }

  const { product } = data;
  const pct =
    product.totalQty > 0
      ? Math.max(0, Math.min(100, Math.round((product.availableQty / product.totalQty) * 100)))
      : 0;

  const handleAdd = () => {
    const result = addItem(product, quantity);
    if (result.ok) {
      setFeedback({ kind: 'info', text: `Added ${quantity} × ${product.name} to cart.` });
    } else {
      setFeedback({ kind: 'error', text: result.error ?? 'Could not add to cart.' });
    }
  };

  return (
    <div className="stack">
      <Link to="/" className="muted" style={{ width: 'fit-content' }}>
        ← Back to products
      </Link>

      <section className="card card-elevated" aria-labelledby="product-heading">
        <div className="two-col detail-grid">
          <ProductArt
            sku={product.sku}
            name={product.name}
            soldOut={!product.inStock}
            variant="detail"
          />

          <div className="stack">
            <div className="row space-between" style={{ alignItems: 'flex-start' }}>
              <div>
                <span className="muted mono">{product.sku}</span>
                <h1 id="product-heading" className="page-title" style={{ margin: '0.15rem 0 0' }}>
                  {product.name}
                </h1>
              </div>
              {product.inStock ? (
                <span className={`badge ${pct <= 25 ? 'badge-warn' : 'badge-ok'}`}>
                  {product.availableQty} available
                </span>
              ) : (
                <span className="badge badge-danger">Sold out</span>
              )}
            </div>

            <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>
              {product.description || 'Limited-stock release with atomic reservation protection.'}
            </p>

            <div className="price-lg">{formatMoney(product.priceMinor, product.currency)}</div>

            <div>
              <div
                className="row space-between muted"
                style={{ fontSize: '0.82rem', marginBottom: '0.35rem' }}
              >
                <span>Stock remaining</span>
                <span className="mono">
                  {product.availableQty} / {product.totalQty}
                </span>
              </div>
              <div className="stock-meter">
                <div
                  className={`stock-meter-fill ${!product.inStock ? 'stock-out' : pct <= 25 ? 'stock-low' : 'stock-ok'}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>

            {feedback && (
              <div
                className={`alert ${feedback.kind === 'error' ? 'alert-error' : 'alert-info'} row space-between`}
                role={feedback.kind === 'error' ? 'alert' : 'status'}
                aria-live="polite"
              >
                <span>{feedback.text}</span>
                <Link
                  to="/cart"
                  className="btn btn-secondary"
                  style={{ padding: '0.35rem 0.7rem' }}
                >
                  View cart
                </Link>
              </div>
            )}

            {product.inStock ? (
              <div className="row">
                <label htmlFor="detail-qty" style={{ fontWeight: 600 }}>
                  Quantity
                </label>
                <input
                  id="detail-qty"
                  className="qty-input"
                  type="number"
                  min={1}
                  max={Math.min(100, product.availableQty)}
                  value={quantity}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    if (Number.isInteger(next) && next >= 1) {
                      setQuantity(Math.min(next, Math.min(100, product.availableQty)));
                    }
                  }}
                />
                <button type="button" className="btn btn-primary" onClick={handleAdd}>
                  Add to cart
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled
                style={{ width: 'fit-content' }}
              >
                Sold out
              </button>
            )}

            <div className="trust-note">
              Placing an order locks your units for <strong>10 minutes</strong> using a server-side
              deadline. Final price is always calculated by the server.
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
