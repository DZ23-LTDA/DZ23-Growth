import { describe, expect, it, vi } from 'vitest';

import { financeWorkerHealthEntry } from '../api/src/integrations/health/providers/finance-worker.health.js';
import { PAYMENTS_RECONCILIATION_JOB, compareWithProvider, createPaymentsReconciliationJob } from '../api/src/payments/reconciliation/payments-reconciliation.job.js';
import { FINANCE_JOBS } from '../api/src/scheduler/finance-jobs.js';

import type { ChargeToAsk, PaymentsReconciliationRuntime, PaymentsSnapshot } from '../api/src/payments/reconciliation/payments-reconciliation.job.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/* A conferência diária dos pagamentos: pergunta ao provedor, lista a diferença e avisa; nunca dá baixa nem corrige. */
const charge = (extra: Partial<ChargeToAsk> = {}): ChargeToAsk => ({ id: 'c1', provider: 'parceiro_asaas', providerChargeId: 'p1', status: 'ativa', amountCents: 1_000, paidCents: null, refund: null, settled: false, unapplied: false, ...extra });
const ctx = { scope: { tenantId: 't', companyId: 'e' }, now: new Date('2026-12-30T12:00:00Z'), today: '2026-12-30', checkpoint: async () => undefined,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as FinanceJobContext;

function rotina(snapshot: Partial<PaymentsSnapshot>, respostas: Record<string, unknown> = {}, ligado: 'sim' | 'sem_credencial' | 'nenhum' = 'sim') {
  const gravados: unknown[] = [];
  const soltos: string[] = [];
  const runtime: PaymentsReconciliationRuntime = {
    snapshot: async () => ({ divergences: [], counts: {}, charges: [], ...snapshot }),
    providers: ligado === 'nenhum' ? null : { forCompany: async (_scope, key) => (ligado === 'sem_credencial' ? null : {
      // Só existe consulta: qualquer outra chamada ao provedor quebraria o teste.
      provider: { getCharge: async (id: string) => { if (!respostas[id]) throw new Error('fora do ar'); return respostas[id]; } } as never,
      release: async () => { soltos.push(key); },
    }) },
    record: async (_scope, event) => { gravados.push(event); },
  };
  return { job: createPaymentsReconciliationJob(() => runtime), gravados, soltos };
}

describe('conferência dos pagamentos', () => {
  it('toda combinação de situação nos dois lados: só a igualdade passa', () => {
    for (const here of ['ativa', 'paga'] as const) {
      for (const there of ['ativa', 'paga', 'cancelada', 'expirada'] as const) {
        const found = compareWithProvider(charge({ status: here, paidCents: here === 'paga' ? 1_000 : null }), { status: there, ...(there === 'paga' ? { paidCents: 1_000 } : {}) });
        expect(found?.kind ?? null, `${here} x ${there}`).toBe(here === 'paga' ? (there === 'paga' ? null : 'aqui_paga_provedor_nao') : there === 'paga' ? 'provedor_pago_aqui_aberta' : null);
      }
    }
    expect(compareWithProvider(charge({ status: 'paga', paidCents: 1_000 }), { status: 'paga', paidCents: 999 })).toMatchObject({ kind: 'valor_pago_diferente', expectedCents: 999, foundCents: 1_000 });
    expect(compareWithProvider(charge({ status: 'paga', paidCents: 1_000 }), { status: 'paga' })).toBeNull();
  });

  it('estorno registrado: cancelada no provedor bate, paga no provedor bate (parcial, ou provedor que não muda a situação), e o resto aparece', () => {
    const paga = { status: 'paga', paidCents: 1_000, settled: true } as const;
    for (const refund of ['pendente', 'resolvido'] as const) {
      for (const settled of [true, false]) {
        for (const there of ['ativa', 'paga', 'cancelada', 'expirada'] as const) {
          const kind = compareWithProvider(charge({ ...paga, refund, settled }), { status: there, ...(there === 'paga' ? { paidCents: 700 } : {}) })?.kind ?? null;
          const esperado = there === 'paga' ? null : there !== 'cancelada' ? 'aqui_paga_provedor_nao' : refund === 'resolvido' && settled ? 'estorno_sem_desfazer_baixa' : null;
          expect(kind, `${refund} baixa=${settled} ${there}`).toBe(esperado);
        }
      }
    }
    // O estorno de uma cobrança que aqui nunca foi paga não cala o pagamento que o provedor confirma.
    expect(compareWithProvider(charge({ refund: 'pendente' }), { status: 'paga', paidCents: 1_000 })).toMatchObject({ kind: 'provedor_pago_aqui_aberta' });
  });

  it('cobrança encerrada aqui e paga no provedor aparece, a menos que o dinheiro já esteja nos pagamentos sem título', () => {
    for (const status of ['cancelada', 'expirada', 'falhou'] as const) {
      expect(compareWithProvider(charge({ status }), { status: 'paga', paidCents: 900 })).toMatchObject({ kind: 'provedor_pago_aqui_encerrada', expectedCents: 900, foundCents: null });
      expect(compareWithProvider(charge({ status, unapplied: true }), { status: 'paga', paidCents: 900 })).toBeNull();
      expect(compareWithProvider(charge({ status }), { status: 'cancelada' })).toBeNull();
    }
  });

  it('a tarifa do provedor não é diferença: compara o bruto, nunca o líquido', () => {
    expect(compareWithProvider(charge({ status: 'paga', paidCents: 1_000, settled: true }), { status: 'paga', paidCents: 1_000, netCents: 970 } as never)).toBeNull();
  });

  it('sem provedor ligado, ou ligado sem credencial, a resposta é "não conferido"; sem cobrança a perguntar não há o que avisar', async () => {
    for (const ligado of ['nenhum', 'sem_credencial'] as const) {
      const { job, gravados } = rotina({ charges: [charge(), charge({ id: 'c2' })] }, {}, ligado);
      await expect(job.run(ctx), ligado).rejects.toMatchObject({ code: 'PAYMENTS_RECONCILIATION_INCOMPLETE', message: expect.stringContaining('2 cobrança(s) não foram conferidas') });
      expect(gravados).toEqual([]);
    }
    expect(await rotina({}, {}, 'nenhum').job.run(ctx)).toEqual({ processed: 0, failed: 0 });
  });

  it('diferença e cobrança sem resposta juntas: a mensagem e a trilha dizem as duas coisas', async () => {
    const { job, gravados } = rotina({ charges: [charge(), charge({ id: 'c2', providerChargeId: 'p2' })] }, { p1: { providerChargeId: 'p1', status: 'paga', paidCents: 1_000 } });
    await expect(job.run(ctx)).rejects.toMatchObject({ code: 'PAYMENTS_RECONCILIATION_DIVERGENT', message: expect.stringContaining('1 cobrança(s) não foram conferidas') });
    expect(gravados).toMatchObject([{ summary: expect.stringContaining('1 cobrança(s) não foram conferidas'), after: { unanswered: 1 } }]);
  });

  it('pagamento que o provedor confirma e aqui está aberto vira aviso na trilha e na saúde, sem corrigir', async () => {
    const { job, gravados, soltos } = rotina({ charges: [charge()] }, { p1: { providerChargeId: 'p1', status: 'paga', paidCents: 1_000 } });
    await expect(job.run(ctx)).rejects.toMatchObject({ code: 'PAYMENTS_RECONCILIATION_DIVERGENT' });
    expect(gravados).toMatchObject([{ action: 'payments.reconciliation.divergent', after: { counts: { provedor_pago_aqui_aberta: 1 }, items: [{ recordId: 'c1', expectedCents: 1_000 }] } }]);
    expect(soltos).toEqual(['parceiro_asaas']);
  });

  it('diferença do banco conta inteira mesmo com a lista cortada', async () => {
    const { job, gravados } = rotina({ divergences: [{ kind: 'paga_sem_razao', recordId: 'c9', expectedCents: 5, foundCents: 0 }], counts: { paga_sem_razao: 70 } });
    await expect(job.run(ctx)).rejects.toMatchObject({ code: 'PAYMENTS_RECONCILIATION_DIVERGENT' });
    expect(gravados).toMatchObject([{ summary: expect.stringContaining('70 diferença(s)') }]);
  });

  it('provedor fora do ar não passa por conferido; uma cobrança sem resposta não para as outras', async () => {
    const { job, gravados } = rotina({ charges: [charge(), charge({ id: 'c2', providerChargeId: 'p2' })] }, { p2: { providerChargeId: 'p2', status: 'ativa' } });
    await expect(job.run(ctx)).rejects.toMatchObject({ code: 'PAYMENTS_RECONCILIATION_INCOMPLETE', message: expect.stringContaining('1 cobrança') });
    expect(gravados).toEqual([]);
  });

  it('tudo igual: termina em paz e diz quantas conferiu', async () => {
    const { job, gravados } = rotina({ charges: [charge()] }, { p1: { providerChargeId: 'p1', status: 'ativa' } });
    expect(await job.run(ctx)).toEqual({ processed: 1, failed: 0 });
    expect(gravados).toEqual([]);
  });

  it('está no worker do financeiro, uma vez por dia, e acende a saúde na primeira falha', async () => {
    expect(FINANCE_JOBS.find((job) => job.name === PAYMENTS_RECONCILIATION_JOB)).toMatchObject({ oncePerBusinessDay: true, notBeforeHour: 6 });
    const linha = (job: string, consecutiveFailures: number) => ({ providerId: `worker:${job}`, consecutiveFailures, lastSuccessAt: null, checkedAt: null });
    const saude = async (...rows: unknown[]) => (await financeWorkerHealthEntry({ workerRows: async () => rows, workerJobs: FINANCE_JOBS.map((job) => job.name) } as never).check({ tenantId: 'saude-t', companyId: 'saude-e' } as never)).status;
    expect(await saude(linha('recorrencias', 2), linha(PAYMENTS_RECONCILIATION_JOB, 1))).toBe('degradado');
    expect(await saude(linha('recorrencias', 2), linha(PAYMENTS_RECONCILIATION_JOB, 0))).toBe('ok');
  });
});
