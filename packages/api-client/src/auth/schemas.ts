import { z } from 'zod';
import type { ApiEnvelope, LoginResponse, LogoutResponse, MeResponse, RefreshResponse, RenameSessionResponse, RevokeSessionResponse, SessionListResponse } from './contracts';

export const apiErrorPayloadSchema = z.object({ code: z.string(), message: z.string(), details: z.record(z.unknown()) }).strict();
export const apiErrorEnvelopeSchema = z.object({ success: z.literal(false), data: z.null(), error: apiErrorPayloadSchema, meta: z.record(z.unknown()), requestId: z.string(), timestamp: z.string() }).passthrough();
export function apiSuccessEnvelopeSchema<TSchema extends z.ZodTypeAny>(data: TSchema) { return z.object({ success: z.literal(true), data, error: z.null(), meta: z.record(z.unknown()), requestId: z.string(), timestamp: z.string() }).strict(); }
export function apiEnvelopeSchema<TSchema extends z.ZodTypeAny>(data: TSchema) { return z.union([apiSuccessEnvelopeSchema(data), apiErrorEnvelopeSchema]) as z.ZodType<ApiEnvelope<z.infer<TSchema>>>; }

export const loginRequestSchema = z.object({ email: z.string().email(), password: z.string().min(1), tenantSlug: z.string().min(1).optional(), companySlug: z.string().min(1).optional() }).strict();
export const googleLoginRequestSchema = z.object({ credential: z.string().trim().min(100).max(16_384), acceptTerms: z.literal(true) }).strict();
export const refreshRequestSchema = z.object({ sessionId: z.string().min(1) }).strict();
export const logoutRequestSchema = z.object({ sessionId: z.string().min(1), revokeAllDevices: z.boolean().optional() }).strict();
export const renameSessionRequestSchema = z.object({ deviceLabel: z.string().trim().min(1).max(80) }).strict();
export const authUserSummarySchema = z.object({ userId: z.string(), name: z.string(), status: z.string() }).strict();
export const authTenantSummarySchema = z.object({ tenantId: z.string() }).strict();
export const authCompanySummarySchema = z.object({ companyId: z.string() }).strict();
export const authMembershipSummarySchema = z.object({ tenantRole: z.string(), companyRole: z.string().optional(), status: z.string(), roles: z.array(z.string()) }).strict();
export const deviceSessionSchema = z.object({ sessionId: z.string(), current: z.boolean(), status: z.string(), createdAt: z.string(), expiresAt: z.string(), lastUsedAt: z.string().optional(), deviceLabel: z.string().optional(), ipHint: z.string().optional(), userAgentHint: z.string().optional() }).strict();
export const loginResponseSchema = z.object({ accessToken: z.string(), expiresAt: z.string(), sessionId: z.string(), user: authUserSummarySchema, tenant: authTenantSummarySchema, companies: z.array(authCompanySummarySchema), permissions: z.array(z.string()), effectiveRole: z.string(), onboardingRequired: z.boolean(), nextRoute: z.literal('/onboarding').nullable() }).strict();
export const refreshResponseSchema = z.object({ accessToken: z.string(), expiresAt: z.string(), sessionId: z.string(), onboardingRequired: z.boolean(), nextRoute: z.literal('/onboarding').nullable() }).strict();
export const logoutResponseSchema = z.object({ loggedOut: z.literal(true), revokedAllDevices: z.boolean() }).strict();
export const meResponseSchema = z.object({ user: authUserSummarySchema, tenant: authTenantSummarySchema, companies: z.array(authCompanySummarySchema), memberships: authMembershipSummarySchema, permissions: z.array(z.string()), effectiveRole: z.string(), currentSession: deviceSessionSchema }).strict();
export const sessionListResponseSchema = z.object({ sessions: z.array(deviceSessionSchema) }).strict();
export const renameSessionResponseSchema = z.object({ session: deviceSessionSchema }).strict();
export const revokeSessionResponseSchema = z.object({ revoked: z.literal(true), sessionId: z.string(), current: z.boolean() }).strict();
export const loginEnvelopeSchema: z.ZodType<ApiEnvelope<LoginResponse>> = apiEnvelopeSchema(loginResponseSchema);
export const refreshEnvelopeSchema: z.ZodType<ApiEnvelope<RefreshResponse>> = apiEnvelopeSchema(refreshResponseSchema);
export const logoutEnvelopeSchema: z.ZodType<ApiEnvelope<LogoutResponse>> = apiEnvelopeSchema(logoutResponseSchema);
export const meEnvelopeSchema: z.ZodType<ApiEnvelope<MeResponse>> = apiEnvelopeSchema(meResponseSchema);
export const sessionListEnvelopeSchema: z.ZodType<ApiEnvelope<SessionListResponse>> = apiEnvelopeSchema(sessionListResponseSchema);
export const renameSessionEnvelopeSchema: z.ZodType<ApiEnvelope<RenameSessionResponse>> = apiEnvelopeSchema(renameSessionResponseSchema);
export const revokeSessionEnvelopeSchema: z.ZodType<ApiEnvelope<RevokeSessionResponse>> = apiEnvelopeSchema(revokeSessionResponseSchema);
