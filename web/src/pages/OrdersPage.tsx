import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api, type OrderStatus } from '../api.js';
import { useAuth } from '../auth/AuthContext.js';
import { formatMoney, formatTimestamp } from '../format.js';

interface OrdersLocationState {
  readonly createdOrderId?: string;
}

function statusBadgeClass(status: OrderStatus): string {
  switch (status) {
    case 'CONFIRMED':
    case 'PAID':
      return 'badge badge-ok';
    case 'RESERVED':
    case 'PENDING':
      return 'badge badge-warn';
    case 'CANCELLED':
      return 'badge badge-danger';
  }
}

export function OrdersPage() {
  const { token, isLoading: authLoading } = useAuth();
  const location = useLocation();
  const createdOrderId = (location.state as OrdersLocationState | null)?.createdOrderId;

  const [page, setPage] = useState(1);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(createdOrderId ?? null);

  const ordersQuery = useQuery({
    queryKey: ['orders', page, token],
    queryFn: () => api.listOrders(token ?? '', page, 10),
    enabled: Boolean(token),
  });

  const detailQuery = useQuery({
    queryKey: ['order', selectedOrderId, token],
    queryFn: () => api.getOrder(token ?? '', selectedOrderId ?? ''),
    enabled: Boolean(token && selectedOrderId),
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
        <h1 className="page-title">My Orders</h1>
        <p className="muted" style={{ margin: '0 0 1rem' }}>
          Log in to view your orders and active reservations.
        </p>
        <Link className="btn btn-primary" to="/login" state={{ from: '/orders' }}>
          Log in
        </Link>
      </section>
    );
  }

  return (
    <section aria-labelledby="orders-heading" className="stack">
      <div className="row space-between">
        <h1 id="orders-heading" className="page-title" style={{ margin: 0 }}>
          My Orders
        </h1>
        <Link to="/" className="btn btn-secondary">
          Browse drops
        </Link>
      </div>

      {createdOrderId && (
        <div className="alert alert-info" role="status">
          Order <code>{createdOrderId}</code> reserved for 10 minutes.
        </div>
      )}

      {ordersQuery.isLoading && (
        <div className="empty-state" role="status">
          Loading your orders…
        </div>
      )}

      {ordersQuery.isError && (
        <div className="alert alert-error" role="alert">
          <p style={{ margin: '0 0 0.5rem' }}>
            {ordersQuery.error instanceof Error
              ? ordersQuery.error.message
              : 'Failed to load orders.'}
          </p>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void ordersQuery.refetch()}
          >
            Retry
          </button>
        </div>
      )}

      {!ordersQuery.isLoading &&
        !ordersQuery.isError &&
        ordersQuery.data &&
        ordersQuery.data.items.length === 0 && (
          <div className="empty-state" style={{ maxWidth: '520px', margin: '0.5rem auto' }}>
            <p style={{ fontWeight: 700, margin: '0 0 0.35rem', color: 'var(--ink)' }}>
              You have not placed any orders yet.
            </p>
            <p className="muted" style={{ margin: '0 0 1rem' }}>
              Reserve a limited-stock drop to track it right here.
            </p>
            <Link className="btn btn-primary" to="/">
              Shop drops
            </Link>
          </div>
        )}

      {!ordersQuery.isLoading &&
        !ordersQuery.isError &&
        ordersQuery.data &&
        ordersQuery.data.items.length > 0 && (
          <div className="stack">
            {ordersQuery.data.items.map((order) => {
              const isExpanded = selectedOrderId === order.id;
              return (
                <article key={order.id} className="card card-elevated">
                  <div className="row space-between" style={{ alignItems: 'flex-start' }}>
                    <div>
                      <strong className="mono" style={{ fontSize: '0.92rem' }}>
                        Order {order.id}
                      </strong>
                      <div className="muted">Placed: {formatTimestamp(order.createdAt)}</div>
                    </div>
                    <span className={statusBadgeClass(order.status)}>{order.status}</span>
                  </div>
                  <div className="row space-between">
                    <div>
                      <div className="price">
                        {formatMoney(order.totalAmountMinor, order.currency)}
                      </div>
                      {order.status === 'RESERVED' && order.reservationExpiresAt && (
                        <div className="muted" style={{ color: 'var(--warn)', fontWeight: 500 }}>
                          Hold expires: {formatTimestamp(order.reservationExpiresAt)}
                        </div>
                      )}
                    </div>
                    <div className="row">
                      <Link className="btn btn-primary" to={`/orders/${order.id}`}>
                        {order.status === 'RESERVED' ? 'Checkout & track' : 'Track order'}
                      </Link>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        aria-expanded={isExpanded}
                        onClick={() => setSelectedOrderId(isExpanded ? null : order.id)}
                      >
                        {isExpanded ? 'Hide items' : 'View items'}
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div
                      style={{
                        borderTop: '1px solid var(--border)',
                        paddingTop: '0.75rem',
                        color: 'var(--ink-secondary)',
                      }}
                    >
                      {detailQuery.isLoading && <p className="muted">Loading items…</p>}
                      {detailQuery.isError && (
                        <p className="muted">Could not load order item details.</p>
                      )}
                      {detailQuery.data && detailQuery.data.order.id === order.id && (
                        <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
                          {detailQuery.data.items.map((item) => (
                            <li key={item.id}>
                              {item.quantity} × <strong>{item.productName}</strong> —{' '}
                              <span className="mono">
                                {formatMoney(item.lineTotalMinor, order.currency)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </article>
              );
            })}

            {ordersQuery.data.totalPages > 1 && (
              <nav className="pagination" aria-label="Orders pagination">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <span className="muted">
                  Page {ordersQuery.data.page} of {ordersQuery.data.totalPages}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={page >= ordersQuery.data.totalPages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </button>
              </nav>
            )}
          </div>
        )}
    </section>
  );
}
