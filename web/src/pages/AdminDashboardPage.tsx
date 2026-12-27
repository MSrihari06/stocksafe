import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, type FailedNotification } from '../api.js';
import { useAuth } from '../auth/AuthContext.js';
import { formatMoney, formatTimestamp } from '../format.js';

type AdminTab = 'products' | 'orders' | 'notifications';

export function AdminDashboardPage() {
  const { token, isLoading: authLoading } = useAuth();
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<AdminTab>('products');
  const [productSearch, setProductSearch] = useState('');
  const [productPage, setProductPage] = useState(1);
  const [orderSearch, setOrderSearch] = useState('');
  const [orderStatus, setOrderStatus] = useState('');
  const [orderPage, setOrderPage] = useState(1);
  const [notifSearch, setNotifSearch] = useState('');
  const [notifPage, setNotifPage] = useState(1);
  const [pendingReplay, setPendingReplay] = useState<FailedNotification | null>(null);
  const [actionMessage, setActionMessage] = useState<{
    kind: 'info' | 'error';
    text: string;
  } | null>(null);

  const [newSku, setNewSku] = useState('');
  const [newName, setNewName] = useState('');
  const [newPriceMinor, setNewPriceMinor] = useState('10000');
  const [newCurrency, setNewCurrency] = useState('INR');
  const [newStock, setNewStock] = useState('10');

  const productsQuery = useQuery({
    queryKey: ['admin-products', productPage, productSearch, token],
    queryFn: () =>
      api.adminListProducts(token ?? '', { page: productPage, limit: 10, search: productSearch }),
    enabled: Boolean(token && tab === 'products'),
  });

  const ordersQuery = useQuery({
    queryKey: ['admin-orders', orderPage, orderSearch, orderStatus, token],
    queryFn: () =>
      api.adminListOrders(token ?? '', {
        page: orderPage,
        limit: 10,
        search: orderSearch,
        ...(orderStatus ? { status: orderStatus } : {}),
      }),
    enabled: Boolean(token && tab === 'orders'),
  });

  const notificationsQuery = useQuery({
    queryKey: ['admin-failed-notifications', notifPage, notifSearch, token],
    queryFn: () =>
      api.adminListFailedNotifications(token ?? '', {
        page: notifPage,
        limit: 10,
        search: notifSearch,
      }),
    enabled: Boolean(token && tab === 'notifications'),
  });

  const createProductMutation = useMutation({
    mutationFn: () =>
      api.adminCreateProduct(token ?? '', {
        sku: newSku.trim(),
        name: newName.trim(),
        description: '',
        priceMinor: Number.parseInt(newPriceMinor, 10),
        currency: newCurrency.trim().toUpperCase(),
        initialStock: Number.parseInt(newStock, 10),
      }),
    onSuccess: (res) => {
      setActionMessage({ kind: 'info', text: `Created product ${res.product.sku}.` });
      setNewSku('');
      setNewName('');
      void queryClient.invalidateQueries({ queryKey: ['admin-products'] });
    },
    onError: (err: unknown) => {
      setActionMessage({
        kind: 'error',
        text: err instanceof ApiError ? `${err.message} (ref: ${err.requestId})` : 'Create failed.',
      });
    },
  });

  const stockAdjustMutation = useMutation({
    mutationFn: (vars: { id: string; stockDelta: number }) =>
      api.adminUpdateProduct(token ?? '', vars.id, { stockDelta: vars.stockDelta }),
    onSuccess: (res) => {
      setActionMessage({
        kind: 'info',
        text: `Updated stock for ${res.product.sku}: ${res.product.availableQty} available.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['admin-products'] });
    },
    onError: (err: unknown) => {
      setActionMessage({
        kind: 'error',
        text: err instanceof ApiError ? `${err.message} (ref: ${err.requestId})` : 'Update failed.',
      });
    },
  });

  const replayMutation = useMutation({
    mutationFn: (deliveryId: string) => api.adminReplayNotification(token ?? '', deliveryId),
    onSuccess: (res) => {
      setActionMessage({ kind: 'info', text: `Queued replay for ${res.delivery.id}.` });
      setPendingReplay(null);
      void queryClient.invalidateQueries({ queryKey: ['admin-failed-notifications'] });
    },
    onError: (err: unknown) => {
      setActionMessage({
        kind: 'error',
        text: err instanceof ApiError ? `${err.message} (ref: ${err.requestId})` : 'Replay failed.',
      });
      setPendingReplay(null);
    },
  });

  if (authLoading) {
    return (
      <div className="empty-state" role="status">
        Checking session…
      </div>
    );
  }

  if (!token) {
    return (
      <section className="empty-state" style={{ maxWidth: '520px', margin: '1rem auto' }}>
        <h1 className="page-title">Admin Dashboard</h1>
        <p className="muted" style={{ margin: '0 0 1rem' }}>
          Log in with an admin account to continue.
        </p>
        <Link className="btn btn-primary" to="/login" state={{ from: '/admin' }}>
          Log in
        </Link>
      </section>
    );
  }

  const productItems = productsQuery.data?.items ?? [];
  const totalAvailable = productItems.reduce((sum, p) => sum + p.availableQty, 0);
  const totalReserved = productItems.reduce((sum, p) => sum + p.reservedQty, 0);
  const totalSold = productItems.reduce((sum, p) => sum + p.soldQty, 0);

  const handleCreateProduct = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setActionMessage(null);
    createProductMutation.mutate();
  };

  return (
    <section aria-labelledby="admin-heading" className="stack">
      <div className="row space-between">
        <div>
          <span
            className="muted"
            style={{ fontSize: '0.78rem', fontWeight: 700, letterSpacing: '0.05em' }}
          >
            OPERATIONS CONSOLE
          </span>
          <h1 id="admin-heading" className="page-title" style={{ margin: '0.1rem 0 0' }}>
            Admin Dashboard
          </h1>
        </div>
        <span className="badge badge-ok">Server-enforced RBAC</span>
      </div>

      <div className="tab-bar" role="tablist" aria-label="Admin sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'products'}
          className="tab-btn"
          onClick={() => setTab('products')}
        >
          Products &amp; Stock
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'orders'}
          className="tab-btn"
          onClick={() => setTab('orders')}
        >
          Orders
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'notifications'}
          className="tab-btn"
          onClick={() => setTab('notifications')}
        >
          Failed Notifications
        </button>
      </div>

      {actionMessage && (
        <div
          className={`alert ${actionMessage.kind === 'error' ? 'alert-error' : 'alert-info'}`}
          role={actionMessage.kind === 'error' ? 'alert' : 'status'}
        >
          {actionMessage.text}
        </div>
      )}

      {tab === 'products' && (
        <div className="stack">
          {productsQuery.data && (
            <div className="kpi-grid">
              <div className="kpi-card">
                <div className="kpi-label">Catalog SKUs</div>
                <div className="kpi-value">{productsQuery.data.total}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Available (page)</div>
                <div className="kpi-value">{totalAvailable}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Reserved (page)</div>
                <div className="kpi-value">{totalReserved}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Sold (page)</div>
                <div className="kpi-value">{totalSold}</div>
              </div>
            </div>
          )}
          <form className="card card-elevated" onSubmit={handleCreateProduct}>
            <h2 className="section-heading">Add Product</h2>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="new-sku">SKU</label>
                <input
                  id="new-sku"
                  aria-label="SKU"
                  placeholder="DROP-04"
                  required
                  value={newSku}
                  onChange={(e) => setNewSku(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="new-name">Product name</label>
                <input
                  id="new-name"
                  aria-label="Product name"
                  placeholder="Collector Tee"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="new-price">Price (minor)</label>
                <input
                  id="new-price"
                  aria-label="Price minor units"
                  type="number"
                  min={0}
                  required
                  value={newPriceMinor}
                  onChange={(e) => setNewPriceMinor(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="new-currency">Currency</label>
                <input
                  id="new-currency"
                  aria-label="Currency"
                  maxLength={3}
                  required
                  value={newCurrency}
                  onChange={(e) => setNewCurrency(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="new-stock">Initial stock</label>
                <input
                  id="new-stock"
                  aria-label="Initial stock"
                  type="number"
                  min={0}
                  required
                  value={newStock}
                  onChange={(e) => setNewStock(e.target.value)}
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                style={{ height: '42px' }}
                disabled={createProductMutation.isPending}
              >
                Create
              </button>
            </div>
          </form>

          <div className="row">
            <label htmlFor="admin-product-search" style={{ fontWeight: 600 }}>
              Search products
            </label>
            <input
              id="admin-product-search"
              type="search"
              placeholder="Name or SKU"
              value={productSearch}
              onChange={(e) => {
                setProductSearch(e.target.value);
                setProductPage(1);
              }}
              className="qty-input"
              style={{ width: '16rem' }}
            />
          </div>

          {productsQuery.isLoading && <div className="empty-state">Loading products…</div>}
          {productsQuery.isError && (
            <div className="alert alert-error" role="alert">
              {productsQuery.error instanceof ApiError
                ? `${productsQuery.error.message} (status ${productsQuery.error.status})`
                : 'Failed to load products.'}
            </div>
          )}
          {productsQuery.data && productsQuery.data.items.length === 0 && (
            <div className="empty-state">No matching products found.</div>
          )}
          {productsQuery.data && productsQuery.data.items.length > 0 && (
            <>
              <div className="stack">
                {productsQuery.data.items.map((p) => (
                  <article key={p.id} className="card">
                    <div className="row space-between">
                      <div>
                        <strong>
                          {p.name} ({p.sku})
                        </strong>
                        <div className="muted mono" style={{ fontSize: '0.82rem' }}>
                          {formatMoney(p.priceMinor, p.currency)} · Available: {p.availableQty} ·
                          Reserved: {p.reservedQty} · Sold: {p.soldQty} · Total: {p.totalQty}
                        </div>
                      </div>
                      <div className="row">
                        <span className={`badge ${p.active ? 'badge-ok' : 'badge-danger'}`}>
                          {p.active ? 'Active' : 'Inactive'}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={stockAdjustMutation.isPending}
                          onClick={() => stockAdjustMutation.mutate({ id: p.id, stockDelta: 5 })}
                        >
                          +5 stock
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
              {productsQuery.data.totalPages > 1 && (
                <nav className="pagination" aria-label="Admin products pagination">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={productPage <= 1}
                    onClick={() => setProductPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </button>
                  <span className="muted">
                    Page {productsQuery.data.page} of {productsQuery.data.totalPages}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={productPage >= productsQuery.data.totalPages}
                    onClick={() => setProductPage((p) => p + 1)}
                  >
                    Next
                  </button>
                </nav>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'orders' && (
        <div className="stack">
          <div className="row">
            <label htmlFor="admin-order-search" style={{ fontWeight: 600 }}>
              Search orders
            </label>
            <input
              id="admin-order-search"
              type="search"
              placeholder="Order or user ID"
              value={orderSearch}
              onChange={(e) => {
                setOrderSearch(e.target.value);
                setOrderPage(1);
              }}
              className="qty-input"
              style={{ width: '16rem' }}
            />
            <label htmlFor="admin-order-status" style={{ fontWeight: 600 }}>
              Status
            </label>
            <select
              id="admin-order-status"
              value={orderStatus}
              onChange={(e) => {
                setOrderStatus(e.target.value);
                setOrderPage(1);
              }}
              className="qty-input"
              style={{ width: '10rem' }}
            >
              <option value="">All</option>
              <option value="PENDING">PENDING</option>
              <option value="RESERVED">RESERVED</option>
              <option value="PAID">PAID</option>
              <option value="CONFIRMED">CONFIRMED</option>
              <option value="CANCELLED">CANCELLED</option>
            </select>
          </div>

          {ordersQuery.isLoading && <div className="empty-state">Loading orders…</div>}
          {ordersQuery.isError && (
            <div className="alert alert-error" role="alert">
              {ordersQuery.error instanceof ApiError
                ? `${ordersQuery.error.message} (status ${ordersQuery.error.status})`
                : 'Failed to load orders.'}
            </div>
          )}
          {ordersQuery.data && ordersQuery.data.items.length === 0 && (
            <div className="empty-state">No matching orders found.</div>
          )}
          {ordersQuery.data && ordersQuery.data.items.length > 0 && (
            <>
              <div className="stack">
                {ordersQuery.data.items.map((o) => (
                  <article key={o.id} className="card">
                    <div className="row space-between">
                      <div>
                        <strong className="mono" style={{ fontSize: '0.9rem' }}>
                          Order {o.id}
                        </strong>
                        <div className="muted">
                          User: <code>{o.userId}</code> · Placed: {formatTimestamp(o.createdAt)}
                        </div>
                      </div>
                      <span
                        className={`badge ${o.status === 'CONFIRMED' || o.status === 'PAID' ? 'badge-ok' : o.status === 'CANCELLED' ? 'badge-danger' : 'badge-warn'}`}
                      >
                        {o.status}
                      </span>
                    </div>
                    <div className="price">{formatMoney(o.totalAmountMinor, o.currency)}</div>
                  </article>
                ))}
              </div>
              {ordersQuery.data.totalPages > 1 && (
                <nav className="pagination" aria-label="Admin orders pagination">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={orderPage <= 1}
                    onClick={() => setOrderPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </button>
                  <span className="muted">
                    Page {ordersQuery.data.page} of {ordersQuery.data.totalPages}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={orderPage >= ordersQuery.data.totalPages}
                    onClick={() => setOrderPage((p) => p + 1)}
                  >
                    Next
                  </button>
                </nav>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'notifications' && (
        <div className="stack">
          <div className="row">
            <label htmlFor="admin-notif-search" style={{ fontWeight: 600 }}>
              Search failed notifications
            </label>
            <input
              id="admin-notif-search"
              type="search"
              placeholder="Delivery ID, event, URL"
              value={notifSearch}
              onChange={(e) => {
                setNotifSearch(e.target.value);
                setNotifPage(1);
              }}
              className="qty-input"
              style={{ width: '18rem' }}
            />
          </div>

          {pendingReplay && (
            <div
              className="alert alert-warn"
              role="alertdialog"
              aria-label="Confirm notification replay"
              style={{ boxShadow: 'var(--shadow-md)' }}
            >
              <p style={{ margin: '0 0 0.7rem' }}>
                Confirm replaying delivery <strong>{pendingReplay.id}</strong> (
                {pendingReplay.eventType}) to <code>{pendingReplay.endpointUrl}</code>?
              </p>
              <div className="row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={replayMutation.isPending}
                  onClick={() => replayMutation.mutate(pendingReplay.id)}
                >
                  Confirm replay
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={replayMutation.isPending}
                  onClick={() => setPendingReplay(null)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {notificationsQuery.isLoading && (
            <div className="empty-state">Loading failed notifications…</div>
          )}
          {notificationsQuery.isError && (
            <div className="alert alert-error" role="alert">
              {notificationsQuery.error instanceof ApiError
                ? `${notificationsQuery.error.message} (status ${notificationsQuery.error.status})`
                : 'Failed to load failed notifications.'}
            </div>
          )}
          {notificationsQuery.data && notificationsQuery.data.items.length === 0 && (
            <div className="empty-state">No dead-letter notifications found.</div>
          )}
          {notificationsQuery.data && notificationsQuery.data.items.length > 0 && (
            <>
              <div className="stack">
                {notificationsQuery.data.items.map((item) => (
                  <article key={item.id} className="card">
                    <div className="row space-between">
                      <div>
                        <strong>
                          {item.eventType} — {item.id}
                        </strong>
                        <div className="muted">
                          Target: <code>{item.endpointUrl}</code> · Attempts: {item.attemptCount}/
                          {item.maxAttempts} · Error: {item.lastError ?? item.lastHttpStatus ?? '—'}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => setPendingReplay(item)}
                      >
                        Replay
                      </button>
                    </div>
                  </article>
                ))}
              </div>
              <nav className="pagination" aria-label="Failed notifications pagination">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={notifPage <= 1}
                  onClick={() => setNotifPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <span className="muted">Page {notificationsQuery.data.page}</span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={!notificationsQuery.data.hasMore}
                  onClick={() => setNotifPage((p) => p + 1)}
                >
                  Next
                </button>
              </nav>
            </>
          )}
        </div>
      )}
    </section>
  );
}
