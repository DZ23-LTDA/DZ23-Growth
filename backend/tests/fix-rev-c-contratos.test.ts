import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryContractNotices, inMemoryAdjustmentLocks } from '../api/src/recurring-contracts/adjustment.service.js';
import { InMemoryBillingParties, InMemoryBillingRuns, RecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { InMemoryHandCharges } from '../api/src/recurring-contracts/hand-charge.js';
import { ContractsService, inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ContractBillingSaleInput } from '../api/src/recurring-contracts/billing.job.js';
import type { ContractsContext, ContractsServiceOptions, InMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import type { ContractInput, InMemoryContractsTransaction, RecurringContract } from '../api/src/recurring-contracts/index.js';

/*
 * FIX-REV-C item 2 (achado 1B-2): o contrato recorrente nunca para de cobrar em silêncio.
 *   - mudança de situação (encerrar, ativar, retomar) calculada sobre um contrato que o gerador já andou → 409, nada gravado;
 *   - contrato que JÁ está com a data parada numa competência cobrada: o gerador acerta a data sem cobrar de novo, avisa e segue;
 *   - contrato que não anda em nenhuma tentativa vira falha visível.
 * Concorrência real no Postgres em fix-rev-c-contratos.integration.test.ts.
 */
const scope = { tenantId: 'tenant-revc', companyId: 'empresa-revc' };
const OWNER = 'user-dona';
const at = (date: string): Date => new Date(`${date}T15:00:00.000Z`);

function setup() {
  const store: InMemoryContractsStore = inMemoryContractsStore();
  const sales: ContractBillingSaleInput[] = [];
  const notices = new InMemoryContractNotices();
  const runs = new InMemoryBillingRuns();
  const events: AuditEvent[] = [];
  const job = new RecurringBillingJob<InMemoryContractsTransaction>({
    store, locks: inMemoryAdjustmentLocks, notices, runs, parties: new InMemoryBillingParties(),
    sales: { createSale: async (_tx, _scope, input) => { sales.push(input); return { id: randomUUID(), number: sales.length, totalCents: input.amountCents }; } },
    indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }),
    handCharges: new InMemoryHandCharges(), companies: { list: async () => [scope] },
    lease: { run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }) },
    audit: async (event) => { events.push(event); },
  });
  return { store, sales, notices, runs, events, job };
}

async function contract(store: InMemoryContractsStore, overrides: Partial<ContractInput> = {}): Promise<RecurringContract> {
  return store.transaction(scope, (tx) => store.repository.create(tx, scope, {
    number: 1,
    partyId: '00000000-0000-4000-8000-0000000000a1',
    status: 'ativo',
    ownerId: OWNER,
    items: [{ itemId: '00000000-0000-4000-8000-0000000000b1', description: 'Plano mensal SINTETICO', quantity: '1', unitPriceCents: 100_000 }],
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore: 0, installmentsPerBilling: 1 },
    adjustment: null,
    nextBillingDate: '2027-01-10',
    activatedAt: '2027-01-01T12:00:00.000Z',
    ...overrides,
  }, OWNER));
}

/** Volta a data para a competência já cobrada: é como o defeito antigo deixava o contrato. */
const park = (store: InMemoryContractsStore, id: string, date: string) =>
  store.transaction(scope, (tx) => store.repository.update(tx, scope, id, { nextBillingDate: date }, OWNER));

const context: ContractsContext = { scope, actorId: OWNER, audit: async () => undefined, authorize: () => undefined };

function service(store: InMemoryContractsStore, today: string) {
  const unused = async (): Promise<never> => { throw new Error('não usado neste teste'); };
  const options: ContractsServiceOptions<InMemoryContractsTransaction> = {
    store, now: () => at(today),
    lookups: { parties: { get: unused }, catalog: { get: unused }, pricing: { getSalesperson: unused } },
    indexProjection: { latestAccumulated12m: async () => null },
  };
  return new ContractsService(options);
}

const codeOf = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => 'ok', (error: { statusCode?: number; code?: string }) => `${error.statusCode}:${error.code}`);

describe('FIX-REV-C 1B-2: mudança de situação sobre contrato que o gerador já andou', () => {
  it('encerrar com data futura enquanto o gerador cobra → 409, e a próxima data não volta', async () => {
    const { store, sales, job } = setup();
    const created = await contract(store);
    const read = store.repository.listBillings.bind(store.repository);
    let first = true;
    store.repository.listBillings = async (...args) => {
      const billings = await read(...args);
      if (first) { first = false; await job.run({ now: at('2027-01-10') }); }
      return billings;
    };
    expect(await codeOf(service(store, '2027-01-10').end(context, created.id, { date: '2027-12-31' }))).toBe('409:CONTRACT_CHANGED');
    expect(await store.repository.get(scope, created.id)).toMatchObject({ status: 'ativo', nextBillingDate: '2027-02-10', billing: { end: { mode: 'sem_fim' } } });

    // Tentando de novo, vale: o fim entra e as cobranças seguem.
    await service(store, '2027-01-10').end(context, created.id, { date: '2027-12-31' });
    await job.run({ now: at('2027-02-10') });
    expect(sales.map((sale) => sale.competence)).toEqual(['2027-01', '2027-02']);
  });
});

describe('FIX-REV-C 1B-2: contrato que já está com a data parada', () => {
  it('acerta a data sem cobrar de novo, avisa uma vez e cobra as competências que ficaram para trás', async () => {
    const { store, sales, job, notices, events, runs } = setup();
    const created = await contract(store);
    await job.run({ now: at('2027-01-10') });
    await park(store, created.id, '2027-01-10');

    const result = (await job.run({ now: at('2027-03-10') })).companies[0]!;
    expect(sales.map((sale) => sale.competence)).toEqual(['2027-01', '2027-02', '2027-03']);
    expect(result).toMatchObject({ generated: 2, failures: 0, errors: [{ contractId: created.id, competence: '2027-01', code: 'NEXT_BILLING_DATE_REPAIRED' }] });
    expect(runs.rows.at(-1)?.errors).toHaveLength(1);
    expect(await store.repository.get(scope, created.id)).toMatchObject({ status: 'ativo', billingsGenerated: 3, nextBillingDate: '2027-04-10' });
    expect(notices.notices).toEqual([expect.objectContaining({ kind: 'proxima_cobranca_acertada', competence: '2027-01', ownerId: OWNER, message: expect.stringContaining('10/02/2027') })]);
    expect(events.map((event) => event.action)).toContain('contract.billing.date_repair');

    await job.run({ now: at('2027-03-10') });
    expect(sales).toHaveLength(3);
    expect(notices.notices).toHaveLength(1);
  });

  it('n_vezes: a data parada não gasta uma vez a mais; se não há próxima data, encerra', async () => {
    const { store, sales, job } = setup();
    const created = await contract(store, { billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'n_vezes', count: 3 }, paymentMethod: 'pix', generateDaysBefore: 0, installmentsPerBilling: 1 } });
    await job.run({ now: at('2027-01-10') });
    await park(store, created.id, '2027-01-10');
    await job.run({ now: at('2027-06-10') });
    expect(sales.map((sale) => sale.competence)).toEqual(['2027-01', '2027-02', '2027-03']);
    expect(await store.repository.get(scope, created.id)).toMatchObject({ status: 'encerrado', billingsGenerated: 3, endedOn: '2027-03-10' });

    const last = setup();
    const short = await contract(last.store, { billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'ate_data', date: '2027-02-05' }, paymentMethod: 'pix', generateDaysBefore: 0, installmentsPerBilling: 1 }, billingsGenerated: 1 });
    await last.store.transaction(scope, (tx) => last.store.repository.insertBillingOnce(tx, scope, { contractId: short.id, competence: '2027-01', dueDate: '2027-01-10', amountCents: 100_000 }, OWNER));
    const ended = (await last.job.run({ now: at('2027-01-11') })).companies[0]!;
    expect(ended).toMatchObject({ generated: 0, ended: 1, failures: 0 });
    expect(last.sales).toEqual([]);
    expect((await last.store.repository.get(scope, short.id))?.status).toBe('encerrado');
  });

  it('FIX-AUD-W8: competência com cobrança cancelada não é cobrada de novo nem pulada: fica parada, com falha visível, até uma pessoa decidir', async () => {
    const { store, sales, job, notices, events, runs } = setup();
    const created = await contract(store);
    await job.run({ now: at('2027-01-10') });
    const [billing] = await store.repository.listBillings(scope, created.id);
    await store.transaction(scope, (tx) => store.repository.updateBilling(tx, scope, billing!.id, { status: 'cancelada' }, OWNER));
    await park(store, created.id, '2027-01-10');
    for (const day of ['2027-01-11', '2027-01-12']) {
      const result = (await job.run({ now: at(day) })).companies[0]!;
      expect(result).toMatchObject({ generated: 0, ended: 0, failures: 1, errors: [{ contractId: created.id, competence: '2027-01', code: 'BILLING_COMPETENCE_CANCELLED' }] });
      expect(runs.rows.at(-1)).toMatchObject({ failures: 1 });
    }
    expect(sales).toHaveLength(1);
    expect(await store.repository.get(scope, created.id)).toMatchObject({ status: 'ativo', nextBillingDate: '2027-01-10', billingsGenerated: 1 });
    // Um aviso só, que diz o motivo e a saída que funciona (não promete que o gerador resolve sozinho).
    expect(notices.notices).toEqual([expect.objectContaining({ kind: 'cobranca_falhou', code: 'BILLING_COMPETENCE_CANCELLED', competence: '2027-01', ownerId: OWNER, message: expect.stringContaining('está cancelada') })]);
    expect(notices.notices[0]!.message).toContain('suspenda e retome');
    expect(notices.notices[0]!.message).not.toContain('tenta de novo');
    expect(events.map((event) => event.action)).toContain('contract.billing.fail');
    expect(events.map((event) => event.action)).not.toContain('contract.billing.date_repair');

    // A saída do aviso: suspender e retomar depois do vencimento volta a cobrar no mês seguinte.
    const people = service(store, '2027-01-12');
    await people.suspend(context, created.id);
    await people.resume(context, created.id);
    await job.run({ now: at('2027-02-10') });
    expect(sales.map((sale) => sale.competence)).toEqual(['2027-01', '2027-02']);
  });

  it('contrato que muda em toda tentativa vira falha com aviso, nunca silêncio', async () => {
    const { store, sales, job, notices } = setup();
    const created = await contract(store);
    const read = store.repository.get.bind(store.repository);
    store.repository.get = async (...args) => {
      const seen = await read(...args);
      await park(store, created.id, '2027-01-10');
      return seen;
    };
    const result = (await job.run({ now: at('2027-01-10') })).companies[0]!;
    expect(sales).toEqual([]);
    expect(result).toMatchObject({ generated: 0, failures: 1, errors: [{ contractId: created.id, competence: '2027-01', code: 'BILLING_CONTRACT_BUSY' }] });
    expect(notices.notices).toEqual([expect.objectContaining({ kind: 'cobranca_falhou', code: 'BILLING_CONTRACT_BUSY' })]);
  });
});
