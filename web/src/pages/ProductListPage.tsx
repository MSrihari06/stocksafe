import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type Product } from '../api.js';
import { useCart } from '../cart/CartContext.js';
import { ProductArt } from '../components/ProductArt.js';
import { formatMoney } from '../format.js';

function stockPercent(product: Product): number {
  if (product.totalQty <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((product.availableQty / product.totalQty) * 100)));
}

export function ProductListPage() {
  const [page, setPage] = useState(1);
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const { addItem } = useCart();

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['products', page],
    queryFn: () => api.listProducts(page, 12),
  });

  const handleQuickAdd = (product: Product) => {
    const result = addItem(product, 1);
    if (result.ok) {
      setFeedback({ kind: 'info', text: `Added 1 × ${product.name} to cart.` });
    } else {
      setFeedback({ kind: 'error', text: result.error ?? 'Could not add item to cart.' });
    }
  };

  return (
    <section aria-labelledby="products-heading">
      <div className="hero">
        <div className="hero-eyebrow">
          <span className="hero-dot" aria-hidden="true" />
          Live Release Vault
        </div>
        <h1 id="products-heading">Limited-Stock Drops</h1>
        <p>
          Every item reserved here is locked atomically in PostgreSQL for 10 minutes with idempotent
          checkout and webhook-verified payment confirmation.
        </p>
        <div className="hero-chips">
          <span className="hero-chip">Atomic Stock Holds</span>
          <span className="hero-chip">10-Min Server Countdown</span>
          <span className="hero-chip">Zero Oversell Design</span>
        </div>
      </div>

      {feedback && (
        <div
          className={`alert ${feedback.kind === 'error' ? 'alert-error' : 'alert-info'} row space-between`}
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          style={{ marginBottom: '1.25rem' }}
        >
          <span>{feedback.text}</span>
          {feedback.kind === 'info' && (
            <Link to="/cart" className="btn btn-secondary" style={{ padding: '0.35rem 0.7rem' }}>
              View cart →
            </Link>
          )}
        </div>
      )}

      {isLoading && (
        <div className="grid" role="status" aria-live="polite" aria-label="Loading products">
          {[0, 1, 2].map((idx) => (
            <div key={idx} className="card product-card">
              <div className="skeleton-media" />
              <div className="product-card-body">
                <div className="skeleton-line" style={{ width: '70%', height: '18px' }} />
                <div className="skeleton-line" style={{ width: '92%' }} />
                <div className="skeleton-line" style={{ width: '40%', height: '22px' }} />
              </div>
            </div>
          ))}
        </div>
      )}

      {isError && (
        <div className="alert alert-error" role="alert">
          <p style={{ margin: '0 0 0.65rem' }}>
            {error instanceof Error ? error.message : 'Failed to load products.'}
          </p>
          <button type="button" className="btn btn-secondary" onClick={() => void refetch()}>
            Retry
          </button>
        </div>
      )}

      {!isLoading && !isError && data && data.items.length === 0 && (
        <div className="empty-state">
          <p style={{ margin: 0 }}>No products are available right now. Check back soon.</p>
        </div>
      )}

      {!isLoading && !isError && data && data.items.length > 0 && (
        <>
          <div className="grid">
            {data.items.map((product) => {
              const pct = stockPercent(product);
              const barClass = !product.inStock
                ? 'stock-out'
                : pct <= 25
                  ? 'stock-low'
                  : 'stock-ok';
              return (
                <article key={product.id} className="card product-card">
                  <Link to={`/products/${product.id}`} tabIndex={-1} aria-hidden="true">
                    <ProductArt sku={product.sku} name={product.name} soldOut={!product.inStock} />
                  </Link>
                  <div className="product-card-body">
                    <div className="row space-between" style={{ alignItems: 'flex-start' }}>
                      <h2>
                        <Link to={`/products/${product.id}`}>{product.name}</Link>
                      </h2>
                      {product.inStock ? (
                        <span className={`badge ${pct <= 25 ? 'badge-warn' : 'badge-ok'}`}>
                          {product.availableQty} left
                        </span>
                      ) : (
                        <span className="badge badge-danger">Sold out</span>
                      )}
                    </div>
                    <p className="muted" style={{ margin: 0 }}>
                      {product.description || `SKU: ${product.sku}`}
                    </p>
                    <div
                      className="stock-meter"
                      title={`${product.availableQty} of ${product.totalQty} remaining`}
                    >
                      <div
                        className={`stock-meter-fill ${barClass}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <div className="price">{formatMoney(product.priceMinor, product.currency)}</div>
                    <div className="row space-between" style={{ marginTop: 'auto' }}>
                      <Link className="btn btn-secondary" to={`/products/${product.id}`}>
                        View details
                      </Link>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!product.inStock}
                        onClick={() => handleQuickAdd(product)}
                      >
                        {product.inStock ? 'Add to cart' : 'Sold out'}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>

          {data.totalPages > 1 && (
            <nav className="pagination" aria-label="Product pagination">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </button>
              <span className="muted">
                Page {data.page} of {data.totalPages}
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={page >= data.totalPages}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
