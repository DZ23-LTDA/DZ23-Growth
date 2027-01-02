import { describe, expect, it, vi } from 'vitest';

import { provesSecondFactor, SecondFactorPolicy, secondFactorAllowsUse, secondFactorStateFrom } from '../api/src/auth/second-factor-policy/second-factor-policy.service.js';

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
    const values: Record<string, string | undefined> = { RESEND_API_KEY: undefined, SMTP_FROM: 'DZ23 <qa@dz23.com.br>' };
    const policy = new SecondFactorPolicy(database, true, { get: (key: string) => values[key] } as never, { warn });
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
      execute.mockRejectedValue(new Error('banco fora'));
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect(await policy.enforced()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    await expect(new SecondFactorPolicy(database, true).enforced()).rejects.toThrow('banco fora');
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
