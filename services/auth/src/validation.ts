import { z } from 'zod';

const MAX_BCRYPT_BYTES = 72;

export const strongPasswordSchema = z
  .string()
  .min(10, 'Password must be at least 10 characters long')
  .refine((value) => Buffer.byteLength(value, 'utf8') <= MAX_BCRYPT_BYTES, {
    message: `Password must be at most ${MAX_BCRYPT_BYTES} UTF-8 bytes`,
  })
  .refine((value) => /[a-z]/.test(value), {
    message: 'Password must include a lowercase letter',
  })
  .refine((value) => /[A-Z]/.test(value), {
    message: 'Password must include an uppercase letter',
  })
  .refine((value) => /\d/.test(value), {
    message: 'Password must include a digit',
  })
  .refine((value) => /[^A-Za-z0-9\s]/.test(value), {
    message: 'Password must include a special character',
  })
  .refine((value) => value.trim().length === value.length, {
    message: 'Password must not start or end with whitespace',
  });

export const emailSchema = z.string().trim().toLowerCase().email().max(254);

// `.strict()` rejects unexpected fields (for example `role: "admin"` on public signup).
export const registerSchema = z
  .object({
    email: emailSchema,
    password: strongPasswordSchema,
  })
  .strict();

export const loginSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(1, 'Password is required').max(128),
  })
  .strict();

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
