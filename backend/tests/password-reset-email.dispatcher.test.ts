import { afterEach, describe, expect, it, vi } from 'vitest';

import { ResendPasswordResetEmailDispatcher } from '../api/src/auth/account-flows/password-reset-email.dispatcher.js';

function config(values: { apiKey?: string; from?: string; publicUrl: string }) {
  return {
    get(key: string) {
      if (key === 'RESEND_API_KEY') return values.apiKey;
      if (key === 'SMTP_FROM') return values.from;
      if (key === 'APP_PUBLIC_URL') return values.publicUrl;
      if (key === 'EMAIL_SENDER_DOMAIN') return undefined;
      throw new Error(`unexpected config key: ${key}`);
    },
  } as never;
}

describe('ResendPasswordResetEmailDispatcher', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('skips safely when the provider is not configured', async () => {
    const dispatcher = new ResendPasswordResetEmailDispatcher(config({ publicUrl: 'https://www.dz23.com.br' }));

    await expect(dispatcher.dispatch({ to: 'qa@example.com', token: 'opaque-token' })).resolves.toEqual({
      status: 'skipped',
      reasonCode: 'EMAIL_PROVIDER_NOT_CONFIGURED',
    });
  });

  it('sends the reset link through Resend with bounded network time', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const dispatcher = new ResendPasswordResetEmailDispatcher(config({
      apiKey: 'test-resend-key',
      from: 'DZ23 <qa@dz23.com.br>',
      publicUrl: 'https://www.dz23.com.br/',
    }));

    await expect(dispatcher.dispatch({ to: 'qa@example.com', token: 'opaque/token' })).resolves.toEqual({ status: 'sent' });

    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(request.body)) as { to: string; text: string; from: string };
    expect(body.to).toBe('qa@example.com');
    expect(body.from).toBe('DZ23 <qa@dz23.com.br>');
    expect(body.text).toContain('https://www.dz23.com.br/auth/reset?token=opaque%2Ftoken');
    expect(request.signal).toBeInstanceOf(AbortSignal);
  });

  it('normalizes provider and network failures without exposing the token', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network details opaque-token'));
    vi.stubGlobal('fetch', fetchMock);
    const dispatcher = new ResendPasswordResetEmailDispatcher(config({
      apiKey: 'test-resend-key',
      publicUrl: 'https://www.dz23.com.br',
    }));

    await expect(dispatcher.dispatch({ to: 'qa@example.com', token: 'opaque-token' })).resolves.toEqual({
      status: 'failed',
      reasonCode: 'EMAIL_PROVIDER_TIMEOUT_OR_NETWORK',
    });
  });
});
