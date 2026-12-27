import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/i;

export function computePayloadHash(rawBody: Buffer): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

export function computeRazorpaySignature(rawBody: Buffer, webhookSecret: string): string {
  return createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
}

export function verifyRazorpaySignature(
  rawBody: Buffer,
  providedSignature: string | undefined,
  webhookSecret: string,
): boolean {
  if (!providedSignature || !HEX_SHA256_PATTERN.test(providedSignature)) {
    return false;
  }
  const expected = computeRazorpaySignature(rawBody, webhookSecret);
  const expectedBuf = Buffer.from(expected, 'hex');
  const providedBuf = Buffer.from(providedSignature, 'hex');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}
