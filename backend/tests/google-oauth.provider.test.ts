import { describe, expect, it, vi } from 'vitest';

import {
  createGooglePkcePair,
  GoogleOAuthError,
  GoogleOAuthProvider,
  googleScopesFor,
} from '../api/src/integration-oauth/google-oauth.provider.js';

const config = {
  clientId: 'client-id.apps.googleusercontent.com',
  clientSecret: 'client-secret-value',
  redirectUri: 'https://www.dz23.com.br/settings/integrations/oauth/callback',
};

describe('GoogleOAuthProvider', () => {
  it('creates a strict Google authorization URL with PKCE and minimal scopes', () => {
    const provider = new GoogleOAuthProvider(config);
    const url = new URL(provider.createAuthorizationUrl({
      capability: 'google_workspace',
      state: 'a'.repeat(48),
      codeChallenge: 'b'.repeat(43),
      loginHint: 'owner@dz23.com.br',
    }));

    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: 'code',
      access_type: 'offline',
      include_granted_scopes: 'true',
      prompt: 'consent',
      state: 'a'.repeat(48),
      code_challenge: 'b'.repeat(43),
      code_challenge_method: 'S256',
      login_hint: 'owner@dz23.com.br',
    });
    expect(url.searchParams.get('scope')?.split(' ')).toEqual([
      'openid',
      'email',
      'https://www.googleapis.com/auth/calendar',
    ]);
    expect(url.searchParams.has('client_secret')).toBe(false);
  });

  it('uses least-privilege scopes for all supported capabilities', () => {
    expect(googleScopesFor('google_workspace')).toEqual([
      'openid',
      'email',
      'https://www.googleapis.com/auth/calendar',
    ]);
    expect(googleScopesFor('google_workspace').some((scope) => /gmail|drive/u.test(scope))).toBe(false);
    for (const retired of ['google_calendar', 'gmail', 'google_drive']) {
      expect(() => googleScopesFor(retired as never)).toThrowError(expect.objectContaining({
        code: 'GOOGLE_OAUTH_REQUEST_INVALID',
      }));
    }
  });

  it('generates RFC 7636-compatible PKCE values', () => {
    const first = createGooglePkcePair();
    const second = createGooglePkcePair();
    expect(first.verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(first.challenge).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(first).not.toEqual(second);
  });

  it('exchanges an authorization code without following redirects', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      access_token: 'access-token-value',
      refresh_token: 'refresh-token-value',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'openid email https://www.googleapis.com/auth/calendar',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const provider = new GoogleOAuthProvider(config, { fetch: fetcher });

    await expect(provider.exchangeCode({
      code: 'authorization-code',
      codeVerifier: 'v'.repeat(64),
    })).resolves.toEqual({
      accessToken: 'access-token-value',
      refreshToken: 'refresh-token-value',
      expiresInSeconds: 3600,
      tokenType: 'Bearer',
      scopes: ['email', 'https://www.googleapis.com/auth/calendar', 'openid'],
    });
    const [endpoint, request] = fetcher.mock.calls[0]!;
    expect(endpoint).toBe('https://oauth2.googleapis.com/token');
    expect(request?.redirect).toBe('error');
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    const body = new URLSearchParams(String(request?.body));
    expect(body.get('client_secret')).toBe(config.clientSecret);
    expect(body.get('code_verifier')).toBe('v'.repeat(64));
  });

  it('refreshes and revokes tokens through official fixed endpoints', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: 'renewed-access-token',
        expires_in: 1800,
        token_type: 'Bearer',
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    const provider = new GoogleOAuthProvider(config, { fetch: fetcher });

    await expect(provider.refresh('refresh-token-value')).resolves.toMatchObject({
      accessToken: 'renewed-access-token',
      expiresInSeconds: 1800,
    });
    await expect(provider.revoke('renewed-access-token')).resolves.toBeUndefined();
    expect(fetcher.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      'https://oauth2.googleapis.com/token',
      'https://oauth2.googleapis.com/revoke',
    ]);
  });

  it('rejects unsafe configuration and malformed request values', async () => {
    expect(() => new GoogleOAuthProvider({
      ...config,
      redirectUri: ['https://user', 'password@www.dz23.com.br/callback'].join(':'),
    })).toThrowError(expect.objectContaining({
      code: 'GOOGLE_OAUTH_CONFIGURATION_INVALID',
    }));
    const provider = new GoogleOAuthProvider(config, { fetch: vi.fn() });
    expect(() => provider.createAuthorizationUrl({
      capability: 'google_workspace',
      state: 'short',
      codeChallenge: 'x'.repeat(43),
    })).toThrowError(expect.objectContaining({
      code: 'GOOGLE_OAUTH_REQUEST_INVALID',
    }));
    await expect(provider.exchangeCode({
      code: 'ok-code',
      codeVerifier: 'invalid verifier with spaces'.repeat(3),
    })).rejects.toMatchObject({
      code: 'GOOGLE_OAUTH_REQUEST_INVALID',
    });
  });

  it('returns sanitized errors for provider rejection and invalid responses', async () => {
    const rejected = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      error: 'invalid_grant',
      error_description: 'leaked-token-value',
    }), { status: 400 }));
    await expect(new GoogleOAuthProvider(config, { fetch: rejected }).exchangeCode({
      code: 'authorization-code',
      codeVerifier: 'v'.repeat(64),
    })).rejects.toMatchObject({
      code: 'GOOGLE_OAUTH_PROVIDER_REJECTED',
      message: 'Google rejected the OAuth operation.',
      statusCode: 502,
    });

    const invalid = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('not-json', { status: 200 }),
    );
    await expect(new GoogleOAuthProvider(config, { fetch: invalid }).refresh(
      'refresh-token-value',
    )).rejects.toMatchObject({
      code: 'GOOGLE_OAUTH_PROVIDER_RESPONSE_INVALID',
    });
  });

  it('distinguishes timeout from network failure without leaking secrets', async () => {
    const timeoutFetcher = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('secret network detail')));
      });
      throw new Error('unreachable');
    });
    const provider = new GoogleOAuthProvider(config, { fetch: timeoutFetcher, timeoutMs: 100 });
    const failure = await provider.refresh('refresh-token-value').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GoogleOAuthError);
    expect(failure).toMatchObject({
      code: 'GOOGLE_OAUTH_PROVIDER_TIMEOUT',
      statusCode: 504,
    });
    expect((failure as Error).message).not.toContain('secret');
  });
});
