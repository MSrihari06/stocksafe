import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from './App.js';
import type { Order, Paginated, Product } from './api.js';
import { AuthProvider } from './auth/AuthContext.js';
import { CartProvider } from './cart/CartContext.js';

function renderApp(initialPath = '/') {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <CartProvider>
          <MemoryRouter initialEntries={[initialPath]}>
            <AppRoutes />
          </MemoryRouter>
        </CartProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const IN_STOCK_PRODUCT: Product = {
  id: '11111111-1111-4111-8111-111111111111',
  sku: 'DROP-01',
  name: 'Canvas Runner',
  description: 'Limited run',
  priceMinor: 499900,
  currency: 'INR',
  active: true,
  totalQty: 10,
  availableQty: 4,
  reservedQty: 6,
  soldQty: 0,
  inStock: true,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
};

const SOLD_OUT_PRODUCT: Product = {
  ...IN_STOCK_PRODUCT,
  id: '22222222-2222-4222-8222-222222222222',
  sku: 'DROP-02',
  name: 'Sold Out Jacket',
  availableQty: 0,
  reservedQty: 10,
  inStock: false,
};

const CREATED_ORDER: Order = {
  id: '33333333-3333-4333-8333-333333333333',
  userId: '44444444-4444-4444-8444-444444444444',
  status: 'RESERVED',
  totalAmountMinor: 499900,
  currency: 'INR',
  reservationExpiresAt: '2026-12-24T07:20:00.000Z',
  createdAt: '2026-12-24T07:10:00.000Z',
  updatedAt: '2026-12-24T07:10:00.000Z',
};

describe('StockSafe web storefront (F1)', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  it('handles login error and successful login redirecting to products', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/login') {
        const body = JSON.parse(String(init?.body)) as { email: string; password: string };
        if (body.password === 'wrong') {
          return jsonResponse(
            {
              code: 'INVALID_CREDENTIALS',
              message: 'Invalid email or password',
              requestId: 'req-login-fail',
            },
            401,
          );
        }
        return jsonResponse({
          user: {
            id: CREATED_ORDER.userId,
            email: 'alice@example.com',
            role: 'customer',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
          accessToken: 'jwt-test-token',
          expiresIn: '15m',
        });
      }
      if (url.startsWith('/api/inventory/products')) {
        const page: Paginated<Product> = {
          items: [IN_STOCK_PRODUCT, SOLD_OUT_PRODUCT],
          page: 1,
          limit: 12,
          total: 2,
          totalPages: 1,
        };
        return jsonResponse(page);
      }
      return jsonResponse({ code: 'NOT_FOUND', message: 'Not found', requestId: 'req-404' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/login');

    await user.type(screen.getByLabelText('Email'), 'alice@example.com');
    await user.type(screen.getByLabelText('Password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Log in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Invalid email or password (ref: req-login-fail)',
    );

    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), 'Str0ng!Password');
    await user.click(screen.getByRole('button', { name: 'Log in' }));

    expect(await screen.findByRole('heading', { name: 'Limited-Stock Drops' })).toBeVisible();
    expect(screen.getByText('alice@example.com')).toBeVisible();
    expect(window.sessionStorage.getItem('stocksafe.accessToken')).toBe('jwt-test-token');
    expect((await screen.findAllByText('Sold out')).length).toBeGreaterThanOrEqual(2);
  });

  it('places an order with Authorization and Idempotency-Key and displays it in My Orders', async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem('stocksafe.accessToken', 'jwt-buyer-token');

    const capturedOrderRequests: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse({
          user: {
            id: CREATED_ORDER.userId,
            email: 'buyer@example.com',
            role: 'customer',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
        });
      }
      if (url.startsWith('/api/inventory/products')) {
        const page: Paginated<Product> = {
          items: [IN_STOCK_PRODUCT, SOLD_OUT_PRODUCT],
          page: 1,
          limit: 12,
          total: 2,
          totalPages: 1,
        };
        return jsonResponse(page);
      }
      if (url === '/api/order/orders' && init?.method === 'POST') {
        capturedOrderRequests.push({
          headers: new Headers(init.headers),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return jsonResponse(
          {
            order: CREATED_ORDER,
            items: [
              {
                id: '55555555-5555-4555-8555-555555555555',
                productId: IN_STOCK_PRODUCT.id,
                productName: IN_STOCK_PRODUCT.name,
                unitPriceMinor: IN_STOCK_PRODUCT.priceMinor,
                quantity: 1,
                lineTotalMinor: IN_STOCK_PRODUCT.priceMinor,
              },
            ],
          },
          201,
        );
      }
      if (url.startsWith('/api/order/orders?')) {
        return jsonResponse({
          items: [CREATED_ORDER],
          page: 1,
          limit: 10,
          total: 1,
          totalPages: 1,
        });
      }
      if (url === `/api/order/orders/${CREATED_ORDER.id}`) {
        return jsonResponse({
          order: {
            ...CREATED_ORDER,
            reservationExpiresAt: new Date(Date.now() + 600_000).toISOString(),
          },
          items: [
            {
              id: '55555555-5555-4555-8555-555555555555',
              productId: IN_STOCK_PRODUCT.id,
              productName: IN_STOCK_PRODUCT.name,
              unitPriceMinor: IN_STOCK_PRODUCT.priceMinor,
              quantity: 1,
              lineTotalMinor: IN_STOCK_PRODUCT.priceMinor,
            },
          ],
        });
      }
      if (url === `/api/payment/payments/orders/${CREATED_ORDER.id}`) {
        return jsonResponse({ code: 'NOT_FOUND', message: 'No payment', requestId: 'req-p' }, 404);
      }
      if (url === '/api/payment/payments' && init?.method === 'POST') {
        return jsonResponse(
          {
            payment: {
              id: '66666666-6666-4666-8666-666666666666',
              orderId: CREATED_ORDER.id,
              provider: 'razorpay',
              providerOrderId: 'order_rzp_test_1',
              providerPaymentId: null,
              amountMinor: CREATED_ORDER.totalAmountMinor,
              currency: 'INR',
              status: 'CREATED',
              createdAt: '2026-12-24T07:10:00.000Z',
              updatedAt: '2026-12-24T07:10:00.000Z',
            },
            gateway: {
              keyId: 'rzp_test_key',
              orderId: 'order_rzp_test_1',
              amountMinor: CREATED_ORDER.totalAmountMinor,
              currency: 'INR',
            },
          },
          201,
        );
      }
      return jsonResponse({ code: 'NOT_FOUND', message: 'Not found', requestId: 'req-404' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/');

    const addButtons = await screen.findAllByRole('button', { name: 'Add to cart' });
    expect(addButtons).toHaveLength(1);
    await user.click(addButtons[0] as HTMLElement);
    expect(screen.getByRole('link', { name: 'Cart (1)' })).toBeVisible();

    await user.click(screen.getByRole('link', { name: 'Cart (1)' }));
    await user.click(await screen.findByRole('button', { name: 'Place order' }));

    await waitFor(() => {
      expect(screen.getByTestId('order-status-badge')).toHaveTextContent('RESERVED');
    });
    expect(screen.getByTestId('reservation-countdown')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Cart (0)' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Pay with Razorpay (Test Mode)' }));
    expect(await screen.findByTestId('razorpay-test-window')).toBeVisible();
    expect(screen.getByTestId('order-status-badge')).toHaveTextContent('RESERVED');

    expect(capturedOrderRequests).toHaveLength(1);
    const sent = capturedOrderRequests[0];
    expect(sent?.headers.get('authorization')).toBe('Bearer jwt-buyer-token');
    expect(sent?.headers.get('idempotency-key')).toBeTruthy();
    expect(sent?.body).toEqual({
      items: [{ productId: IN_STOCK_PRODUCT.id, quantity: 1 }],
    });
  });

  it('displays REFUNDED status when server reports refunded payment after expiry', async () => {
    window.sessionStorage.setItem('stocksafe.accessToken', 'jwt-buyer-token');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse({
          user: {
            id: CREATED_ORDER.userId,
            email: 'buyer@example.com',
            role: 'customer',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
        });
      }
      if (url === `/api/order/orders/${CREATED_ORDER.id}`) {
        return jsonResponse({
          order: { ...CREATED_ORDER, status: 'CANCELLED' },
          items: [],
        });
      }
      if (url === `/api/payment/payments/orders/${CREATED_ORDER.id}`) {
        return jsonResponse({
          payment: {
            id: '66666666-6666-4666-8666-666666666666',
            orderId: CREATED_ORDER.id,
            provider: 'razorpay',
            providerOrderId: 'order_rzp_ref',
            providerPaymentId: 'pay_rzp_ref',
            amountMinor: CREATED_ORDER.totalAmountMinor,
            currency: 'INR',
            status: 'REFUNDED',
            createdAt: '2026-12-24T07:10:00.000Z',
            updatedAt: '2026-12-24T07:25:00.000Z',
          },
        });
      }
      return jsonResponse({ code: 'NOT_FOUND', message: 'Not found', requestId: 'req-404' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp(`/orders/${CREATED_ORDER.id}`);
    expect(await screen.findByTestId('order-status-badge')).toHaveTextContent('REFUNDED');
  });

  it('disables Pay when reservation countdown reaches expiry', async () => {
    window.sessionStorage.setItem('stocksafe.accessToken', 'jwt-buyer-token');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse({
          user: {
            id: CREATED_ORDER.userId,
            email: 'buyer@example.com',
            role: 'customer',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
        });
      }
      if (url === `/api/order/orders/${CREATED_ORDER.id}`) {
        return jsonResponse({
          order: {
            ...CREATED_ORDER,
            status: 'RESERVED',
            reservationExpiresAt: new Date(Date.now() - 5_000).toISOString(),
          },
          items: [],
        });
      }
      return jsonResponse({ code: 'NOT_FOUND', message: 'Not found', requestId: 'req-404' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp(`/orders/${CREATED_ORDER.id}`);
    expect(await screen.findByText(/Reservation expired/i)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Pay with Razorpay (Test Mode)' })).toBeNull();
  });

  it('shows empty and error/retry states on product catalog', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(
          { code: 'INTERNAL_ERROR', message: 'Inventory down', requestId: 'req-err' },
          500,
        );
      }
      return jsonResponse({ items: [], page: 1, limit: 12, total: 0, totalPages: 0 });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/');
    expect(await screen.findByRole('alert')).toHaveTextContent('Inventory down');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByText('No products are available right now. Check back soon.'),
    ).toBeVisible();
  });

  it('requires confirmation before replaying a failed notification', async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem('stocksafe.accessToken', 'jwt-admin');
    const replayCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse({
          user: {
            id: CREATED_ORDER.userId,
            email: 'admin@example.com',
            role: 'admin',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
        });
      }
      if (url.startsWith('/api/inventory/admin/products')) {
        return jsonResponse({
          items: [IN_STOCK_PRODUCT],
          page: 1,
          limit: 10,
          total: 1,
          totalPages: 1,
        });
      }
      if (url.startsWith('/api/order/admin/notifications/failed')) {
        return jsonResponse({
          items: [
            {
              id: 'del_dead_1',
              eventId: 'evt_1',
              eventType: 'order.paid',
              endpointUrl: 'https://merchant.example/webhook',
              status: 'dead_letter',
              attemptCount: 5,
              maxAttempts: 5,
              lastHttpStatus: 503,
              lastError: 'HTTP 503',
              updatedAt: Date.now(),
            },
          ],
          page: 1,
          limit: 10,
          hasMore: false,
        });
      }
      if (url === '/api/order/admin/notifications/del_dead_1/replay' && init?.method === 'POST') {
        replayCalls.push(url);
        return jsonResponse(
          {
            delivery: {
              id: 'del_dead_1',
              eventId: 'evt_1',
              eventType: 'order.paid',
              endpointUrl: 'https://merchant.example/webhook',
              status: 'pending',
              attemptCount: 5,
              maxAttempts: 8,
              lastHttpStatus: 503,
              lastError: 'HTTP 503',
              updatedAt: Date.now(),
            },
          },
          202,
        );
      }
      return jsonResponse(
        { code: 'FORBIDDEN', message: 'Insufficient permissions', requestId: 'req-403' },
        403,
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/admin');
    expect(await screen.findByText(/Canvas Runner \(DROP-01\)/)).toBeVisible();

    await user.click(screen.getByRole('tab', { name: 'Failed Notifications' }));
    await user.click(await screen.findByRole('button', { name: 'Replay' }));
    expect(screen.getByRole('alertdialog', { name: 'Confirm notification replay' })).toBeVisible();
    expect(replayCalls).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(replayCalls).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Replay' }));
    await user.click(screen.getByRole('button', { name: 'Confirm replay' }));
    await waitFor(() => expect(replayCalls).toHaveLength(1));
  });

  it('surfaces server 403 error if a customer navigates directly to /admin', async () => {
    window.sessionStorage.setItem('stocksafe.accessToken', 'jwt-customer');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse({
          user: {
            id: CREATED_ORDER.userId,
            email: 'cust@example.com',
            role: 'customer',
            createdAt: '2026-12-24T00:00:00.000Z',
          },
        });
      }
      return jsonResponse(
        { code: 'FORBIDDEN', message: 'Insufficient permissions', requestId: 'req-403' },
        403,
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/admin');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Insufficient permissions (status 403)',
    );
  });
});
