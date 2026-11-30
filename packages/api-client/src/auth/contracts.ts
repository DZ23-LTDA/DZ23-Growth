export type ApiErrorPayload = { code: string; message: string; details: Record<string, unknown> };

export type ApiSuccessEnvelope<TData, TMeta extends Record<string, unknown> = Record<string, unknown>> = {
  success: true; data: TData; error: null; meta: TMeta; requestId: string; timestamp: string;
};
export type ApiErrorEnvelope<TMeta extends Record<string, unknown> = Record<string, unknown>> = {
  success: false; data: null; error: ApiErrorPayload; meta: TMeta; requestId: string; timestamp: string;
};
export type ApiEnvelope<TData, TMeta extends Record<string, unknown> = Record<string, unknown>> = ApiSuccessEnvelope<TData, TMeta> | ApiErrorEnvelope<TMeta>;

export type LoginRequest = { email: string; password: string; tenantSlug?: string; companySlug?: string };
export type GoogleLoginRequest = { credential: string; acceptTerms: true };
export type RefreshRequest = { sessionId: string };
export type LogoutRequest = { sessionId: string; revokeAllDevices?: boolean };
export type RenameSessionRequest = { deviceLabel: string };
export type AuthUserSummary = { userId: string; name: string; status: string };
export type AuthTenantSummary = { tenantId: string };
export type AuthCompanySummary = { companyId: string };
export type AuthMembershipSummary = { tenantRole: string; companyRole?: string; status: string; roles: string[] };
export type DeviceSession = { sessionId: string; current: boolean; status: string; createdAt: string; expiresAt: string; lastUsedAt?: string; deviceLabel?: string; ipHint?: string; userAgentHint?: string };
export type LoginResponse = { accessToken: string; expiresAt: string; sessionId: string; user: AuthUserSummary; tenant: AuthTenantSummary; companies: AuthCompanySummary[]; permissions: string[]; effectiveRole: string; onboardingRequired: boolean; nextRoute: '/onboarding' | null };
export type RefreshResponse = { accessToken: string; expiresAt: string; sessionId: string; onboardingRequired: boolean; nextRoute: '/onboarding' | null };
export type LogoutResponse = { loggedOut: true; revokedAllDevices: boolean };
export type MeResponse = { user: AuthUserSummary; tenant: AuthTenantSummary; companies: AuthCompanySummary[]; memberships: AuthMembershipSummary; permissions: string[]; effectiveRole: string; currentSession: DeviceSession };
export type SessionListResponse = { sessions: DeviceSession[] };
export type RenameSessionResponse = { session: DeviceSession };
export type RevokeSessionResponse = { revoked: true; sessionId: string; current: boolean };
