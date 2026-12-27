import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Product } from '../api.js';

export interface CartItem {
  readonly productId: string;
  readonly name: string;
  readonly previewUnitPriceMinor: number;
  readonly currency: string;
  readonly quantity: number;
  readonly maxAvailable: number;
}

export interface AddToCartResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface CartContextValue {
  readonly items: readonly CartItem[];
  readonly totalUnits: number;
  readonly previewTotalMinor: number;
  readonly currency: string | null;
  readonly addItem: (product: Product, quantity: number) => AddToCartResult;
  readonly updateQuantity: (productId: string, quantity: number) => void;
  readonly removeItem: (productId: string) => void;
  readonly clearCart: () => void;
}

const CART_STORAGE_KEY = 'stocksafe.cart.v1';
const CartContext = createContext<CartContextValue | null>(null);

function loadCart(): CartItem[] {
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as CartItem[]) : [];
  } catch {
    return [];
  }
}

export function CartProvider({ children }: { readonly children: ReactNode }) {
  const [items, setItems] = useState<CartItem[]>(() => loadCart());

  useEffect(() => {
    try {
      window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(items));
    } catch {
      // Ignore storage errors.
    }
  }, [items]);

  const addItem = useCallback(
    (product: Product, quantity: number): AddToCartResult => {
      if (!product.inStock || product.availableQty <= 0) {
        return { ok: false, error: 'This product is currently sold out.' };
      }
      if (quantity < 1) {
        return { ok: false, error: 'Quantity must be at least 1.' };
      }
      const existingCurrency = items[0]?.currency;
      if (existingCurrency && existingCurrency !== product.currency) {
        return {
          ok: false,
          error: `All items in one order must use ${existingCurrency}. Clear your cart to switch to ${product.currency}.`,
        };
      }

      setItems((prev) => {
        const idx = prev.findIndex((item) => item.productId === product.id);
        if (idx === -1) {
          return [
            ...prev,
            {
              productId: product.id,
              name: product.name,
              previewUnitPriceMinor: product.priceMinor,
              currency: product.currency,
              quantity: Math.min(quantity, product.availableQty),
              maxAvailable: product.availableQty,
            },
          ];
        }
        return prev.map((item, i) =>
          i === idx
            ? {
                ...item,
                name: product.name,
                previewUnitPriceMinor: product.priceMinor,
                maxAvailable: product.availableQty,
                quantity: Math.min(item.quantity + quantity, product.availableQty),
              }
            : item,
        );
      });

      return { ok: true };
    },
    [items],
  );

  const updateQuantity = useCallback((productId: string, quantity: number) => {
    if (quantity <= 0) {
      setItems((prev) => prev.filter((item) => item.productId !== productId));
      return;
    }
    setItems((prev) =>
      prev.map((item) =>
        item.productId === productId
          ? { ...item, quantity: Math.min(quantity, Math.max(1, item.maxAvailable)) }
          : item,
      ),
    );
  }, []);

  const removeItem = useCallback((productId: string) => {
    setItems((prev) => prev.filter((item) => item.productId !== productId));
  }, []);

  const clearCart = useCallback(() => {
    setItems([]);
  }, []);

  const totalUnits = items.reduce((sum, item) => sum + item.quantity, 0);
  const previewTotalMinor = items.reduce(
    (sum, item) => sum + item.previewUnitPriceMinor * item.quantity,
    0,
  );
  const currency = items[0]?.currency ?? null;

  return (
    <CartContext.Provider
      value={{
        items,
        totalUnits,
        previewTotalMinor,
        currency,
        addItem,
        updateQuantity,
        removeItem,
        clearCart,
      }}
    >
      {children}
    </CartContext.Provider>
  );
}

export function useCart(): CartContextValue {
  const ctx = useContext(CartContext);
  if (!ctx) {
    throw new Error('useCart must be used inside CartProvider');
  }
  return ctx;
}
