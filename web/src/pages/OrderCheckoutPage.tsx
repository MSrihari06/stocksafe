import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  api,
  ApiError,
  type InitiatePaymentResponse,
  type OrderStatus,
  type PaymentStatus,
} from '../api.js';
import { useAuth } from '../auth/AuthContext.js';
import { formatMoney, formatTimestamp } from '../format.js';

function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function getDisplayStatus(
  orderStatus: OrderStatus,
  paymentStatus: PaymentStatus | undefined,
): { label: string; badgeClass: string; summary: string } {
  if (paymentStatus === 'REFUNDED') {
    return {
      label: 'REFUNDED',
      badgeClass: 'badge badge-warn',
      summary: 'Your payment arrived after expiry and has been refunded by the server.',
    };
  }
  if (paymentStatus === 'REFUND_REQUIRED') {
    return {
      label: 'CANCELLED (REFUND PENDING)',
      badgeClass: 'badge badge-warn',
      summary: 'Your payment arrived after the hold expired. An automatic refund is queued.',
    };
  }
  switch (orderStatus) {
    case 'CONFIRMED':
      return {
        label: 'CONFIRMED',
        badgeClass: 'badge badge-ok',
        summary: 'Payment verified and stock confirmed. Your order is complete.',
      };
    case 'PAID':
      return {
        label: 'PAID',
        badgeClass: 'badge badge-ok',
        summary: 'Payment verified by server webhook. Confirming inventory allocation…',
      };
    case 'RESERVED':
      return {
        label: 'RESERVED',
        badgeClass: 'badge badge-warn',
        summary: 'Stock is held for you. Complete payment before the timer reaches 00:00.',
      };
    case 'PENDING':
      return {
        label: 'PENDING',
        badgeClass: 'badge badge-warn',
        summary: 'Waiting for inventory reservation confirmation…',
      };
    case 'CANCELLED':
      return {
        label: 'CANCELLED',
        badgeClass: 'badge badge-danger',
        summary: 'This order was cancelled and any reserved stock has been released.',
      };
  }
}

const PROGRESS_STEPS: readonly { key: OrderStatus; label: string }[] = [
  { key: 'PENDING', label: 'Pending' },
  { key: 'RESERVED', label: 'Reserved' },
  { key: 'PAID', label: 'Paid' },
  { key: 'CONFIRMED', label: 'Confirmed' },
];

export function OrderCheckoutPage() {
  const { id } = useParams<{ id: string }>();
  const { token, isLoading: authLoading } = useAuth();
  const queryClient = useQueryClient();

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );
  const [payError, setPayError] = useState<string | null>(null);
  const [gatewaySession, setGatewaySession] = useState<InitiatePaymentResponse | null>(null);

  useEffect(() => {
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, []);

  useEffect(() => {
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const orderQuery = useQuery({
    queryKey: ['order', id, token],
    queryFn: () => api.getOrder(token ?? '', id ?? ''),
    enabled: Boolean(token && id),
    refetchInterval: (query) => {
      const status = query.state.data?.order.status;
      if (!status) return false;
      if (status === 'PENDING' || status === 'RESERVED' || status === 'PAID') {
        return 2500;
      }
      return false;
    },
  });

  const paymentQuery = useQuery({
    queryKey: ['payment', id, token],
    queryFn: async () => {
      try {
        const res = await api.getPaymentForOrder(token ?? '', id ?? '');
        return res.payment;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          return null;
        }
        throw err;
      }
    },
    enabled: Boolean(token && id),
    refetchInterval: (query) => {
      const orderStatus = orderQuery.data?.order.status;
      const payStatus = query.state.data?.status;
      if (
        orderStatus === 'PENDING' ||
        orderStatus === 'RESERVED' ||
        orderStatus === 'PAID' ||
        payStatus === 'REFUND_REQUIRED' ||
        payStatus === 'INITIATING'
      ) {
        return 2500;
      }
      return false;
    },
  });

  const payMutation = useMutation({
    mutationFn: () => api.initiatePayment(token ?? '', id ?? ''),
    onSuccess: (data) => {
      setPayError(null);
      setGatewaySession(data);
      void queryClient.invalidateQueries({ queryKey: ['payment', id, token] });
    },
    onError: (err: unknown) => {
      if (err instanceof ApiError) {
        setPayError(`${err.message} (ref: ${err.requestId})`);
      } else {
        setPayError('Could not start payment. Please retry.');
      }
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
      <section className="empty-state">
        <h1 className="page-title">Order Tracking</h1>
        <p style={{ margin: '0 0 0.75rem' }}>Log in to view this order and complete checkout.</p>
        <Link className="btn btn-primary" to="/login" state={{ from: `/orders/${id ?? ''}` }}>
          Log in
        </Link>
      </section>
    );
  }

  if (orderQuery.isLoading) {
    return (
      <div className="empty-state" role="status" aria-live="polite">
        Loading order status…
      </div>
    );
  }

  if (orderQuery.isError || !orderQuery.data) {
    return (
      <section className="alert alert-error" role="alert">
        <p style={{ margin: '0 0 0.5rem' }}>
          {orderQuery.error instanceof Error ? orderQuery.error.message : 'Order not found.'}
        </p>
        <div className="row">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void orderQuery.refetch()}
          >
            Retry
          </button>
          <Link className="btn btn-secondary" to="/orders">
            Back to My Orders
          </Link>
        </div>
      </section>
    );
  }

  const { order, items } = orderQuery.data;
  const payment = paymentQuery.data ?? undefined;
  const expiryMs = order.reservationExpiresAt ? new Date(order.reservationExpiresAt).getTime() : 0;
  const remainingMs = expiryMs > 0 ? Math.max(0, expiryMs - nowMs) : 0;
  const isExpired = order.status === 'RESERVED' && expiryMs > 0 && remainingMs <= 0;
  const canPay =
    order.status === 'RESERVED' &&
    !isExpired &&
    payment?.status !== 'CAPTURED' &&
    payment?.status !== 'REFUND_REQUIRED' &&
    payment?.status !== 'REFUNDED';
  const display = getDisplayStatus(order.status, payment?.status);
  const currentStepIdx = PROGRESS_STEPS.findIndex((s) => s.key === order.status);

  return (
    <section aria-labelledby="checkout-heading" className="stack">
      <Link to="/orders" className="muted" style={{ width: 'fit-content' }}>
        ← Back to My Orders
      </Link>

      {isOffline && (
        <div className="alert alert-warn" role="alert">
          You appear to be offline. Payment is paused until your connection returns.
        </div>
      )}

      <article className="card card-elevated" style={{ padding: '1.6rem' }}>
        <div className="row space-between" style={{ alignItems: 'flex-start' }}>
          <div>
            <span className="muted" style={{ fontSize: '0.8rem', fontWeight: 600 }}>
              ORDER TRACKING &amp; CHECKOUT
            </span>
            <h1
              id="checkout-heading"
              className="page-title mono"
              style={{ margin: '0.15rem 0 0', fontSize: 'clamp(1.05rem, 2vw, 1.35rem)' }}
            >
              Order {order.id}
            </h1>
          </div>
          <span className={display.badgeClass} data-testid="order-status-badge">
            {display.label}
          </span>
        </div>

        <p style={{ margin: 0, color: 'var(--ink-secondary)' }} aria-live="polite">
          {display.summary}
        </p>

        {order.status !== 'CANCELLED' && (
          <div className="stepper" aria-label="Order progress">
            {PROGRESS_STEPS.map((step, idx) => {
              const cls =
                idx < currentStepIdx
                  ? 'step-item step-done'
                  : idx === currentStepIdx
                    ? 'step-item step-active'
                    : 'step-item';
              return (
                <div key={step.key} className={cls}>
                  <span className="step-dot">{idx < currentStepIdx ? '✓' : idx + 1}</span>
                  <span>{step.label}</span>
                </div>
              );
            })}
          </div>
        )}

        {order.status === 'RESERVED' && order.reservationExpiresAt && (
          <div className={`countdown-panel${isExpired ? ' expired' : ''}`} role="status">
            {isExpired ? (
              <strong>Reservation expired — awaiting server cancellation.</strong>
            ) : (
              <>
                <div>
                  <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>
                    Reservation hold expires in:
                  </div>
                  <div style={{ fontSize: '0.82rem', opacity: 0.85 }}>
                    Server deadline: {formatTimestamp(order.reservationExpiresAt)}
                  </div>
                </div>
                <span className="countdown-digits" data-testid="reservation-countdown">
                  {formatCountdown(remainingMs)}
                </span>
              </>
            )}
          </div>
        )}

        <div
          style={{
            background: 'var(--surface-muted)',
            border: '1px solid var(--border)',
            borderRadius: '12px',
            padding: '1rem 1.15rem',
          }}
        >
          <h2 className="section-heading" style={{ marginBottom: '0.35rem' }}>
            Items
          </h2>
          <ul className="order-items-list">
            {items.map((item) => (
              <li key={item.id} className="order-line-item">
                <span>
                  {item.quantity} × <strong>{item.productName}</strong>
                </span>
                <span className="mono" style={{ fontWeight: 600 }}>
                  {formatMoney(item.lineTotalMinor, order.currency)}
                </span>
              </li>
            ))}
          </ul>
          <div
            className="row space-between"
            style={{
              borderTop: '1px solid var(--border)',
              marginTop: '0.75rem',
              paddingTop: '0.75rem',
            }}
          >
            <span style={{ fontWeight: 600, color: 'var(--ink-secondary)' }}>Order total</span>
            <span className="price-lg">
              Total: {formatMoney(order.totalAmountMinor, order.currency)}
            </span>
          </div>
        </div>

        {payError && (
          <div className="alert alert-error" role="alert">
            {payError}
          </div>
        )}

        <div className="row">
          {canPay && (
            <button
              type="button"
              className="btn btn-primary"
              style={{ padding: '0.7rem 1.25rem' }}
              disabled={payMutation.isPending || isOffline || isExpired}
              onClick={() => {
                setPayError(null);
                payMutation.mutate();
              }}
            >
              {payMutation.isPending ? 'Preparing payment…' : 'Pay with Razorpay (Test Mode)'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              void orderQuery.refetch();
              void paymentQuery.refetch();
            }}
          >
            Refresh status
          </button>
        </div>

        {gatewaySession && order.status === 'RESERVED' && (
          <div
            className="payment-sheet"
            role="region"
            aria-label="Razorpay test payment window"
            data-testid="razorpay-test-window"
          >
            <div className="row space-between">
              <h2 className="section-heading" style={{ color: '#0f766e' }}>
                Razorpay Test Payment Window
              </h2>
              <span className="badge badge-ok">Server-verified only</span>
            </div>
            <p style={{ margin: 0, fontSize: '0.92rem' }}>
              Gateway Order: <code>{gatewaySession.gateway.orderId}</code> · Amount:{' '}
              <strong>
                {formatMoney(gatewaySession.gateway.amountMinor, gatewaySession.gateway.currency)}
              </strong>{' '}
              · Key: <code>{gatewaySession.gateway.keyId}</code>
            </p>
            <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
              No card data is collected by this app. Closing or returning from Checkout never marks
              an order paid — status updates automatically once the server verifies the Razorpay
              webhook.
            </p>
          </div>
        )}

        {payment && (
          <div className="muted" style={{ fontSize: '0.84rem' }}>
            Payment status: <strong>{payment.status}</strong>
            {payment.providerOrderId ? (
              <>
                {' '}
                · Gateway order: <code>{payment.providerOrderId}</code>
              </>
            ) : null}
          </div>
        )}
      </article>
    </section>
  );
}
