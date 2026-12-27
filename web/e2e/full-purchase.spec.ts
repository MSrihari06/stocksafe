import { expect, test } from '@playwright/test';

/**
 * Full-purchase browser E2E test (F2).
 * API routes are mocked via `page.route` so the entire UI purchase flow runs deterministically
 * without requiring live PostgreSQL or Razorpay credentials.
 */
test('completes full purchase flow with countdown, refresh recovery, and server polling', async ({
  page,
}) => {
  const orderId = '33333333-3333-4333-8333-333333333333';
  const productId = '11111111-1111-4111-8111-111111111111';
  const userId = '44444444-4444-4444-8444-444444444444';
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  let orderStatus: 'RESERVED' | 'PAID' | 'CONFIRMED' = 'RESERVED';
  let paymentStatus: 'CREATED' | 'CAPTURED' | null = null;
  let capturedIdempotencyKey: string | null = null;
  let orderPollsAfterPay = 0;

  await page.route('**/api/auth/login', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        user: { id: userId, email: 'buyer@example.com', role: 'customer', createdAt: expiresAt },
        accessToken: 'e2e-jwt-token',
        expiresIn: '15m',
      }),
    });
  });

  await page.route('**/api/auth/me', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        user: { id: userId, email: 'buyer@example.com', role: 'customer', createdAt: expiresAt },
      }),
    });
  });

  await page.route('**/api/inventory/products**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items: [
          {
            id: productId,
            sku: 'DROP-E2E',
            name: 'Limited Canvas Sneaker',
            description: 'E2E release',
            priceMinor: 499900,
            currency: 'INR',
            active: true,
            totalQty: 10,
            availableQty: 5,
            reservedQty: 5,
            soldQty: 0,
            inStock: true,
            createdAt: expiresAt,
            updatedAt: expiresAt,
          },
        ],
        page: 1,
        limit: 12,
        total: 1,
        totalPages: 1,
      }),
    });
  });

  await page.route('**/api/order/orders', async (route) => {
    if (route.request().method() === 'POST') {
      capturedIdempotencyKey = route.request().headers()['idempotency-key'] ?? null;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          order: {
            id: orderId,
            userId,
            status: 'RESERVED',
            totalAmountMinor: 499900,
            currency: 'INR',
            reservationExpiresAt: expiresAt,
            createdAt: expiresAt,
            updatedAt: expiresAt,
          },
          items: [
            {
              id: '55555555-5555-4555-8555-555555555555',
              productId,
              productName: 'Limited Canvas Sneaker',
              unitPriceMinor: 499900,
              quantity: 1,
              lineTotalMinor: 499900,
            },
          ],
        }),
      });
      return;
    }
    await route.continue();
  });

  await page.route(`**/api/order/orders/${orderId}`, async (route) => {
    if (paymentStatus !== null) {
      orderPollsAfterPay += 1;
      if (orderPollsAfterPay === 1) {
        orderStatus = 'PAID';
        paymentStatus = 'CAPTURED';
      } else if (orderPollsAfterPay >= 2) {
        orderStatus = 'CONFIRMED';
      }
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        order: {
          id: orderId,
          userId,
          status: orderStatus,
          totalAmountMinor: 499900,
          currency: 'INR',
          reservationExpiresAt: expiresAt,
          createdAt: expiresAt,
          updatedAt: expiresAt,
        },
        items: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            productId,
            productName: 'Limited Canvas Sneaker',
            unitPriceMinor: 499900,
            quantity: 1,
            lineTotalMinor: 499900,
          },
        ],
      }),
    });
  });

  await page.route(`**/api/payment/payments/orders/${orderId}`, async (route) => {
    if (!paymentStatus) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'NOT_FOUND', message: 'Not started', requestId: 'r1' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        payment: {
          id: '66666666-6666-4666-8666-666666666666',
          orderId,
          provider: 'razorpay',
          providerOrderId: 'order_rzp_e2e',
          providerPaymentId: paymentStatus === 'CAPTURED' ? 'pay_rzp_e2e' : null,
          amountMinor: 499900,
          currency: 'INR',
          status: paymentStatus,
          createdAt: expiresAt,
          updatedAt: expiresAt,
        },
      }),
    });
  });

  await page.route('**/api/payment/payments', async (route) => {
    paymentStatus = 'CREATED';
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        payment: {
          id: '66666666-6666-4666-8666-666666666666',
          orderId,
          provider: 'razorpay',
          providerOrderId: 'order_rzp_e2e',
          providerPaymentId: null,
          amountMinor: 499900,
          currency: 'INR',
          status: 'CREATED',
          createdAt: expiresAt,
          updatedAt: expiresAt,
        },
        gateway: {
          keyId: 'rzp_test_e2e',
          orderId: 'order_rzp_e2e',
          amountMinor: 499900,
          currency: 'INR',
        },
      }),
    });
  });

  await page.goto('/login');
  await page.getByLabel('Email').fill('buyer@example.com');
  await page.getByLabel('Password').fill('Str0ng!Password');
  await page.getByRole('button', { name: 'Log in' }).click();

  await expect(page.getByRole('heading', { name: 'Limited-Stock Drops' })).toBeVisible();
  await page.getByRole('button', { name: 'Add to cart' }).click();
  await page.getByRole('link', { name: 'Cart (1)' }).click();
  await page.getByRole('button', { name: 'Place order' }).click();

  await expect(page.getByTestId('order-status-badge')).toHaveText('RESERVED');
  await expect(page.getByTestId('reservation-countdown')).toBeVisible();
  expect(capturedIdempotencyKey).toBeTruthy();

  // Refresh page -> session + server-driven countdown survive cleanly.
  await page.reload();
  await expect(page.getByTestId('order-status-badge')).toHaveText('RESERVED');
  await expect(page.getByTestId('reservation-countdown')).toBeVisible();

  // Trigger payment -> test window opens; status stays RESERVED until server webhook polls update.
  await page.getByRole('button', { name: 'Pay with Razorpay (Test Mode)' }).click();
  await expect(page.getByTestId('razorpay-test-window')).toBeVisible();

  // Polling progresses RESERVED -> PAID -> CONFIRMED strictly from server responses.
  await expect(page.getByTestId('order-status-badge')).toHaveText('CONFIRMED', {
    timeout: 12_000,
  });
});
