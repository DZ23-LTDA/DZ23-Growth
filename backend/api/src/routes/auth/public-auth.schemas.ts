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

/** Convite aberto por quem já tem conta e ainda não participa de nenhuma empresa: é aceito ao entrar. */
const invitationTokenSchema = z.string().trim().min(16).max(512).optional();
export const publicAuthLoginSchema = loginInputSchema.omit({ passwordHash: true }).extend({ invitationToken: invitationTokenSchema }).strict();
export const publicGoogleAuthSchema = z.object({
  credential: z.string().trim().min(100).max(16_384),
  acceptTerms: z.boolean().refine((value) => value === true, { message: 'Terms must be accepted.' }),
  invitationToken: invitationTokenSchema,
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
/** F1-E1: só a empresa; o inquilino é descoberto no servidor pelo vínculo do usuário. */
export const publicAuthSessionCompanySchema = z
  .object({
    companyId: z.string().trim().min(1).max(128),
  })
  .strict();
/** F1-E3: código do aplicativo (6 dígitos) ou de recuperação (xxxxx-xxxxx); o serviço normaliza. */
export const publicAuthTotpCodeSchema = z
  .object({
    code: z.string().trim().min(6).max(32),
  })
  .strict();
/**
 * F1-FIX1: ligar o 2FA exige reautenticação. F1-FIX3 item 4: a senha atual é opcional no corpo
 * porque conta sem senha (só Google) reautentica com o login recente (o handler decide).
 */
export const publicAuthTotpSetupSchema = z
  .object({
    currentPassword: z.string().min(1).max(256).optional(),
  })
  .strict();
/**
 * F1-FIX3 item 3 (reverte o FIX1): desligar o 2FA exige um código do aplicativo ou de recuperação.
 * Só a senha não basta: quem rouba a senha não pode tirar o segundo fator. Quem perdeu o celular usa
 * um código de recuperação.
 */
export const publicAuthTotpDisableSchema = z
  .object({
    code: z.string().trim().min(6).max(32),
  })
  .strict();
/** F1-E3: segundo passo do login de quem tem TOTP. */
export const publicAuthLoginTotpSchema = z
  .object({
    challengeId: z.string().trim().min(1).max(160),
    code: z.string().trim().min(6).max(32),
  })
  .strict();
/** Quem não reconhece o segundo fator mostra o que já provou: a senha (ou Google) do login em andamento, ou o link do e-mail. */
export const publicSecondFactorRequestSchema = z.union([
  z.object({ challengeId: z.string().trim().min(1).max(160) }).strict(),
  z.object({ resetToken: z.string().trim().min(24).max(512) }).strict(),
]);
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
    /** Só para conta nova; com a própria sessão aberta, não é usada. */
    password: z.string().min(12).max(256).optional(),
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
