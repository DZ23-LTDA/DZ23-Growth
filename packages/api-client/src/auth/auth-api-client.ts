import type { z } from 'zod';
import type { ApiEnvelope, ApiErrorPayload, LoginRequest, LoginResponse, LogoutRequest, LogoutResponse, MeResponse, RefreshRequest, RefreshResponse, RenameSessionRequest, RenameSessionResponse, RevokeSessionResponse, SessionListResponse } from './contracts';
import { loginEnvelopeSchema, loginRequestSchema, logoutEnvelopeSchema, logoutRequestSchema, meEnvelopeSchema, refreshEnvelopeSchema, refreshRequestSchema, renameSessionEnvelopeSchema, renameSessionRequestSchema, revokeSessionEnvelopeSchema, sessionListEnvelopeSchema } from './schemas';
import { withoutTrailingSlashes } from './base-url';

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
type TokenProvider = string | (() => string | undefined);
export type AuthApiClientOptions = { baseUrl: string; fetch?: FetchLike; accessToken?: TokenProvider };

export class AuthApiClientError extends Error {
  constructor(readonly code: string, message: string, readonly requestId?: string, readonly details: Record<string, unknown> = {}) { super(message); this.name = 'AuthApiClientError'; }
  static fromPayload(error: ApiErrorPayload, requestId?: string): AuthApiClientError { return new AuthApiClientError(error.code, error.message, requestId, error.details); }
}

export class AuthApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly accessToken: TokenProvider | undefined;
  constructor(options: AuthApiClientOptions) { this.baseUrl = withoutTrailingSlashes(options.baseUrl); this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis); this.accessToken = options.accessToken; }
  login(input: LoginRequest): Promise<ApiEnvelope<LoginResponse>> { return this.request('/api/auth/login', { method: 'POST', body: loginRequestSchema.parse(input), schema: loginEnvelopeSchema }); }
  refresh(input: RefreshRequest): Promise<ApiEnvelope<RefreshResponse>> { return this.request('/api/auth/refresh', { method: 'POST', body: refreshRequestSchema.parse(input), schema: refreshEnvelopeSchema }); }
  logout(input: LogoutRequest): Promise<ApiEnvelope<LogoutResponse>> { return this.request('/api/auth/logout', { method: 'POST', body: logoutRequestSchema.parse(input), schema: logoutEnvelopeSchema, authenticated: true }); }
  me(): Promise<ApiEnvelope<MeResponse>> { return this.request('/api/auth/me', { method: 'GET', schema: meEnvelopeSchema, authenticated: true }); }
  listSessions(): Promise<ApiEnvelope<SessionListResponse>> { return this.request('/api/auth/sessions', { method: 'GET', schema: sessionListEnvelopeSchema, authenticated: true }); }
  revokeSession(sessionId: string): Promise<ApiEnvelope<RevokeSessionResponse>> { return this.request(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', schema: revokeSessionEnvelopeSchema, authenticated: true }); }
  renameSession(sessionId: string, input: RenameSessionRequest): Promise<ApiEnvelope<RenameSessionResponse>> { return this.request(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: renameSessionRequestSchema.parse(input), schema: renameSessionEnvelopeSchema, authenticated: true }); }
  private async request<TData>(path: string, options: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; authenticated?: boolean; schema: z.ZodType<ApiEnvelope<TData>> }): Promise<ApiEnvelope<TData>> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, { method: options.method, headers: this.headers(options.authenticated ?? false), credentials: 'include', ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
    const envelope = options.schema.parse(await response.json() as unknown);
    if (!envelope.success) throw AuthApiClientError.fromPayload(envelope.error, envelope.requestId);
    return envelope;
  }
  private headers(authenticated: boolean): Record<string, string> {
    const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
    if (!authenticated) return headers;
    const token = typeof this.accessToken === 'function' ? this.accessToken() : this.accessToken;
    if (token) headers.authorization = `Bearer ${token}`;
    return headers;
  }
}
