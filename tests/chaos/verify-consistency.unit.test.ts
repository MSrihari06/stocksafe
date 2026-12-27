import { describe, expect, it } from 'vitest';
import { evaluateConsistency } from './verify-consistency.js';

describe('evaluateConsistency invariant checker (Step 7)', () => {
  it('passes when orders, payments, stock, and outbox agree', () => {
    const report = evaluateConsistency({
      stockRows: [
        {
          productId: 'p1',
          totalQty: 100,
          availableQty: 40,
          reservedQty: 20,
          soldQty: 40,
          activeReservationsQty: 20,
        },
      ],
      duplicatePaymentOrders: [],
      duplicateProviderPaymentIds: [],
      capturedOnCancelledOrders: [],
      paidWithoutCapturedPayment: [],
      stuckExpiredOrders: [],
      stuckOutboxRows: 0,
    });
    expect(report).toEqual({ ok: true, violations: [] });
  });

  it('catches overselling, double charges, payment mismatches, and stuck work', () => {
    const report = evaluateConsistency({
      stockRows: [
        {
          productId: 'p-neg',
          totalQty: 10,
          availableQty: -1,
          reservedQty: 5,
          soldQty: 6,
          activeReservationsQty: 4,
        },
      ],
      duplicatePaymentOrders: ['ord-dup'],
      duplicateProviderPaymentIds: ['pay-dup'],
      capturedOnCancelledOrders: ['ord-late'],
      paidWithoutCapturedPayment: ['ord-ghost'],
      stuckExpiredOrders: ['ord-stuck'],
      stuckOutboxRows: 3,
    });
    expect(report.ok).toBe(false);
    expect(report.violations.some((v) => v.startsWith('NEGATIVE_STOCK:'))).toBe(true);
    expect(report.violations.some((v) => v.startsWith('RESERVATION_MISMATCH:'))).toBe(true);
    expect(report.violations.some((v) => v.startsWith('DOUBLE_PAYMENT_ROW:'))).toBe(true);
    expect(report.violations.some((v) => v.startsWith('DOUBLE_CHARGE_PROVIDER_ID:'))).toBe(true);
    expect(report.violations.some((v) => v.startsWith('CAPTURED_ON_CANCELLED_ORDER:'))).toBe(true);
    expect(report.violations.some((v) => v.startsWith('PAID_WITHOUT_CAPTURED_PAYMENT:'))).toBe(
      true,
    );
    expect(report.violations.some((v) => v.startsWith('STUCK_EXPIRED_ORDER:'))).toBe(true);
    expect(report.violations.some((v) => v.startsWith('STUCK_OUTBOX_ROWS:'))).toBe(true);
  });
});
