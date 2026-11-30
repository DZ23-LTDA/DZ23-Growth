import { describe, expect, it } from 'vitest';

import {
  AuthApiClient,
  AuthApiClientError,
  type ApiEnvelope,
  type LoginResponse,
  type MeResponse,
  type RefreshResponse,
  type SessionListResponse,
  loginEnvelopeSchema,
  meEnvelopeSchema,
  refreshEnvelopeSchema,
  sessionListEnvelopeSchema,
} from '../../packages/api-client/src/index.js';

type FetchCall = {
  input: string | URL;
  init?: RequestInit;
};

function successEnvelope<TData>(data: TData, requestId = 'req-sdk-1'): ApiEnvelope<TData> {
  return {
    success: true,
    data,
    error: null,
    meta: {},
    requestId,
    timestamp: '2026-07-02T00:00:00.000Z',
  };
}

function errorEnvelope(code = 'AUTH_INVALID_TOKEN', requestId = 'req-error-1'): ApiEnvelope<never> {
  return {
    success: false,
    data: null,
    error: {
      code,
      message: 'Invalid token.',
      details: {},
    },
    meta: {},
    requestId,
    timestamp: '2026-07-02T00:00:00.000Z',
  };
}

function loginData(): LoginResponse {
  return {
    accessToken: 'access-token-placeholder',
    expiresAt: '2026-07-02T01:00:00.000Z',
    sessionId: 'session-1',
    user: { userId: 'user-1', name: 'User One', status: 'active' },
    tenant: { tenantId: 'tenant_1' },
    companies: [{ companyId: 'company-1' }],
    permissions: ['user:read:self'],
    effectiveRole: 'manager',
    onboardingRequired: false,
    nextRoute: null,
  };
}

function refreshData(): RefreshResponse {
  return {
    accessToken: 'new-access-token-placeholder',
    expiresAt: '2026-07-02T01:00:00.000Z',
    sessionId: 'session-1',
    onboardingRequired: false,
    nextRoute: null,
  };
}

function meData(): MeResponse {
  return {
    user: { userId: 'user-1', name: 'User One', status: 'active' },
    tenant: { tenantId: 'tenant_1' },
    companies: [{ companyId: 'company-1' }],
    memberships: {
      tenantRole: 'manager',
      status: 'active',
      roles: ['manager'],
    },
    permissions: ['user:read:self'],
    effectiveRole: 'manager',
    currentSession: {
      sessionId: 'session-1',
      current: true,
      status: 'active',
      createdAt: '2026-07-02T00:00:00.000Z',
      expiresAt: '2026-07-03T00:00:00.000Z',
      deviceLabel: 'Front Desk',
    },
  };
}

function sessionListData(): SessionListResponse {
  return {
    sessions: [
      {
        sessionId: 'session-1',
        current: true,
        status: 'active',
        createdAt: '2026-07-02T00:00:00.000Z',
        expiresAt: '2026-07-03T00:00:00.000Z',
        deviceLabel: 'Front Desk',
      },
    ],
  };
}

function fetchMock(responseBody: unknown): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    calls.push({ input, init });

    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;

  return { fetch, calls };
}

describe('Frontend auth SDK contracts', () => {
  it('parses login success envelopes', async () => {
    const mock = fetchMock(successEnvelope(loginData()));
    const client = new AuthApiClient({ baseUrl: 'https://api.example.test', fetch: mock.fetch });
    const response = await client.login({ email: 'user@dz23.com.br', password: 'password-placeholder' });

    expect(loginEnvelopeSchema.parse(response).success).toBe(true);
    expect(response.success).toBe(true);
    expect(response.data.user.userId).toBe('user-1');
    expect(response.requestId).toBe('req-sdk-1');
    expect(mock.calls[0]?.input.toString()).toBe('https://api.example.test/api/auth/login');
  });

  it('parses refresh success envelopes', async () => {
    const mock = fetchMock(successEnvelope(refreshData(), 'req-refresh-1'));
    const client = new AuthApiClient({ baseUrl: 'https://api.example.test', fetch: mock.fetch });
    const response = await client.refresh({ sessionId: 'session-1' });

    expect(refreshEnvelopeSchema.parse(response).success).toBe(true);
    expect(response.success).toBe(true);
    expect(response.data.sessionId).toBe('session-1');
    expect(response.requestId).toBe('req-refresh-1');
    expect(mock.calls[0]?.init?.credentials).toBe('include');
    expect(JSON.parse(String(mock.calls[0]?.init?.body))).toEqual({ sessionId: 'session-1' });
  });

  it('parses /me and sends bearer token without exposing it in the response', async () => {
    const token = 'access-token-must-not-leak';
    const mock = fetchMock(successEnvelope(meData(), 'req-me-1'));
    const client = new AuthApiClient({
      baseUrl: 'https://api.example.test/',
      fetch: mock.fetch,
      accessToken: () => token,
    });
    const response = await client.me();

    expect(meEnvelopeSchema.parse(response).success).toBe(true);
    expect(response.success).toBe(true);
    expect(response.data.currentSession.sessionId).toBe('session-1');
    expect(mock.calls[0]?.init?.headers).toMatchObject({ authorization: `Bearer ${token}` });
    expect(JSON.stringify(response)).not.toContain(token);
  });

  it('maps error envelopes into safe AuthApiClientError with requestId', async () => {
    const token = 'token-that-must-not-appear';
    const mock = fetchMock(errorEnvelope('AUTH_INVALID_TOKEN', 'req-error-2'));
    const client = new AuthApiClient({
      baseUrl: 'https://api.example.test',
      fetch: mock.fetch,
      accessToken: token,
    });

    await expect(client.me()).rejects.toMatchObject({
      name: 'AuthApiClientError',
      code: 'AUTH_INVALID_TOKEN',
      message: 'Invalid token.',
      requestId: 'req-error-2',
    });

    try {
      await client.me();
    } catch (error) {
      expect(error).toBeInstanceOf(AuthApiClientError);
      expect(JSON.stringify(error)).not.toContain(token);
    }
  });

  it('parses session list envelopes', async () => {
    const mock = fetchMock(successEnvelope(sessionListData(), 'req-sessions-1'));
    const client = new AuthApiClient({ baseUrl: 'https://api.example.test', fetch: mock.fetch, accessToken: 'token' });
    const response = await client.listSessions();

    expect(sessionListEnvelopeSchema.parse(response).success).toBe(true);
    expect(response.success).toBe(true);
    expect(response.data.sessions).toHaveLength(1);
    expect(response.data.sessions[0]?.deviceLabel).toBe('Front Desk');
    expect(response.requestId).toBe('req-sessions-1');
  });

  it('supports revokeSession and renameSession contracts', async () => {
    const rename = fetchMock(successEnvelope({
      session: {
        sessionId: 'session-1',
        current: true,
        status: 'active',
        createdAt: '2026-07-02T00:00:00.000Z',
        expiresAt: '2026-07-03T00:00:00.000Z',
        deviceLabel: 'Desk',
      },
    }));
    const renameClient = new AuthApiClient({ baseUrl: 'https://api.example.test', fetch: rename.fetch, accessToken: 'token' });
    const renameResponse = await renameClient.renameSession('session-1', { deviceLabel: 'Desk' });

    expect(renameResponse.success).toBe(true);
    expect(renameResponse.data.session.deviceLabel).toBe('Desk');

    const revoke = fetchMock(successEnvelope({ revoked: true, sessionId: 'session-1', current: true }));
    const revokeClient = new AuthApiClient({ baseUrl: 'https://api.example.test', fetch: revoke.fetch, accessToken: 'token' });
    const revokeResponse = await revokeClient.revokeSession('session-1');

    expect(revokeResponse.success).toBe(true);
    expect(revokeResponse.data.revoked).toBe(true);
  });
});
