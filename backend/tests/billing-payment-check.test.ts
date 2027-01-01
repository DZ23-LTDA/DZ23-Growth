import { afterEach, describe, expect, it, vi } from 'vitest';

import { PAYMENT_CHECK_BATCH, runPaymentChecks } from '../api/src/billing/payments/payment-check.job.js';
import { validEnv } from './helpers/env.js';

const ligacao = vi.hoisted(() => ({ ordem: [] as string[], conferir: vi.fn(async () => { ligacao.ordem.push('conferiu'); return { companies: 1, reconciled: 0, failures: 0 }; }) }));
vi.mock('../api/src/recurring-contracts/billing.job.js', () => ({ postgresRecurringBillingJob: () => ({ run: async () => { ligacao.ordem.push('gerou'); return { companies: [] }; } }) }));
vi.mock('../api/src/database/index.js', async (original) => ({ ...await original<object>(), DatabaseService: class { getSchedulerClient() { return {}; } getClient() { return {}; } async shutdown() {} } }));
vi.mock('../api/src/billing/index.js', async (original) => ({ ...await original<object>(), workerPaymentCheck: () => ligacao.conferir, workerGenerationGate: () => ({}) }));

const empresa = (n: number) => ({ tenantId: 't', companyId: `c-${n}` });

describe('rotina que confere os pagamentos da assinatura', () => {
  it('confere cada empresa da lista; a falha de uma não para as outras, e todas vão para o fim da fila', async () => {
    const list = vi.fn(async () => [empresa(1), empresa(2), empresa(3)]);
    const falhou = vi.fn();
    const conferida = vi.fn(async () => {});
    const check = vi.fn(async ({ companyId }: { companyId: string }) => {
      if (companyId === 'c-2') throw new Error('fora do ar');
      return { reconciled: companyId === 'c-1', paymentStatus: 'paid' as const };
    });
    expect(await runPaymentChecks(list, check, falhou, conferida)).toEqual({ companies: 3, reconciled: 1, failures: 1 });
    expect(list).toHaveBeenCalledExactlyOnceWith(PAYMENT_CHECK_BATCH);
    expect(check).toHaveBeenCalledTimes(3);
    expect(falhou).toHaveBeenCalledExactlyOnceWith(empresa(2), expect.any(Error));
    expect(conferida.mock.calls).toEqual([[empresa(1), true], [empresa(2), false], [empresa(3), true]]);
  });

  it('sem conseguir marcar a vez de uma, segue para as outras', async () => {
    const check = vi.fn(async () => ({ reconciled: false, paymentStatus: 'paid' as const }));
    const falhou = vi.fn();
    await runPaymentChecks(async () => [empresa(1), empresa(2)], check, falhou, async () => { throw new Error('banco'); });
    expect([check.mock.calls.length, falhou.mock.calls.length]).toEqual([2, 2]);
  });
});

describe('a rotina ligada ao worker de contratos', () => {
  const argumentos = process.argv;
  afterEach(() => { process.argv = argumentos; vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); vi.resetModules(); ligacao.ordem.length = 0; });
  const ligar = async (...extras: string[]) => {
    for (const [nome, valor] of Object.entries(validEnv())) vi.stubEnv(nome, valor);
    process.argv = ['node', 'worker', ...extras];
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process, 'on').mockReturnValue(process);
    const saiu = vi.spyOn(process, 'exit').mockImplementation(((codigo?: number) => { throw new Error(`saiu ${codigo}`); }) as never);
    await import('../api/src/scheduler/recurring-contracts.main.js').catch((error: Error) => { if (!error.message.startsWith('saiu')) throw error; });
    return saiu.mock.calls.map(([codigo]) => codigo);
  };

  it('uma rodada: gera as cobranças, depois confere os pagamentos, e encerra', async () => {
    expect(await ligar('--once')).toEqual([0]);
    expect(ligacao.ordem).toEqual(['gerou', 'conferiu']);
  }, 60_000);

  it('no laço: confere ao começar e a cada volta', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await ligar('--interval-ms=60000');
    expect(ligacao.ordem).toEqual(['gerou', 'conferiu']);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => { expect(ligacao.ordem).toEqual(['gerou', 'conferiu', 'gerou', 'conferiu']); });
  }, 60_000);
});
