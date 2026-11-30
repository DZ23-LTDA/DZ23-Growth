import { createHash, randomBytes } from 'node:crypto';

import { z } from 'zod';

// v1 (F0-B5): Google Workspace covers login and calendar only.
export const googleOAuthCapabilities = [
  'google_workspace',
] as const;

export type GoogleOAuthCapability = typeof googleOAuthCapabilities[number];

const capabilityScopes: Record<GoogleOAuthCapability, readonly string[]> = {
  google_workspace: ['https://www.googleapis.com/auth/calendar'],
};

const authorizationEndpoint = 'https://accounts.google.com/o/oauth2/v2/auth';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const revokeEndpoint = 'https://oauth2.googleapis.com/revoke';
const defaultTimeoutMs = 10_000;
const maxProviderResponseBytes = 65_536;

const configSchema = z.object({
  clientId: z.string().trim().min(10).max(512),
  clientSecret: z.string().trim().min(8).max(2048),
  redirectUri: z.string().url().max(2048),
}).strict();

const stateSchema = z.string().min(32).max(512).regex(/^[A-Za-z0-9_-]+$/);
const pkceValueSchema = z.string().min(43).max(128).regex(/^[A-Za-z0-9_-]+$/);
const authorizationCodeSchema = z.string().min(4).max(4096);
const refreshTokenSchema = z.string().min(8).max(16_384);
const accessTokenSchema = z.string().min(8).max(16_384);

const tokenPayloadSchema = z.object({
  access_token: accessTokenSchema,
  expires_in: z.number().int().positive().max(31_536_000),
  refresh_token: refreshTokenSchema.optional(),
  scope: z.string().max(8192).optional(),
  token_type: z.string().max(64),
  id_token: z.string().max(32_768).optional(),
}).passthrough();

export interface GoogleOAuthProviderConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface GoogleOAuthProviderOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface GoogleOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds: number;
  tokenType: string;
  scopes: string[];
  idToken?: string;
}

export interface GooglePkcePair {
  verifier: string;
  challenge: string;
}

export type GoogleOAuthFailureCode =
  | 'GOOGLE_OAUTH_CONFIGURATION_INVALID'
  | 'GOOGLE_OAUTH_REQUEST_INVALID'
  | 'GOOGLE_OAUTH_PROVIDER_TIMEOUT'
  | 'GOOGLE_OAUTH_PROVIDER_UNREACHABLE'
  | 'GOOGLE_OAUTH_PROVIDER_REJECTED'
  | 'GOOGLE_OAUTH_PROVIDER_RESPONSE_INVALID';

export class GoogleOAuthError extends Error {
  constructor(
    readonly code: GoogleOAuthFailureCode,
    message: string,
    readonly statusCode: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'GoogleOAuthError';
  }
}

export class GoogleOAuthProvider {
  private readonly config: z.infer<typeof configSchema>;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: GoogleOAuthProviderConfig, options: GoogleOAuthProviderOptions = {}) {
    const parsed = configSchema.safeParse(config);
    if (!parsed.success || !isSafeRedirectUri(config.redirectUri)) {
      throw new GoogleOAuthError(
        'GOOGLE_OAUTH_CONFIGURATION_INVALID',
        'Google OAuth is not configured with a valid client and redirect URI.',
        500,
      );
    }
    if (
      options.timeoutMs !== undefined
      && (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 100 || options.timeoutMs > 60_000)
    ) {
      throw new GoogleOAuthError(
        'GOOGLE_OAUTH_CONFIGURATION_INVALID',
        'Google OAuth timeout configuration is invalid.',
        500,
      );
    }
    this.config = parsed.data;
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  }

  createAuthorizationUrl(input: {
    capability: GoogleOAuthCapability;
    state: string;
    codeChallenge: string;
    loginHint?: string;
  }): string {
    const capability = parseCapability(input.capability);
    const state = parseRequestValue(stateSchema, input.state);
    const codeChallenge = parseRequestValue(pkceValueSchema, input.codeChallenge);
    const loginHint = input.loginHint === undefined
      ? undefined
      : parseRequestValue(z.string().trim().email().max(320), input.loginHint);
    const url = new URL(authorizationEndpoint);
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: 'code',
      access_type: 'offline',
      include_granted_scopes: 'true',
      prompt: 'consent',
      scope: googleScopesFor(capability).join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      ...(loginHint ? { login_hint: loginHint } : {}),
    }).toString();
    return url.toString();
  }

  async exchangeCode(input: {
    code: string;
    codeVerifier: string;
  }): Promise<GoogleOAuthTokens> {
    const code = parseRequestValue(authorizationCodeSchema, input.code);
    const codeVerifier = parseRequestValue(pkceValueSchema, input.codeVerifier);
    return this.requestTokens(new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      redirect_uri: this.config.redirectUri,
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
    }));
  }

  async refresh(refreshToken: string): Promise<GoogleOAuthTokens> {
    const token = parseRequestValue(refreshTokenSchema, refreshToken);
    return this.requestTokens(new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: token,
    }));
  }

  async revoke(token: string): Promise<void> {
    const validatedToken = parseRequestValue(accessTokenSchema, token);
    const response = await this.request(
      revokeEndpoint,
      new URLSearchParams({ token: validatedToken }),
    );
    if (!response.ok) {
      throw providerRejected(response.status);
    }
    if ((await readBoundedBody(response)).trim()) {
      throw new GoogleOAuthError(
        'GOOGLE_OAUTH_PROVIDER_RESPONSE_INVALID',
        'Google returned an invalid OAuth revocation response.',
        502,
      );
    }
  }

  private async requestTokens(body: URLSearchParams): Promise<GoogleOAuthTokens> {
    const response = await this.request(tokenEndpoint, body);
    const raw = await readBoundedBody(response);
    if (!response.ok) {
      throw providerRejected(response.status);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw) as unknown;
    } catch {
      throw invalidProviderResponse();
    }
    const parsed = tokenPayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.token_type.toLowerCase() !== 'bearer') {
      throw invalidProviderResponse();
    }
    return {
      accessToken: parsed.data.access_token,
      expiresInSeconds: parsed.data.expires_in,
      tokenType: 'Bearer',
      scopes: parseScopes(parsed.data.scope),
      ...(parsed.data.refresh_token ? { refreshToken: parsed.data.refresh_token } : {}),
      ...(parsed.data.id_token ? { idToken: parsed.data.id_token } : {}),
    };
  }

  private async request(endpoint: string, body: URLSearchParams): Promise<Response> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      return await this.fetcher(endpoint, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
        redirect: 'error',
        signal: timeout,
      });
    } catch (error) {
      throw new GoogleOAuthError(
        timeout.aborted ? 'GOOGLE_OAUTH_PROVIDER_TIMEOUT' : 'GOOGLE_OAUTH_PROVIDER_UNREACHABLE',
        timeout.aborted
          ? 'Google OAuth did not respond within the allowed time.'
          : 'Google OAuth could not be reached.',
        timeout.aborted ? 504 : 502,
        { cause: error },
      );
    }
  }
}

export function createGooglePkcePair(): GooglePkcePair {
  const verifier = randomBytes(64).toString('base64url');
  return {
    verifier,
    challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
  };
}

export function googleScopesFor(capability: GoogleOAuthCapability): string[] {
  const validated = parseCapability(capability);
  return ['openid', 'email', ...capabilityScopes[validated]];
}

function parseCapability(value: unknown): GoogleOAuthCapability {
  const parsed = z.enum(googleOAuthCapabilities).safeParse(value);
  if (!parsed.success) {
    throw new GoogleOAuthError(
      'GOOGLE_OAUTH_REQUEST_INVALID',
      'The requested Google OAuth capability is invalid.',
      400,
    );
  }
  return parsed.data;
}

function parseRequestValue<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new GoogleOAuthError(
      'GOOGLE_OAUTH_REQUEST_INVALID',
      'The Google OAuth request is invalid.',
      400,
    );
  }
  return parsed.data;
}

function isSafeRedirectUri(value: string): boolean {
  try {
    const url = new URL(value);
    const isLocalHttp = url.protocol === 'http:'
      && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1');
    return (
      (url.protocol === 'https:' || isLocalHttp)
      && !url.username
      && !url.password
      && !url.hash
    );
  } catch {
    return false;
  }
}

async function readBoundedBody(response: Response): Promise<string> {
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > maxProviderResponseBytes) {
    throw invalidProviderResponse();
  }
  return raw;
}

function parseScopes(value?: string): string[] {
  return value
    ? [...new Set(value.split(/\s+/u).filter(Boolean))].sort()
    : [];
}

function providerRejected(status: number): GoogleOAuthError {
  return new GoogleOAuthError(
    'GOOGLE_OAUTH_PROVIDER_REJECTED',
    'Google rejected the OAuth operation.',
    status === 429 ? 503 : 502,
  );
}

function invalidProviderResponse(): GoogleOAuthError {
  return new GoogleOAuthError(
    'GOOGLE_OAUTH_PROVIDER_RESPONSE_INVALID',
    'Google returned an invalid OAuth response.',
    502,
  );
}
