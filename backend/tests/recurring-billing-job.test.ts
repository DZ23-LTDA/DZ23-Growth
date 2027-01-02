import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  ContractAdjustmentService,
  InMemoryContractNotices,
  inMemoryAdjustmentLocks,
} from '../api/src/recurring-contracts/adjustment.service.js';
import {
  InMemoryBillingParties,
  InMemoryBillingRuns,
  RecurringBillingJob,
} from '../api/src/recurring-contracts/billing.job.js';
import { InMemoryHandCharges } from '../api/src/recurring-contracts/hand-charge.js';
import { inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type {
  BillingIndexRates,
  BillingLease,
  ContractBillingSaleInput,
  ContractBillingSalePort,
} from '../api/src/recurring-contracts/billing.job.js';
import type { ContractsContext, InMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import type { ContractAdjustment, ContractInput, InMemoryContractsTransaction, RecurringContract } from '../api/src/recurring-contracts/index.js';

/*
 * F2-D4: gerador de cobranças recorrentes (RecurringBillingJob) sobre o repositório em memória, com
 * porta de venda falsa que registra a venda e o título. Postgres real (duas execuções simultâneas,
 * RLS, FK da cobrança para a venda) em recurring-billing.integration.test.ts.
 *
 *   - contrato mensal gera exatamente 1 venda e 1 título por competência (repetir não duplica;
 *     atrasado gera as competências vencidas, uma a uma);
 *   - `n_vezes: 2` encerra depois da 2ª;
 *   - reajuste proposto 15 dias antes (da data de geração) e aplicado na competência;
 *   - recusado → valor antigo; índice ausente → `adiado`, valor antigo, aviso, e reavalia na seguinte;
 *   - falha ao criar a venda desfaz a linha de cobrança (nenhuma competência "fantasma");
 *   - lease de outra instância → a empresa é pulada.
 */
const scope = { tenantId: 'tenant-d4', companyId: 'empresa-d4' };
const PARTY = '00000000-0000-4000-8000-0000000000a1';
const ITEM = '00000000-0000-4000-8000-0000000000b1';
const OWNER = 'user-dona';

type SaleRecord = ContractBillingSaleInput & { id: string; number: number };

class FakeSales implements ContractBillingSalePort<InMemoryContractsTransaction> {
  readonly sales: SaleRecord[] = [];
  readonly receivables: Array<{ saleId: string; dueDate: string; amountCents: number }> = [];
  failNext: Error | undefined;

  async createSale(_tx: InMemoryContractsTransaction, _scope: typeof scope, input: ContractBillingSaleInput) {
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    const sale = { ...input, id: randomUUID(), number: this.sales.length + 1 };
    this.sales.push(sale);
    this.receivables.push({ saleId: sale.id, dueDate: input.dueDate, amountCents: input.amountCents });
    return { id: sale.id, number: sale.number, totalCents: input.amountCents };
  }
}

/** Caixa de avisos que falha nos tipos informados (simula RLS/constraint/schema fora do ar). */
class FailingNotices extends InMemoryContractNotices {
  constructor(private readonly failing: readonly string[]) { super(); }

  override async notify(tx: unknown, at: typeof scope, notice: Parameters<InMemoryContractNotices['notify']>[2]): Promise<boolean> {
    if (this.failing.includes(notice.kind)) throw Object.assign(new Error('caixa de tarefas fora do ar'), { code: 'TASKS_DOWN' });
    return super.notify(tx, at, notice);
  }
}

class FakeIndexRates implements BillingIndexRates {
  readonly asked: string[] = [];
  constructor(public answer: (ending: string) => { percent: string; months: string[] } | { missing: string[] }) {}
  async accumulated12m(_index: 'ipca' | 'igpm' | 'inpc', ending: string) {
    this.asked.push(ending);
    return this.answer(ending);
  }
}

const alwaysLease: BillingLease = {
  run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }),
};

function setup(options: { index?: FakeIndexRates; lease?: BillingLease; notices?: InMemoryContractNotices } = {}) {
  const store: InMemoryContractsStore = inMemoryContractsStore();
  const sales = new FakeSales();
  const notices = options.notices ?? new InMemoryContractNotices();
  const runs = new InMemoryBillingRuns();
  const parties = new InMemoryBillingParties();
  const events: Array<{ event: AuditEvent; inTransaction: boolean }> = [];
  const index = options.index ?? new FakeIndexRates(() => ({ missing: ['2027-11'] }));
  const job = new RecurringBillingJob<InMemoryContractsTransaction>({
    store,
    locks: inMemoryAdjustmentLocks,
    sales,
    notices,
    runs,
    parties,
    indexRates: () => index,
    handCharges: new InMemoryHandCharges(), companies: { list: async () => [scope] },
    lease: options.lease ?? alwaysLease,
    audit: async (event, transaction) => { events.push({ event, inTransaction: transaction !== undefined }); },
  });
  const adjustments = new ContractAdjustmentService<InMemoryContractsTransaction>({ store, locks: inMemoryAdjustmentLocks });
  return { store, sales, notices, runs, parties, events, index, job, adjustments };
}

let number = 0;
async function contract(store: InMemoryContractsStore, overrides: Partial<ContractInput> = {}): Promise<RecurringContract> {
  number += 1;
  return store.transaction(scope, (tx) => store.repository.create(tx, scope, {
    number,
    partyId: PARTY,
    status: 'ativo',
    ownerId: OWNER,
    items: [{ itemId: ITEM, description: 'Plano mensal', quantity: '1', unitPriceCents: 100_000 }],
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore: 0, installmentsPerBilling: 1 },
    adjustment: null,
    nextBillingDate: '2027-01-10',
    activatedAt: '2027-01-01T12:00:00.000Z',
    ...overrides,
  }, OWNER));
}

/** Meio-dia em Brasília (15h UTC) do dia informado. */
function at(date: string): Date {
  return new Date(`${date}T15:00:00.000Z`);
}

/** Contrato que já cobrou 11 meses e chega ao aniversário (competência 2028-01). */
function anniversary(adjustment: ContractAdjustment): Partial<ContractInput> {
  return { adjustment, billingsGenerated: 11, nextBillingDate: '2028-01-10' };
}

function context(actorId = OWNER): ContractsContext & { events: AuditEvent[] } {
  const events: AuditEvent[] = [];
  return {
    scope, actorId, events,
    audit: async (event) => { events.push(event); },
    authorize: () => undefined,
  };
}

describe('F2-D4: gerador de cobranças recorrentes', () => {
  it('contrato mensal gera exatamente 1 venda e 1 título por competência; repetir não duplica', async () => {
    const { store, sales, job, runs, events } = setup();
    const created = await contract(store);

    const first = await job.run({ now: at('2027-01-10') });
    expect(first.companies).toEqual([expect.objectContaining({ ...scope, acquired: true, generated: 1, failures: 0 })]);
    await job.run({ now: at('2027-01-10') });
    expect(sales.sales.map((sale) => [sale.competence, sale.dueDate, sale.amountCents])).toEqual([['2027-01', '2027-01-10', 100_000]]);
    expect(sales.receivables).toHaveLength(1);

    const billings = await store.repository.listBillings(scope, created.id);
    expect(billings).toEqual([expect.objectContaining({ competence: '2027-01', dueDate: '2027-01-10', amountCents: 100_000, salesDocumentId: sales.sales[0]!.id, status: 'gerada' })]);
    const after = await store.repository.get(scope, created.id);
    expect(after).toMatchObject({ status: 'ativo', billingsGenerated: 1, nextBillingDate: '2027-02-10' });
    expect(sales.sales[0]).toMatchObject({ idempotencyKey: `contrato:${created.id}:2027-01`, issueDate: '2027-01-10' });

    await job.run({ now: at('2027-02-10') });
    expect(sales.sales.map((sale) => sale.competence)).toEqual(['2027-01', '2027-02']);
    expect(sales.receivables).toHaveLength(2);
    expect(events.filter((entry) => entry.event.action === 'contract.billing.generate')).toHaveLength(2);
    expect(events.every((entry) => entry.event.actorId === 'system:contratos' && entry.event.actorKind === 'system')).toBe(true);
    expect(runs.rows).toHaveLength(3);
    expect(runs.rows[0]).toMatchObject({ status: 'concluida', billingsGenerated: 1, failures: 0 });
  });

  it('atrasado: gera as competências vencidas uma a uma; com antecedência, gera antes do vencimento', async () => {
    const { store, sales, job } = setup();
    await contract(store);
    const early = await contract(store, { billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 } });

    await job.run({ now: at('2027-03-05') });
    const byContract = (id: string) => sales.sales.filter((sale) => sale.contract.id === id).map((sale) => sale.competence);
    expect(byContract(early.id)).toEqual(['2027-01', '2027-02', '2027-03']);
    expect(sales.sales.filter((sale) => sale.contract.id !== early.id).map((sale) => sale.competence)).toEqual(['2027-01', '2027-02']);
  });

  it('n_vezes: 2 encerra o contrato depois da 2ª cobrança', async () => {
    const { store, sales, job, events } = setup();
    const created = await contract(store, { billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'n_vezes', count: 2 }, paymentMethod: 'pix', generateDaysBefore: 0, installmentsPerBilling: 1 } });
    await job.run({ now: at('2027-01-10') });
    expect((await store.repository.get(scope, created.id))?.status).toBe('ativo');
    await job.run({ now: at('2027-02-10') });
    const ended = await store.repository.get(scope, created.id);
    expect(ended).toMatchObject({ status: 'encerrado', billingsGenerated: 2, endedOn: '2027-02-10' });
    expect(ended?.nextBillingDate).toBeUndefined();
    await job.run({ now: at('2027-06-10') });
    expect(sales.sales.map((sale) => sale.competence)).toEqual(['2027-01', '2027-02']);
    expect(events.map((entry) => entry.event.action)).toContain('contract.end');
  });

  it('contrato suspenso não gera cobrança', async () => {
    const { store, sales, job } = setup();
    await contract(store, { status: 'suspenso', suspendedAt: '2027-01-05T12:00:00.000Z' });
    await job.run({ now: at('2027-03-10') });
    expect(sales.sales).toEqual([]);
  });

  it('reajuste fixo: proposto 15 dias antes da geração (com aviso) e aplicado na competência', async () => {
    const { store, sales, job, notices } = setup();
    const created = await contract(store, anniversary({ mode: 'percentual_fixo', percentBp: 1000, month: 1 }));

    await job.run({ now: at('2027-12-25') });
    expect(await store.repository.listAdjustments(scope, created.id)).toEqual([]);

    const proposal = await job.run({ now: at('2027-12-26') });
    expect(proposal.companies[0]).toMatchObject({ proposed: 1, generated: 0 });
    const [proposed] = await store.repository.listAdjustments(scope, created.id);
    expect(proposed).toMatchObject({ competence: '2028-01', mode: 'percentual_fixo', status: 'proposto', accumulatedPercent: '10.000000', beforeCents: 100_000, afterCents: 110_000 });
    expect(proposed?.notifiedAt).toBeDefined();
    expect(notices.notices).toEqual([expect.objectContaining({ kind: 'reajuste_proposto', contractId: created.id, competence: '2028-01', ownerId: OWNER })]);
    await job.run({ now: at('2027-12-27') });
    expect(notices.notices).toHaveLength(1);

    await job.run({ now: at('2028-01-10') });
    expect(sales.sales.map((sale) => [sale.competence, sale.amountCents])).toEqual([['2028-01', 110_000]]);
    const [applied] = await store.repository.listAdjustments(scope, created.id);
    expect(applied).toMatchObject({ status: 'aplicado', afterCents: 110_000, decidedBy: 'system:contratos' });
    const after = await store.repository.get(scope, created.id);
    expect(after?.items[0]?.unitPriceCents).toBe(110_000);

    await job.run({ now: at('2028-02-10') });
    expect(sales.sales.map((sale) => sale.amountCents)).toEqual([110_000, 110_000]);
  });

  it('reajuste por índice: acumulado dos 12 meses que terminam 2 meses antes da competência', async () => {
    const index = new FakeIndexRates((ending) => (ending === '2027-11' ? { percent: '4.832100', months: [] } : { missing: [ending] }));
    const { store, sales, job } = setup({ index });
    const created = await contract(store, anniversary({ mode: 'indice', index: 'ipca', month: 1 }));
    await job.run({ now: at('2027-12-26') });
    expect(index.asked).toContain('2027-11');
    expect((await store.repository.listAdjustments(scope, created.id))[0]).toMatchObject({ status: 'proposto', index: 'ipca', accumulatedPercent: '4.832100', afterCents: 104_832 });
    await job.run({ now: at('2028-01-10') });
    expect(sales.sales.map((sale) => sale.amountCents)).toEqual([104_832]);
  });

  it('reajuste recusado → cobra o valor antigo', async () => {
    const { store, sales, job, adjustments } = setup();
    const created = await contract(store, anniversary({ mode: 'percentual_fixo', percentBp: 500, month: 1 }));
    await job.run({ now: at('2027-12-26') });
    const [proposed] = await store.repository.listAdjustments(scope, created.id);
    await adjustments.reject(context(), created.id, proposed!.id);
    await job.run({ now: at('2028-01-10') });
    expect(sales.sales.map((sale) => sale.amountCents)).toEqual([100_000]);
    expect((await store.repository.listAdjustments(scope, created.id))[0]).toMatchObject({ status: 'recusado', decidedBy: OWNER });
    expect((await store.repository.get(scope, created.id))?.items[0]?.unitPriceCents).toBe(100_000);
  });

  it('índice ausente → adiado, cobra o valor antigo, avisa, e reavalia na competência seguinte', async () => {
    const published = new Set<string>();
    const index = new FakeIndexRates((ending) => (published.has(ending) ? { percent: '1.000000', months: [] } : { missing: [ending] }));
    const { store, sales, job, notices } = setup({ index });
    const created = await contract(store, anniversary({ mode: 'indice', index: 'igpm', month: 1 }));

    await job.run({ now: at('2027-12-26') });
    expect(await store.repository.listAdjustments(scope, created.id)).toEqual([]);
    const generation = await job.run({ now: at('2028-01-10') });
    expect(generation.companies[0]).toMatchObject({ generated: 1, deferred: 1 });
    expect(sales.sales.map((sale) => sale.amountCents)).toEqual([100_000]);
    const [deferred] = await store.repository.listAdjustments(scope, created.id);
    expect(deferred).toMatchObject({ competence: '2028-01', status: 'adiado', beforeCents: 100_000 });
    expect(deferred?.accumulatedPercent).toBeUndefined();
    const notice = notices.notices.find((entry) => entry.kind === 'reajuste_adiado');
    expect(notice?.message).toContain('Reajuste adiado: índice de novembro/2027 ainda não publicado');

    published.add('2027-12');
    await job.run({ now: at('2028-01-26') });
    const records = await store.repository.listAdjustments(scope, created.id);
    expect(records.map((record) => [record.competence, record.status])).toEqual([['2028-01', 'adiado'], ['2028-02', 'proposto']]);
    await job.run({ now: at('2028-02-10') });
    expect(sales.sales.map((sale) => sale.amountCents)).toEqual([100_000, 101_000]);
    // Depois de aplicado, nada mais fica pendente: março cobra o novo valor sem nova proposta.
    await job.run({ now: at('2028-03-10') });
    expect(sales.sales.map((sale) => sale.amountCents)).toEqual([100_000, 101_000, 101_000]);
    expect((await store.repository.listAdjustments(scope, created.id))).toHaveLength(2);
  });

  it('proposta fora do prazo de aviso não é aplicada sem os 15 dias: adia e propõe na seguinte', async () => {
    const { store, sales, job } = setup();
    const created = await contract(store, anniversary({ mode: 'percentual_fixo', percentBp: 1000, month: 1 }));
    // Primeira execução já no dia da geração: não houve aviso de 15 dias.
    await job.run({ now: at('2028-01-10') });
    expect(sales.sales.map((sale) => sale.amountCents)).toEqual([100_000]);
    expect((await store.repository.listAdjustments(scope, created.id))[0]).toMatchObject({ status: 'adiado' });
    await job.run({ now: at('2028-01-26') });
    await job.run({ now: at('2028-02-10') });
    expect(sales.sales.map((sale) => sale.amountCents)).toEqual([100_000, 110_000]);
  });

  describe('J2-D18: a lista de reajustes diz o motivo do adiamento num campo próprio (não só no texto livre)', () => {
    const reasons = async (adjustments: ReturnType<typeof setup>['adjustments'], id: string) =>
      (await adjustments.list(context(), id)).map((record) => [record.status, record.deferReason]);

    it('índice ainda não publicado', async () => {
      const { store, job, adjustments } = setup();
      const created = await contract(store, anniversary({ mode: 'indice', index: 'igpm', month: 1 }));
      await job.run({ now: at('2028-01-10') });
      expect(await reasons(adjustments, created.id)).toEqual([['adiado', 'indice_nao_publicado']]);
    });

    it('sem aviso nenhum a tempo: percentual fixo e índice já publicado', async () => {
      const { store, job, adjustments } = setup({ index: new FakeIndexRates(() => ({ percent: '4.000000', months: [] })) });
      const fixed = await contract(store, anniversary({ mode: 'percentual_fixo', percentBp: 1000, month: 1 }));
      const indexed = await contract(store, anniversary({ mode: 'indice', index: 'ipca', month: 1 }));
      await job.run({ now: at('2028-01-10') });
      expect(await reasons(adjustments, fixed.id)).toEqual([['adiado', 'aviso_curto']]);
      expect(await reasons(adjustments, indexed.id)).toEqual([['adiado', 'aviso_curto']]);
    });

    it('proposta avisada com menos de 15 dias (o caso da J2)', async () => {
      const { store, job, adjustments, sales } = setup({ index: new FakeIndexRates(() => ({ percent: '4.832100', months: [] })) });
      const created = await contract(store, anniversary({ mode: 'indice', index: 'ipca', month: 1 }));
      await job.run({ now: at('2028-01-02') });
      expect(await reasons(adjustments, created.id)).toEqual([['proposto', undefined]]);
      await job.run({ now: at('2028-01-10') });
      expect(sales.sales.map((sale) => sale.amountCents)).toEqual([100_000]);
      const [record] = await adjustments.list(context(), created.id);
      expect(record).toMatchObject({ status: 'adiado', deferReason: 'aviso_curto', accumulatedPercent: '4.832100', note: 'Aviso dado com menos de 15 dias da geração: reajuste adiado para a competência seguinte' });
    });

    it('adiado sem motivo conhecido (texto antigo): o campo não vem, em vez de chutar', async () => {
      const { store, adjustments } = setup();
      const created = await contract(store, anniversary({ mode: 'indice', index: 'ipca', month: 1 }));
      await store.transaction(scope, (tx) => store.repository.insertAdjustmentOnce(tx, scope, {
        contractId: created.id, competence: '2028-01', mode: 'indice', index: 'ipca', beforeCents: 100_000, status: 'adiado', note: 'Reajuste adiado para a competência seguinte',
      }, OWNER));
      const [record] = await adjustments.list(context(), created.id);
      expect(record).not.toHaveProperty('deferReason');
    });
  });

  it('falha ao criar a venda desfaz a linha de cobrança (nenhuma competência fantasma) e avisa uma vez', async () => {
    const { store, sales, job, notices, runs } = setup();
    const created = await contract(store);
    sales.failNext = new Error('financeiro fora do ar');
    const failed = await job.run({ now: at('2027-01-10') });
    expect(failed.companies[0]).toMatchObject({ generated: 0, failures: 1 });
    expect(failed.companies[0]?.errors).toEqual([{ contractId: created.id, competence: '2027-01', code: 'BILLING_FAILED' }]);
    expect(await store.repository.listBillings(scope, created.id)).toEqual([]);
    expect(await store.repository.get(scope, created.id)).toMatchObject({ billingsGenerated: 0, nextBillingDate: '2027-01-10' });
    expect(notices.notices.filter((entry) => entry.kind === 'cobranca_falhou')).toHaveLength(1);
    expect(runs.rows.at(-1)).toMatchObject({ status: 'falhou', failures: 1 });

    await job.run({ now: at('2027-01-10') });
    expect(sales.sales.map((sale) => sale.competence)).toEqual(['2027-01']);
    expect(await store.repository.listBillings(scope, created.id)).toHaveLength(1);
  });

  it('FIX9: falha ao gravar o aviso de reajuste adiado não desfaz a cobrança, a venda nem o reajuste; o erro fica no registro', async () => {
    const notices = new FailingNotices(['reajuste_adiado']);
    const { store, sales, job, runs, events } = setup({ notices });
    const created = await contract(store, anniversary({ mode: 'indice', index: 'igpm', month: 1 }));
    const generation = await job.run({ now: at('2028-01-10') });
    expect(generation.companies[0]).toMatchObject({ generated: 1, deferred: 1, failures: 0 });
    expect(generation.companies[0]?.errors).toEqual([{ contractId: created.id, competence: '2028-01', code: 'NOTICE_FAILED' }]);
    expect(sales.sales.map((sale) => sale.amountCents)).toEqual([100_000]);
    expect(await store.repository.listBillings(scope, created.id)).toHaveLength(1);
    expect(await store.repository.get(scope, created.id)).toMatchObject({ billingsGenerated: 12, nextBillingDate: '2028-02-10' });
    expect((await store.repository.listAdjustments(scope, created.id))[0]).toMatchObject({ competence: '2028-01', status: 'adiado' });
    expect(events.map((entry) => entry.event.action)).toEqual(expect.arrayContaining(['contract.adjustment.defer', 'contract.billing.generate']));
    expect(runs.rows.at(-1)).toMatchObject({ status: 'concluida', billingsGenerated: 1, errors: [{ contractId: created.id, competence: '2028-01', code: 'NOTICE_FAILED' }] });
  });

  it('FIX9: falha ao gravar o aviso de cobrança não gerada fica no registro (não some em silêncio)', async () => {
    const notices = new FailingNotices(['cobranca_falhou']);
    const { store, sales, job, runs } = setup({ notices });
    const created = await contract(store);
    sales.failNext = new Error('financeiro fora do ar');
    const failed = await job.run({ now: at('2027-01-10') });
    expect(failed.companies[0]?.errors).toEqual([
      { contractId: created.id, competence: '2027-01', code: 'BILLING_FAILED' },
      { contractId: created.id, competence: '2027-01', code: 'NOTICE_FAILED' },
    ]);
    expect(runs.rows.at(-1)).toMatchObject({ status: 'falhou', failures: 1 });
  });

  it('FIX9: erro ao ler um contrato não derruba os outros da empresa e a execução é registrada', async () => {
    const { store, sales, job, runs } = setup();
    const broken = await contract(store);
    const healthy = await contract(store);
    const original = store.repository.get.bind(store.repository);
    store.repository.get = async (...args: Parameters<typeof original>) => {
      const [, id] = args;
      if (id === broken.id) throw Object.assign(new Error('linha corrompida'), { code: 'CONTRACT_READ_FAILED' });
      return original(...args);
    };
    const result = await job.run({ now: at('2027-01-10') });
    expect(result.companies[0]).toMatchObject({ contracts: 2, generated: 1, failures: 1 });
    expect(result.companies[0]?.errors).toEqual([{ contractId: broken.id, code: 'CONTRACT_READ_FAILED' }]);
    expect(sales.sales.map((sale) => sale.contract.id)).toEqual([healthy.id]);
    expect(runs.rows.at(-1)).toMatchObject({ status: 'parcial', contractsSeen: 2, billingsGenerated: 1, failures: 1 });
  });

  it('FIX12: pessoa do contrato anonimizada (LGPD) → não gera cobrança nem venda, registra a falha do contrato e avisa uma vez', async () => {
    const { store, sales, job, notices, runs, parties, events } = setup();
    const created = await contract(store);
    const other = await contract(store, { partyId: '00000000-0000-4000-8000-0000000000a2' });
    parties.anonymized.add(`${scope.tenantId}:${scope.companyId}:${PARTY}`);

    const result = await job.run({ now: at('2027-01-10') });
    expect(result.companies[0]).toMatchObject({ contracts: 2, generated: 1, failures: 1 });
    expect(result.companies[0]?.errors).toEqual([{ contractId: created.id, competence: '2027-01', code: 'PARTY_ANONYMIZED' }]);
    expect(sales.sales.map((sale) => sale.contract.id)).toEqual([other.id]);
    expect(await store.repository.listBillings(scope, created.id)).toEqual([]);
    expect(await store.repository.get(scope, created.id)).toMatchObject({ status: 'ativo', billingsGenerated: 0, nextBillingDate: '2027-01-10' });
    const failure = notices.notices.filter((entry) => entry.kind === 'cobranca_falhou');
    expect(failure).toHaveLength(1);
    expect(failure[0]).toMatchObject({ contractId: created.id, code: 'PARTY_ANONYMIZED' });
    expect(failure[0]?.message).toMatch(/anonimizad/u);
    expect(events.map((entry) => entry.event.action)).toContain('contract.billing.fail');
    expect(runs.rows.at(-1)).toMatchObject({ status: 'parcial', failures: 1, errors: [{ contractId: created.id, competence: '2027-01', code: 'PARTY_ANONYMIZED' }] });

    // De novo no dia seguinte: continua sem cobrar e não repete o aviso.
    await job.run({ now: at('2027-01-11') });
    expect(sales.sales.map((sale) => sale.contract.id)).toEqual([other.id]);
    expect(notices.notices.filter((entry) => entry.kind === 'cobranca_falhou')).toHaveLength(1);
  });

  it('lease de outra instância: a empresa é pulada', async () => {
    const busy: BillingLease = { run: async () => ({ acquired: false }) };
    const { store, sales, job, runs } = setup({ lease: busy });
    await contract(store);
    const result = await job.run({ now: at('2027-01-10') });
    expect(result.companies).toEqual([expect.objectContaining({ ...scope, acquired: false })]);
    expect(sales.sales).toEqual([]);
    expect(runs.rows).toEqual([]);
  });

  it('empresa informada roda só ela (sem listar as empresas com cobrança)', async () => {
    const { store, sales, job } = setup();
    await contract(store);
    const other = await job.run({ now: at('2027-01-10'), tenantId: scope.tenantId, companyId: 'outra-empresa' });
    expect(other.companies).toEqual([expect.objectContaining({ tenantId: scope.tenantId, companyId: 'outra-empresa', generated: 0 })]);
    expect(sales.sales).toEqual([]);
  });
});
