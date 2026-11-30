import {
  claimAcceptSchema,
  claimTokenParamsSchema,
  loginInputSchema,
  otpRequestSchema,
  otpVerifySchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  registerAccountSchema,
} from '../../auth/index.js';
import { z } from 'zod';

export const publicAuthLoginSchema = loginInputSchema.omit({ passwordHash: true });
export const publicGoogleAuthSchema = z.object({
  credential: z.string().trim().min(100).max(16_384),
  acceptTerms: z.boolean().refine((value) => value === true, { message: 'Terms must be accepted.' }),
}).strict();
export const publicAuthRegisterSchema = registerAccountSchema;
export const publicAuthPasswordResetRequestSchema = passwordResetRequestSchema;
export const publicAuthPasswordResetConfirmSchema = passwordResetConfirmSchema;
export const publicAuthPasswordChangeSchema = z
  .object({
    currentPassword: z.string().min(1).max(256),
    newPassword: z.string().min(12).max(256),
  })
  .strict();
export const publicAuthOtpRequestSchema = otpRequestSchema;
export const publicAuthOtpVerifySchema = otpVerifySchema;
export const publicClaimTokenParamsSchema = claimTokenParamsSchema;
export const publicClaimAcceptSchema = claimAcceptSchema;
export const publicTeamInvitationTokenParamsSchema = z
  .object({
    token: z.string().trim().min(16).max(512),
  })
  .strict();
export const publicTeamInvitationAcceptSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    password: z.string().min(12).max(256),
    acceptTerms: z.boolean().refine((value) => value === true, {
      message: 'Terms must be accepted.',
    }),
  })
  .strict();
export const publicAuthRefreshSchema = z
  .object({
    sessionId: z.string().trim().min(1),
  })
  .strict();
export const publicAuthLogoutSchema = z
  .object({
    sessionId: z.string().trim().min(1),
    revokeAllDevices: z.boolean().default(false),
  })
  .strict();
export const publicAuthSessionParamsSchema = z
  .object({
    sessionId: z.string().trim().min(1),
  })
  .strict();
export const publicAuthSessionRenameSchema = z
  .object({
    deviceLabel: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((value) => sanitizeDeviceLabelInput(value).length > 0, {
        message: 'Device label is invalid.',
      }),
  })
  .strict();

export type PublicAuthLoginBody = {
  email: string;
  password: string;
  tenantSlug?: string;
  companySlug?: string;
};

export type PublicAuthRegisterBody = z.infer<typeof publicAuthRegisterSchema>;
export type PublicAuthPasswordResetRequestBody = z.infer<
  typeof publicAuthPasswordResetRequestSchema
>;
export type PublicAuthPasswordResetConfirmBody = z.infer<
  typeof publicAuthPasswordResetConfirmSchema
>;
export type PublicAuthPasswordChangeBody = z.infer<typeof publicAuthPasswordChangeSchema>;
export type PublicAuthOtpRequestBody = z.infer<typeof publicAuthOtpRequestSchema>;
export type PublicAuthOtpVerifyBody = z.infer<typeof publicAuthOtpVerifySchema>;
export type PublicClaimTokenParams = z.infer<typeof publicClaimTokenParamsSchema>;
export type PublicClaimAcceptBody = z.infer<typeof publicClaimAcceptSchema>;
export type PublicTeamInvitationTokenParams = z.infer<typeof publicTeamInvitationTokenParamsSchema>;
export type PublicTeamInvitationAcceptBody = z.infer<typeof publicTeamInvitationAcceptSchema>;
export type PublicAuthRefreshBody = z.infer<typeof publicAuthRefreshSchema>;
export type PublicAuthLogoutBody = z.infer<typeof publicAuthLogoutSchema>;
export type PublicAuthSessionParams = z.infer<typeof publicAuthSessionParamsSchema>;
export type PublicAuthSessionRenameBody = z.infer<typeof publicAuthSessionRenameSchema>;

function sanitizeDeviceLabelInput(value: string): string {
  return value.replace(/[^\p{L}\p{N}\s._-]/gu, '').trim();
}
