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

  describe('aviso de mudança nos dados de acesso', () => {
    async function noticeText(input: { event?: string; device?: string }) {
      const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const dispatcher = new ResendPasswordResetEmailDispatcher(config({ apiKey: 'test-resend-key', from: 'DZ23 <qa@dz23.com.br>', publicUrl: 'https://www.dz23.com.br/' }));
      await dispatcher.dispatchSecurityNotice({ to: 'qa@example.com', at: new Date('2026-12-27T02:30:00.000Z'), ...input });
      return (JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as { text: string }).text;
    }

    it('diz o que mudou, quando, em que aparelho e o que fazer se não foi a pessoa', async () => {
      const text = await noticeText({ event: 'passkey_added', device: 'Celular · Chrome · Android' });
      expect(text).toContain('Uma chave de acesso foi cadastrada na sua conta.');
      expect(text).toMatch(/Quando: 26\/12\/2026,? 23:30 \(horário de Brasília\)/u);
      expect(text).toContain('Aparelho usado: Celular · Chrome · Android');
      expect(text).toContain('Não fui eu: crie uma senha nova agora em https://www.dz23.com.br/auth/forgot');
    });

    it('evento desconhecido ou aviso antigo sai com o texto geral, sem aparelho', async () => {
      for (const input of [{}, { event: 'evento_novo' }, { event: 'toString' }]) {
        const text = await noticeText(input);
        expect(text).toContain('Um dado de acesso da sua conta DZ23 mudou');
        expect(text).not.toContain('Aparelho usado');
      }
    });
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

  it('o aviso da chave de integração traz a data; o link de comprovação diz o que fazer', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const dispatcher = new ResendPasswordResetEmailDispatcher(config({ apiKey: 'test-resend-key', from: 'DZ23 <qa@dz23.com.br>', publicUrl: 'https://www.dz23.com.br' }));
    await dispatcher.dispatchSecurityNotice({ to: 'qa@example.com', at: new Date('2027-01-02T15:00:00.000Z'), event: 'integration_key_stops', dueAt: new Date('2027-01-09T15:00:00.000Z') });
    await dispatcher.dispatch({ to: 'qa@example.com', token: 'opaco', emailProof: true });
    const bodies = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).map(([, init]) => String(init.body));
    expect(bodies[0]).toMatch(/09\/01\/2027.*12:00/u);
    expect(bodies[1]).toMatch(/Comprove o seu e-mail/u);
    expect(bodies[1]).toContain('/auth/reset?token=opaco');
  });
});
