import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryContractNotices, inMemoryAdjustmentLocks } from '../api/src/recurring-contracts/adjustment.service.js';
import {
  InMemoryBillingMandates,
  InMemoryBillingParties,
  InMemoryBillingRuns,
  RecurringBillingJob,
} from '../api/src/recurring-contracts/billing.job.js';
import { InMemoryHandCharges } from '../api/src/recurring-contracts/hand-charge.js';
import { inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import { PIX_AUTOMATICO_MANDATE_LEAD_DAYS } from '../api/src/recurring-contracts/contracts.types.js';
import { PIX_AUTOMATICO_WINDOW_MAX_DAYS } from '../api/src/payments/mandates/mandate-charges.job.js';

import type { BillingLease, BillingMandateSource, ContractBillingSaleInput, ContractBillingSalePort } from '../api/src/recurring-contracts/billing.job.js';
import type { InMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import type { ContractInput, InMemoryContractsTransaction, RecurringContract } from '../api/src/recurring-contracts/index.js';

/*
 * F3-FIX15 (achado A1 do F3-J2): contrato com mandato Pix Automático ATIVO gera o título de cada competência com
 * pelo menos 10 dias de antecedência (antecedência efetiva = max(generateDaysBefore, 10)), para a parcela cair na
 * janela do job `pix-automatico-agendamento` (vencimento entre hoje + 2 e hoje + 10). Só muda QUANDO o título é
 * criado: competência, vencimento e valor iguais. Sem mandato ativo (nunca teve, ou revogado), nada muda.
 */
const scope = { tenantId: 'tenant-fix15', companyId: 'empresa-fix15' };
const PARTY = '00000000-0000-4000-8000-0000000015a1';
const ITEM = '00000000-0000-4000-8000-0000000015b1';
const OWNER = 'user-dona';

type SaleRecord = ContractBillingSaleInput & { id: string };

class FakeSales implements ContractBillingSalePort<InMemoryContractsTransaction> {
  readonly sales: SaleRecord[] = [];

  async createSale(_tx: InMemoryContractsTransaction, _scope: typeof scope, input: ContractBillingSaleInput) {
    const sale = { ...input, id: randomUUID() };
    this.sales.push(sale);
    return { id: sale.id, number: this.sales.length, totalCents: input.amountCents };
  }
}

const alwaysLease: BillingLease = {
  run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }),
};

function setup(mandates: BillingMandateSource<InMemoryContractsTransaction> = new InMemoryBillingMandates()) {
  const store: InMemoryContractsStore = inMemoryContractsStore();
  const sales = new FakeSales();
  const runs = new InMemoryBillingRuns();
  const notices = new InMemoryContractNotices();
  const job = new RecurringBillingJob<InMemoryContractsTransaction>({
    store,
    locks: inMemoryAdjustmentLocks,
    sales,
    notices,
    runs,
    parties: new InMemoryBillingParties(),
    mandates,
    indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }),
    handCharges: new InMemoryHandCharges(), companies: { list: async () => [scope] },
    lease: alwaysLease,
    audit: async () => undefined,
  });
  return { store, sales, runs, notices, job };
}

let number = 0;
async function contract(store: InMemoryContractsStore, overrides: Partial<ContractInput> = {}, generateDaysBefore = 0): Promise<RecurringContract> {
  number += 1;
  return store.transaction(scope, (tx) => store.repository.create(tx, scope, {
    number,
    partyId: PARTY,
    status: 'ativo',
    ownerId: OWNER,
    items: [{ itemId: ITEM, description: 'Plano mensal', quantity: '1', unitPriceCents: 100_000 }],
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore, installmentsPerBilling: 1 },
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

const competences = (sales: FakeSales, id?: string) => sales.sales.filter((sale) => id === undefined || sale.contract.id === id).map((sale) => [sale.competence, sale.dueDate, sale.amountCents, sale.issueDate]);

describe('F3-FIX15: antecedência mínima do título com mandato Pix Automático ativo', () => {
  it('a antecedência mínima é a borda de cima da janela do Pix Automático (10 dias)', () => {
    expect(PIX_AUTOMATICO_MANDATE_LEAD_DAYS).toBe(PIX_AUTOMATICO_WINDOW_MAX_DAYS);
  });

  it('com mandato ativo e antecedência 0: o título sai 10 dias antes, com a mesma competência, vencimento e valor', async () => {
    const mandates = new InMemoryBillingMandates();
    const { store, sales, job } = setup(mandates);
    const withMandate = await contract(store);
    const without = await contract(store);
    mandates.activate(scope, withMandate.id);

    await job.run({ now: at('2026-12-30') });
    expect(sales.sales).toEqual([]);

    const run = await job.run({ now: at('2026-12-31') });
    expect(run.companies[0]).toMatchObject({ generated: 1, failures: 0, errors: [] });
    expect(competences(sales, withMandate.id)).toEqual([['2027-01', '2027-01-10', 100_000, '2026-12-31']]);
    expect(competences(sales, without.id)).toEqual([]);
    expect(await store.repository.get(scope, withMandate.id)).toMatchObject({ billingsGenerated: 1, nextBillingDate: '2027-02-10' });

    // O sem mandato continua no dia do vencimento.
    await job.run({ now: at('2027-01-10') });
    expect(competences(sales, without.id)).toEqual([['2027-01', '2027-01-10', 100_000, '2027-01-10']]);
    expect(competences(sales, withMandate.id)).toHaveLength(1);
  });

  it('antecedência configurada maior que 10 vale a configurada', async () => {
    const mandates = new InMemoryBillingMandates();
    const { store, sales, job } = setup(mandates);
    const created = await contract(store, {}, 15);
    mandates.activate(scope, created.id);
    await job.run({ now: at('2026-12-25') });
    expect(sales.sales).toEqual([]);
    await job.run({ now: at('2026-12-26') });
    expect(competences(sales)).toEqual([['2027-01', '2027-01-10', 100_000, '2026-12-26']]);
  });

  it('mandato autorizado depois e job rodando duas vezes: um título só por competência', async () => {
    const mandates = new InMemoryBillingMandates();
    const { store, sales, job } = setup(mandates);
    const created = await contract(store);

    await job.run({ now: at('2026-12-31') });
    expect(sales.sales).toEqual([]);

    mandates.activate(scope, created.id);
    await job.run({ now: at('2027-01-02') });
    await job.run({ now: at('2027-01-02') });
    await job.run({ now: at('2027-01-10') });
    expect(competences(sales)).toEqual([['2027-01', '2027-01-10', 100_000, '2027-01-02']]);
    expect((await store.repository.listBillings(scope, created.id)).map((billing) => billing.competence)).toEqual(['2027-01']);

    await job.run({ now: at('2027-01-31') });
    await job.run({ now: at('2027-01-31') });
    expect(competences(sales).map(([competence]) => competence)).toEqual(['2027-01', '2027-02']);
  });

  it('mandato revogado: volta à antecedência configurada', async () => {
    const mandates = new InMemoryBillingMandates();
    const { store, sales, job } = setup(mandates);
    const created = await contract(store);
    mandates.activate(scope, created.id);
    await job.run({ now: at('2026-12-31') });
    expect(competences(sales).map(([competence]) => competence)).toEqual(['2027-01']);

    mandates.revoke(scope, created.id);
    await job.run({ now: at('2027-01-31') });
    expect(competences(sales).map(([competence]) => competence)).toEqual(['2027-01']);
    await job.run({ now: at('2027-02-10') });
    expect(competences(sales)).toEqual([['2027-01', '2027-01-10', 100_000, '2026-12-31'], ['2027-02', '2027-02-10', 100_000, '2027-02-10']]);
  });

  it('reajuste: a proposta acompanha a geração antecipada (15 dias antes dela) e é aplicada', async () => {
    const mandates = new InMemoryBillingMandates();
    const { store, sales, job } = setup(mandates);
    const created = await contract(store, { adjustment: { mode: 'percentual_fixo', percentBp: 1000, month: 1 }, billingsGenerated: 11, nextBillingDate: '2028-01-10' });
    mandates.activate(scope, created.id);

    await job.run({ now: at('2027-12-15') });
    expect(await store.repository.listAdjustments(scope, created.id)).toEqual([]);
    await job.run({ now: at('2027-12-16') });
    expect(await store.repository.listAdjustments(scope, created.id)).toEqual([expect.objectContaining({ competence: '2028-01', status: 'proposto' })]);

    await job.run({ now: at('2027-12-31') });
    expect(competences(sales)).toEqual([['2028-01', '2028-01-10', 110_000, '2027-12-31']]);
    expect((await store.repository.listAdjustments(scope, created.id))[0]).toMatchObject({ status: 'aplicado' });
  });

  it('falha ao ler os mandatos: segue a antecedência configurada e registra o erro na execução', async () => {
    const broken: BillingMandateSource<InMemoryContractsTransaction> = {
      contractsWithActiveMandate: async () => { throw Object.assign(new Error('fora do ar'), { code: 'DB_DOWN' }); },
    };
    const { store, sales, job, runs } = setup(broken);
    await contract(store);
    const early = await job.run({ now: at('2026-12-31') });
    expect(sales.sales).toEqual([]);
    expect(early.companies[0]?.errors).toEqual([{ code: 'PIX_MANDATE_READ_FAILED' }]);
    await job.run({ now: at('2027-01-10') });
    expect(competences(sales).map(([competence]) => competence)).toEqual(['2027-01']);
    expect(runs.rows[0]?.errors).toEqual([{ code: 'PIX_MANDATE_READ_FAILED' }]);
  });
});
