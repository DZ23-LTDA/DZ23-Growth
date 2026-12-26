import { z } from 'zod';

const slugSchema = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[a-z0-9-]+$/u);

export const registerAccountSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .transform((value) => value.toLowerCase()),
    password: z.string().min(12),
    name: z.string().trim().min(2).max(120),
    tenantSlug: slugSchema.optional(),
    companySlug: slugSchema.optional(),
  })
  .strict();

export const passwordResetRequestSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .transform((value) => value.toLowerCase()),
  })
  .strict();

export const passwordResetConfirmSchema = z
  .object({
    token: z.string().trim().min(24),
    password: z.string().min(12),
    /** Código do segundo fator (aplicativo ou reserva), quando a conta tem um. */
    code: z.string().trim().min(6).max(32).optional(),
  })
  .strict();

export const otpRequestSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .transform((value) => value.toLowerCase()),
    purpose: z.enum(['login', 'passkey', 'claim', 'password_reset']).default('login'),
  })
  .strict();

export const otpVerifySchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .transform((value) => value.toLowerCase()),
    code: z.string().regex(/^\d{6}$/u),
    purpose: z.enum(['login', 'passkey', 'claim', 'password_reset']).default('login'),
  })
  .strict();

export const claimTokenParamsSchema = z
  .object({
    token: z.string().trim().min(24),
  })
  .strict();

export const claimAcceptSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .transform((value) => value.toLowerCase()),
    password: z.string().min(12).optional(),
    acceptTerms: z.literal(true),
  })
  .strict();

export type RegisterAccountInput = z.infer<typeof registerAccountSchema>;
export type PasswordResetRequestInput = z.infer<typeof passwordResetRequestSchema>;
export type PasswordResetConfirmInput = z.infer<typeof passwordResetConfirmSchema>;
export type OtpRequestInput = z.infer<typeof otpRequestSchema>;
export type OtpVerifyInput = z.infer<typeof otpVerifySchema>;
export type ClaimTokenParams = z.infer<typeof claimTokenParamsSchema>;
export type ClaimAcceptInput = z.infer<typeof claimAcceptSchema>;
