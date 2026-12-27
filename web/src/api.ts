export interface ApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly requestId: string;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly requestId: string;

  public constructor(status: number, body: ApiErrorBody) {
    super(body.message);
    this.name = 'ApiError';
    this.status = status;
    this.code = body.code;
    this.requestId = body.requestId;
  }
}

export interface User {
  readonly id: string;
  readonly email: string;
  readonly role: 'customer' | 'admin';
  readonly createdAt: string;
}

export interface AuthResponse {
  readonly user: User;
  readonly accessToken: string;
  readonly expiresIn: string;
}

export interface Product {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly description: string;
  readonly priceMinor: number;
  readonly currency: string;
  readonly active: boolean;
  readonly totalQty: number;
  readonly availableQty: number;
  readonly reservedQty: number;
  readonly soldQty: number;
  readonly inStock: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Paginated<T> {
  readonly items: T[];
  readonly page: number;
  readonly limit: number;
  readonly total: number;
  readonly totalPages: number;
}

export type OrderStatus = 'PENDING' | 'RESERVED' | 'PAID' | 'CONFIRMED' | 'CANCELLED';

export interface Order {
  readonly id: string;
  readonly userId: string;
  readonly status: OrderStatus;
  readonly totalAmountMinor: number;
  readonly currency: string | null;
  readonly reservationExpiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OrderItem {
  readonly id: string;
  readonly productId: string;
  readonly productName: string;
  readonly unitPriceMinor: number;
  readonly quantity: number;
  readonly lineTotalMinor: number;
}

export interface OrderDetailResponse {
  readonly order: Order;
  readonly items: OrderItem[];
}

export type PaymentStatus =
  'INITIATING' | 'CREATED' | 'AUTHORIZED' | 'CAPTURED' | 'FAILED' | 'REFUND_REQUIRED' | 'REFUNDED';

export interface Payment {
  readonly id: string;
  readonly orderId: string;
  readonly provider: 'razorpay';
  readonly providerOrderId: string | null;
  readonly providerPaymentId: string | null;
  readonly amountMinor: number;
  readonly currency: string;
  readonly status: PaymentStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FailedNotification {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly endpointUrl: string;
  readonly status: string;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly lastHttpStatus: number | null;
  readonly lastError: string | null;
  readonly updatedAt: number;
}

export interface FailedNotificationsPage {
  readonly items: FailedNotification[];
  readonly page: number;
  readonly limit: number;
  readonly hasMore: boolean;
}

export interface CreateProductPayload {
  readonly sku: string;
  readonly name: string;
  readonly description: string;
  readonly priceMinor: number;
  readonly currency: string;
  readonly initialStock: number;
}

export interface UpdateProductPayload {
  readonly name?: string;
  readonly priceMinor?: number;
  readonly active?: boolean;
  readonly stockDelta?: number;
}

export interface InitiatePaymentResponse {
  readonly payment: Payment;
  readonly gateway: {
    readonly keyId: string;
    readonly orderId: string;
    readonly amountMinor: number;
    readonly currency: string;
  };
}

async function request<T>(
  url: string,
  options?: {
    method?: string;
    token?: string | null;
    body?: unknown;
    headers?: Record<string, string>;
  },
): Promise<T> {
  const headers: Record<string, string> = {
    ...(options?.headers ?? {}),
  };
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options?.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: options?.method ?? 'GET',
      headers,
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch {
    throw new ApiError(0, {
      code: 'NETWORK_ERROR',
      message: 'Unable to reach the server. Check your connection and try again.',
      requestId: 'client-network-error',
    });
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const errorRecord =
      typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
    throw new ApiError(response.status, {
      code: typeof errorRecord.code === 'string' ? errorRecord.code : 'REQUEST_FAILED',
      message:
        typeof errorRecord.message === 'string'
          ? errorRecord.message
          : `Request failed with status ${response.status}`,
      requestId: typeof errorRecord.requestId === 'string' ? errorRecord.requestId : 'unknown',
    });
  }

  return payload as T;
}

export const api = {
  register(input: { email: string; password: string }): Promise<AuthResponse> {
    return request<AuthResponse>('/api/auth/register', { method: 'POST', body: input });
  },
  login(input: { email: string; password: string }): Promise<AuthResponse> {
    return request<AuthResponse>('/api/auth/login', { method: 'POST', body: input });
  },
  me(token: string): Promise<{ user: User }> {
    return request<{ user: User }>('/api/auth/me', { token });
  },
  listProducts(page: number, limit = 12): Promise<Paginated<Product>> {
    return request<Paginated<Product>>(`/api/inventory/products?page=${page}&limit=${limit}`);
  },
  getProduct(id: string): Promise<{ product: Product }> {
    return request<{ product: Product }>(`/api/inventory/products/${encodeURIComponent(id)}`);
  },
  createOrder(
    token: string,
    idempotencyKey: string,
    items: readonly { productId: string; quantity: number }[],
  ): Promise<OrderDetailResponse> {
    // Only send productId + quantity; server computes authoritative prices and total.
    return request<OrderDetailResponse>('/api/order/orders', {
      method: 'POST',
      token,
      headers: { 'Idempotency-Key': idempotencyKey },
      body: { items },
    });
  },
  listOrders(token: string, page: number, limit = 10): Promise<Paginated<Order>> {
    return request<Paginated<Order>>(`/api/order/orders?page=${page}&limit=${limit}`, { token });
  },
  getOrder(token: string, id: string): Promise<OrderDetailResponse> {
    return request<OrderDetailResponse>(`/api/order/orders/${encodeURIComponent(id)}`, { token });
  },
  initiatePayment(token: string, orderId: string): Promise<InitiatePaymentResponse> {
    // Only send orderId; server reads authoritative amount & currency from the stored order.
    return request<InitiatePaymentResponse>('/api/payment/payments', {
      method: 'POST',
      token,
      body: { orderId },
    });
  },
  getPaymentForOrder(token: string, orderId: string): Promise<{ payment: Payment }> {
    return request<{ payment: Payment }>(
      `/api/payment/payments/orders/${encodeURIComponent(orderId)}`,
      { token },
    );
  },
  adminListProducts(
    token: string,
    params: { page: number; limit?: number; search?: string },
  ): Promise<Paginated<Product>> {
    const qs = new URLSearchParams({
      page: String(params.page),
      limit: String(params.limit ?? 10),
    });
    if (params.search?.trim()) qs.set('search', params.search.trim());
    return request<Paginated<Product>>(`/api/inventory/admin/products?${qs.toString()}`, { token });
  },
  adminCreateProduct(token: string, input: CreateProductPayload): Promise<{ product: Product }> {
    return request<{ product: Product }>('/api/inventory/products', {
      method: 'POST',
      token,
      body: input,
    });
  },
  adminUpdateProduct(
    token: string,
    id: string,
    patch: UpdateProductPayload,
  ): Promise<{ product: Product }> {
    return request<{ product: Product }>(`/api/inventory/products/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      token,
      body: patch,
    });
  },
  adminListOrders(
    token: string,
    params: { page: number; limit?: number; search?: string; status?: string },
  ): Promise<Paginated<Order>> {
    const qs = new URLSearchParams({
      page: String(params.page),
      limit: String(params.limit ?? 10),
    });
    if (params.search?.trim()) qs.set('search', params.search.trim());
    if (params.status) qs.set('status', params.status);
    return request<Paginated<Order>>(`/api/order/admin/orders?${qs.toString()}`, { token });
  },
  adminListFailedNotifications(
    token: string,
    params: { page: number; limit?: number; search?: string },
  ): Promise<FailedNotificationsPage> {
    const qs = new URLSearchParams({
      page: String(params.page),
      limit: String(params.limit ?? 10),
    });
    if (params.search?.trim()) qs.set('search', params.search.trim());
    return request<FailedNotificationsPage>(
      `/api/order/admin/notifications/failed?${qs.toString()}`,
      { token },
    );
  },
  adminReplayNotification(
    token: string,
    deliveryId: string,
  ): Promise<{ delivery: FailedNotification }> {
    return request<{ delivery: FailedNotification }>(
      `/api/order/admin/notifications/${encodeURIComponent(deliveryId)}/replay`,
      { method: 'POST', token },
    );
  },
};
