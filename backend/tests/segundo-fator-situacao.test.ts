import Fastify from 'fastify';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';

import { provesSecondFactor, SecondFactorPolicy, secondFactorAllowsUse, secondFactorStateFrom } from '../api/src/auth/second-factor-policy/second-factor-policy.service.js';
import { registerSecondFactorGatePlugin } from '../api/src/plugins/second-factor-gate.js';

import type { DatabaseService } from '../api/src/database/index.js';
import type { SecondFactorFacts } from '../api/src/auth/second-factor-policy/second-factor-policy.service.js';

const facts = (patch: Partial<SecondFactorFacts> = {}): SecondFactorFacts => ({
  required: true, dueAt: new Date('2027-01-08T12:00:00.000Z'), overdue: false, activePasskeys: 0, suspendedPasskeys: 0, totp: false, proven: false, enforced: true, canEnroll: true, ...patch,
});
const status = (patch: Partial<SecondFactorFacts>) => secondFactorStateFrom(facts(patch)).status;

describe('situação do segundo fator', () => {
  it('quem nunca ativou usa tudo até o prazo; quem já tem método precisa dele sempre', () => {
    for (const activePasskeys of [0, 1]) for (const suspendedPasskeys of [0, 1]) for (const totp of [false, true]) for (const proven of [false, true]) {
      const person = { activePasskeys, suspendedPasskeys, totp, proven };
      const active = activePasskeys > 0 || totp;
      expect(secondFactorAllowsUse(status(person)), JSON.stringify(person)).toBe(active || suspendedPasskeys > 0 ? proven : true);
      expect(secondFactorAllowsUse(status({ ...person, enforced: false, overdue: true })), JSON.stringify(person)).toBe(true);
      expect(secondFactorAllowsUse(status({ ...person, overdue: true })), JSON.stringify(person)).toBe((activePasskeys > 0 || totp) && proven);
      expect(status({ ...person, overdue: true, required: false })).toBe('not_required');
    }
  });

  it('depois do prazo, cada situação diz o próximo passo', () => {
    expect(status({ overdue: true })).toBe('setup');
    expect(status({ overdue: true, totp: true })).toBe('confirm');
    expect(status({ overdue: true, activePasskeys: 1, suspendedPasskeys: 1 })).toBe('confirm');
    expect(status({ overdue: true, suspendedPasskeys: 1 })).toBe('review');
    expect(status({ overdue: true, suspendedPasskeys: 1, proven: true })).toBe('setup');
  });

  it('sem como comprovar o e-mail, quem não tem método não fica preso; quem tem continua precisando dele', () => {
    expect(status({ overdue: true, canEnroll: false })).toBe('recommended');
    expect(status({ overdue: true, canEnroll: false, totp: true })).toBe('confirm');
    expect(status({ overdue: true, canEnroll: false, suspendedPasskeys: 1 })).toBe('review');
  });

  it('uma vez exigido, sempre exigido: não pergunta de novo nem volta atrás; antes disso, o registro diz o motivo', async () => {
    const execute = vi.fn(async () => ({ rows: [{ since: null as Date | null }] }));
    const database = { health: async () => ({ status: 'connected' }), getClient: () => ({ execute }) } as unknown as DatabaseService;
    const warn = vi.fn();
    const error = vi.fn();
    const values: Record<string, string | undefined> = { RESEND_API_KEY: undefined, SMTP_FROM: 'DZ23 <qa@dz23.com.br>' };
    const policy = new SecondFactorPolicy(database, true, { get: (key: string) => values[key] } as never, { warn, error });
    vi.useFakeTimers({ now: Date.parse('2027-01-02T12:00:00.000Z') });
    try {
      expect([await policy.enforced(), await policy.enforced()]).toEqual([false, false]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reasonCode: 'EMAIL_PROVIDER_NOT_CONFIGURED' }), expect.any(String));
      values.RESEND_API_KEY = 'chave-de-teste';
      expect(policy.emailProblem()).toBeUndefined();
      vi.advanceTimersByTime(61 * 60_000);
      await policy.enforced();
      expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ reasonCode: 'EMAIL_DELIVERY_NOT_CONFIRMED' }), expect.any(String));
      execute.mockResolvedValue({ rows: [{ since: new Date() }] });
      vi.advanceTimersByTime(61_000);
      expect(await policy.enforced()).toBe(true);
      expect(error).not.toHaveBeenCalled();
      execute.mockRejectedValue(new Error('banco fora'));
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect(await policy.enforced()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    await expect(new SecondFactorPolicy(database, true).enforced()).rejects.toThrow('banco fora');
  });

  it('exigência ligada e API sem envio de e-mail: erro no registro ao iniciar e na saúde, com o nome do que falta e nunca o valor', async () => {
    const database = { health: async () => ({ status: 'connected' }), getClient: () => ({ execute: async () => ({ rows: [{ since }] }) }) } as unknown as DatabaseService;
    let since: Date | null = new Date();
    const start = async (values: Record<string, string>) => {
      const lines: string[] = [];
      const app = Fastify({ loggerInstance: pino({ level: 'info' }, { write: (line: string) => { lines.push(line); } }) as never });
      app.decorate('database', database as never);
      app.decorate('developerApiKeys', { setCreatorCheck: () => undefined } as never);
      await registerSecondFactorGatePlugin(app, { get: (key: string) => values[key] } as never);
      await app.ready();
      const health = await app.secondFactorPolicy.emailHealth();
      await app.close();
      return { health, errors: lines.map((line) => JSON.parse(line) as { level: number; event: string; reasonCode: string }).filter((line) => line.level === 50), text: lines.join('') };
    };
    const sender = { SMTP_FROM: 'DZ23 <qa@dz23.com.br>' };
    const broken = await start(sender);
    expect(broken.errors).toEqual([expect.objectContaining({ event: 'second_factor_api_without_email', reasonCode: 'EMAIL_PROVIDER_NOT_CONFIGURED' })]);
    expect(broken.health).toEqual({ status: 'error', reasonCode: 'EMAIL_PROVIDER_NOT_CONFIGURED' });
    const wrongSender = await start({ RESEND_API_KEY: 'segredo-que-nao-sai', SMTP_FROM: 'X <x@outro-dominio.test>' });
    expect(wrongSender.health).toEqual({ status: 'error', reasonCode: 'EMAIL_SENDER_NOT_ALLOWED' });
    expect(wrongSender.errors).toHaveLength(1);
    expect(wrongSender.text).not.toMatch(/segredo-que-nao-sai|outro-dominio/u);
    expect(await start({ ...sender, RESEND_API_KEY: 'x' })).toMatchObject({ errors: [], health: { status: 'ok', reasonCode: null } });
    since = null;
    expect(await start(sender)).toMatchObject({ errors: [], health: { status: 'not_configured' } });
  });

  it('a chave que confere a pessoa vale pelos dois fatores; senha, Google e mensagem de texto sozinhos não', () => {
    for (const marks of [['webauthn'], ['pwd', 'otp'], ['recovery'], ['hwk', 'pwd']]) expect([marks, provesSecondFactor(marks)]).toEqual([marks, true]);
    for (const marks of [[], ['pwd'], ['fed'], ['hwk'], ['pwd', 'fed'], ['sms'], ['pwd', 'sms'], ['email']]) expect([marks, provesSecondFactor(marks)]).toEqual([marks, false]);
  });

  it('em produção, sem banco não há resposta: quem chama recusa', async () => {
    const database = { health: async () => ({ status: 'disconnected' }) } as unknown as DatabaseService;
    await expect(new SecondFactorPolicy(database, true).stateOf('pessoa')).rejects.toThrow();
    await expect(new SecondFactorPolicy(database, false).stateOf('pessoa')).resolves.toMatchObject({ status: 'not_required' });
  });
});
