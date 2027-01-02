import {
  claimAcceptSchema,
  claimTokenParamsSchema,
  loginInputSchema,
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
    /** As chaves de API que a pessoa marcou para continuar ligadas; as outras que ela criou desligam junto com a troca. */
    keepApiKeyIds: z.array(z.uuid()).max(500).optional(),
  })
  .strict();
/** F1-E1: só a empresa; o inquilino é descoberto no servidor pelo vínculo do usuário. */
export const publicAuthSessionCompanySchema = z
  .object({
    companyId: z.string().trim().min(1).max(128),
  })
  .strict();
/** F1-E3: código do aplicativo (6 dígitos) ou de recuperação (xxxxx-xxxxx-xxxxx); o serviço normaliza. */
/** Entrada com chave de acesso: a resposta do navegador e, se a pessoa já sabe, a empresa. */
const passkeyScope = {
  tenantSlug: loginInputSchema.shape.tenantSlug,
  companySlug: loginInputSchema.shape.companySlug,
};
const loginChallengeId = z.string().trim().min(1).max(160);
export const passkeyLoginVerifySchema = z
  .object({ email: z.string().trim().email().transform((value) => value.toLowerCase()), response: z.unknown(), ...passkeyScope })
  .strict();
export const passkeyLoginTenantSchema = z
  .object({ challengeId: loginChallengeId, ...passkeyScope, tenantSlug: loginInputSchema.shape.tenantSlug.unwrap() })
  .strict();
export const passkeyLoginPasswordSchema = z.object({ challengeId: loginChallengeId, password: z.string().min(1).max(256) }).strict();
/** A senha antes da chave: os mesmos campos do login. */
export const passkeyPasswordFirstSchema = loginInputSchema.omit({ passwordHash: true }).strict();
export const passkeyAfterPasswordSchema = z.object({ challengeId: loginChallengeId, response: z.unknown() }).strict();
export const stepUpPasswordSchema = z.object({ currentPassword: z.string().min(1).max(256) }).strict();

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
  // Com a senha atual junto do link, a própria pessoa conclui depois da espera.
  z.object({ resetToken: z.string().trim().min(24).max(512), currentPassword: z.string().min(1).max(256).optional() }).strict(),
]);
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
/** Identifica o pedido de renovação: reenviado em seguida, pelo mesmo aparelho, recebe a mesma resposta. */
export const refreshAttemptIdSchema = z.string().regex(/^[A-Za-z0-9_-]{32,64}$/u).optional();

export const publicAuthRefreshSchema = z
  .object({
    sessionId: z.string().trim().min(1),
    attemptId: refreshAttemptIdSchema,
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
