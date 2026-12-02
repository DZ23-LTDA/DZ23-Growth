import { describe, expect, it } from 'vitest';

import {
  InMemorySalesReceivablesStore,
  SalesReceivablesAdapter,
  SalesReceivablesError,
  buildSaleReceivableData,
  receivableStatusOf,
} from '../api/src/finance/index.js';
import { SalesError } from '../api/src/sales/index.js';

import type { InMemoryReceivablesTransaction } from '../api/src/finance/index.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F2-C5: a venda confirmada vira contas a receber no recurso `finance` (o que o Financeiro já mostra),
 * uma por parcela, com vínculo em sales_receivable_links. Aqui o adaptador roda sobre o armazenamento
 * em memória (mesmo contrato do Postgres; o banco real fica em sales-receivables.integration.test.ts):
 *   - R$ 100,00 em 3 parcelas → 3 títulos que somam 10000 centavos, "Venda nº 123 · parcela 2/3";
 *   - efeito repetido (mesma chave ou outra chave para a mesma venda) não cria segunda parcela;
 *   - cancelar com 1 parcela paga → { cancelled: 2, paid: 1 } (as pagas ficam);
 *   - situação por parcela (vencida = aberta com vencimento passado) e valor em aberto da pessoa.
 */
const scopeA = { tenantId: 'tenant-c5', companyId: 'empresa-a' };
const scopeB = { tenantId: 'tenant-c5', companyId: 'empresa-b' };
const txA: InMemoryReceivablesTransaction = { scope: scopeA };
const txB: InMemoryReceivablesTransaction = { scope: scopeB };
const SALE_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_PARTY = '33333333-3333-4333-8333-333333333333';
const party = { id: PARTY_ID, name: 'João da Silva Comércio' };
// "Hoje" em São Paulo: 2026-12-10 (o relógio do teste é fixo).
const now = () => new Date('2026-12-10T15:00:00.000Z');

function sale(overrides: Partial<SalesDocument> = {}): SalesDocument {
  return {
    id: SALE_ID,
    kind: 'venda',
    number: 123,
    status: 'confirmada',
    partyId: PARTY_ID,
    issueDate: '2026-11-01',
    costCenterId: 'cc1',
    bankAccountId: 'ba1',
    financeCategoryId: 'cat-vendas',
    items: [{ id: 'linha-1', itemId: 'item-1', description: 'Consultoria', quantity: '1', unitPriceCents: 10000, lineTotalCents: 10000, allocatedDiscountCents: 0 }],
    discount: { type: 'valor', value: 0 },
    freightCents: 0,
    otherCostsCents: 0,
    totals: { itemsCents: 10000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 10000 },
    installments: [
      { number: 1, dueDate: '2026-12-01', amountCents: 3334, method: 'boleto' },
      { number: 2, dueDate: '2027-01-01', amountCents: 3333, method: 'pix' },
      { number: 3, dueDate: '2027-02-01', amountCents: 3333, method: 'boleto' },
    ],
    origin: 'manual',
    ownerId: 'user-vendedor',
    isDemo: false,
    createdAt: '2026-11-01T12:00:00.000Z',
    updatedAt: '2026-11-01T12:00:00.000Z',
    ...overrides,
  };
}

function setup() {
  const store = new InMemorySalesReceivablesStore();
  const adapter = new SalesReceivablesAdapter(store, { now });
  return { store, adapter };
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('era esperado um erro');
}

describe('F2-C5: createForSale', () => {
  it('venda de R$ 100,00 em 3 parcelas vira 3 títulos a receber que somam 10000 centavos', async () => {
    const { store, adapter } = setup();
    const result = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });

    expect(result.receivableIds).toHaveLength(3);
    const records = store.recordsOf(scopeA);
    expect(records.map((record) => record.id)).toEqual(result.receivableIds);
    expect(records.reduce((sum, record) => sum + Number(record.data.amountCents), 0)).toBe(10000);
    expect(records.map((record) => record.data.description)).toEqual([
      'Venda nº 123 · parcela 1/3',
      'Venda nº 123 · parcela 2/3',
      'Venda nº 123 · parcela 3/3',
    ]);
    expect(records[1]!.data).toMatchObject({
      direction: 'receber',
      customer: 'João da Silva Comércio',
      partyId: PARTY_ID,
      amount: 33.33,
      amountCents: 3333,
      dueAt: '2027-01-01T12:00:00.000Z',
      status: 'aberta',
      origin: 'venda',
      saleId: SALE_ID,
      saleNumber: 123,
      installment: 2,
      installments: 3,
      paymentMethod: 'pix',
      costCenterId: 'cc1',
      bankAccountId: 'ba1',
      categoryId: 'cat-vendas',
      ownerId: 'user-vendedor',
      effectKey: `sale:${SALE_ID}:receivables`,
    });
    expect(store.linksOf(scopeA).map((link) => [link.installment, link.receivableId, link.effectKey]))
      .toEqual(result.receivableIds.map((id, index) => [index + 1, id, `sale:${SALE_ID}:receivables`]));
  });

  it('efeito repetido não cria segunda parcela: mesma chave ou outra chave para a mesma venda devolvem os mesmos títulos', async () => {
    const { store, adapter } = setup();
    const first = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    const again = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    const otherKey = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `outra-chave-${SALE_ID}` });

    expect(again.receivableIds).toEqual(first.receivableIds);
    expect(otherKey.receivableIds).toEqual(first.receivableIds);
    expect(store.recordsOf(scopeA)).toHaveLength(3);
    expect(store.linksOf(scopeA)).toHaveLength(3);
  });

  it('o título nasce com quem confirmou a venda (atualizou o documento); sem isso, com o dono da venda', async () => {
    const { store, adapter } = setup();
    store.setSaleActor(scopeA, SALE_ID, 'user-gerente');
    await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    expect(store.recordsOf(scopeA).every((record) => record.createdBy === 'user-gerente')).toBe(true);

    const other = setup();
    await other.adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    expect(other.store.recordsOf(scopeA).every((record) => record.createdBy === 'user-vendedor')).toBe(true);
  });

  it('venda de total zero não gera título; parcela de valor zero é pulada', async () => {
    const { store, adapter } = setup();
    const zero = sale({
      totals: { itemsCents: 0, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 0 },
      installments: [{ number: 1, dueDate: '2026-12-01', amountCents: 0, method: 'dinheiro' }],
    });
    expect((await adapter.createForSale(txA, { sale: zero, party, effectKey: `sale:${SALE_ID}:receivables` })).receivableIds).toEqual([]);
    expect(store.recordsOf(scopeA)).toHaveLength(0);
  });

  it('recusa documento que não é venda confirmada e parcelas que não somam o total', async () => {
    const { store, adapter } = setup();
    const quote = await errorOf(adapter.createForSale(txA, { sale: sale({ kind: 'orcamento', status: 'aprovado' }), party, effectKey: `sale:${SALE_ID}:receivables` }));
    expect(quote).toBeInstanceOf(SalesReceivablesError);
    expect(quote).toMatchObject({ code: 'RECEIVABLES_SALE_NOT_CONFIRMED', statusCode: 409 });

    const cancelled = await errorOf(adapter.createForSale(txA, { sale: sale({ status: 'cancelada' }), party, effectKey: `sale:${SALE_ID}:receivables` }));
    expect(cancelled).toMatchObject({ code: 'RECEIVABLES_SALE_NOT_CONFIRMED' });

    const mismatch = await errorOf(adapter.createForSale(txA, {
      sale: sale({ installments: [{ number: 1, dueDate: '2026-12-01', amountCents: 9999, method: 'pix' }] }),
      party,
      effectKey: `sale:${SALE_ID}:receivables`,
    }));
    expect(mismatch).toBeInstanceOf(SalesError);
    expect(mismatch).toMatchObject({ code: 'SALES_INSTALLMENTS_MISMATCH' });

    const shortKey = await errorOf(adapter.createForSale(txA, { sale: sale(), party, effectKey: 'curta' }));
    expect(shortKey).toMatchObject({ code: 'RECEIVABLES_EFFECT_KEY_INVALID', statusCode: 422 });
    expect(store.recordsOf(scopeA)).toHaveLength(0);
  });

  it('cada empresa só vê os próprios títulos e vínculos', async () => {
    const { adapter } = setup();
    await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    expect(await adapter.statusForSale(scopeB, SALE_ID)).toEqual([]);
    expect(await adapter.openAmountForParty(scopeB, PARTY_ID)).toBe(0);
    expect(await adapter.cancelForSale(txB, { saleId: SALE_ID, reason: 'teste' })).toEqual({ cancelled: 0, paid: 0 });
    expect((await adapter.statusForSale(scopeA, SALE_ID)).map((item) => item.status)).toEqual(['vencida', 'aberta', 'aberta']);
  });
});

describe('F2-C5: cancelForSale, statusForSale e openAmountForParty', () => {
  it('cancelar com 1 parcela paga → { cancelled: 2, paid: 1 }; a paga fica; repetir não muda nada', async () => {
    const { store, adapter } = setup();
    const { receivableIds } = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    store.patchRecord(scopeA, receivableIds[0]!, { status: 'paga', paidAt: '2026-12-01T12:00:00.000Z' });

    expect(await adapter.cancelForSale(txA, { saleId: SALE_ID, reason: 'Cliente desistiu' })).toEqual({ cancelled: 2, paid: 1 });
    expect(store.recordsOf(scopeA).map((record) => record.data.status)).toEqual(['paga', 'cancelada', 'cancelada']);
    const events = store.recordsOf(scopeA)[1]!.data.events as Array<{ kind: string; message: string }>;
    expect(events.at(-1)).toMatchObject({ kind: 'status', message: 'Venda cancelada: Cliente desistiu' });

    expect(await adapter.cancelForSale(txA, { saleId: SALE_ID, reason: 'de novo' })).toEqual({ cancelled: 0, paid: 1 });
  });

  it('parcela com recebimento parcial conta como paga e não é cancelada', async () => {
    const { store, adapter } = setup();
    const { receivableIds } = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    store.patchRecord(scopeA, receivableIds[1]!, { paidAmount: 10 });
    expect(await adapter.cancelForSale(txA, { saleId: SALE_ID, reason: 'teste' })).toEqual({ cancelled: 2, paid: 1 });
    expect(store.recordsOf(scopeA).map((record) => record.data.status)).toEqual(['cancelada', 'aberta', 'cancelada']);
  });

  it('statusForSale: uma linha por parcela, vencida = aberta com vencimento passado, valor pago da baixa', async () => {
    const { store, adapter } = setup();
    const { receivableIds } = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    store.patchRecord(scopeA, receivableIds[1]!, { status: 'paga', paidAt: '2026-12-05T12:00:00.000Z' });
    store.patchRecord(scopeA, receivableIds[2]!, { status: 'cancelada' });

    expect(await adapter.statusForSale(scopeA, SALE_ID)).toEqual([
      { installment: 1, receivableId: receivableIds[0], status: 'vencida', amountCents: 3334, paidCents: 0, dueDate: '2026-12-01' },
      { installment: 2, receivableId: receivableIds[1], status: 'paga', amountCents: 3333, paidCents: 3333, dueDate: '2027-01-01' },
      { installment: 3, receivableId: receivableIds[2], status: 'cancelada', amountCents: 3333, paidCents: 0, dueDate: '2027-02-01' },
    ]);
  });

  it('openAmountForParty soma só as abertas e vencidas da pessoa (menos o recebido em parte), ignora pagas, canceladas e outras pessoas', async () => {
    const { store, adapter } = setup();
    const { receivableIds } = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    expect(await adapter.openAmountForParty(scopeA, PARTY_ID)).toBe(10000);

    store.patchRecord(scopeA, receivableIds[0]!, { status: 'paga' });
    store.patchRecord(scopeA, receivableIds[2]!, { status: 'cancelada' });
    store.patchRecord(scopeA, receivableIds[1]!, { paidAmount: '10,00' });
    // Título avulso da mesma pessoa (fora de venda) também conta; a pagar e de outra pessoa, não.
    store.seedRecord(scopeA, { direction: 'receber', partyId: PARTY_ID, amount: 50, status: 'vencida' });
    store.seedRecord(scopeA, { direction: 'pagar', partyId: PARTY_ID, amount: 70, status: 'aberta' });
    store.seedRecord(scopeA, { direction: 'receber', partyId: OTHER_PARTY, amount: 90, status: 'aberta' });

    expect(await adapter.openAmountForParty(scopeA, PARTY_ID)).toBe(3333 - 1000 + 5000);
  });
});

describe('F2-C5: funções puras do título', () => {
  it('buildSaleReceivableData monta o registro `finance` da parcela, sem centro de custo quando a venda não tem', () => {
    const bare = sale();
    delete bare.costCenterId;
    delete bare.bankAccountId;
    delete bare.financeCategoryId;
    const data = buildSaleReceivableData({
      sale: bare,
      party: { id: PARTY_ID, name: '  ' },
      installment: { number: 1, dueDate: '2026-12-01', amountCents: 3334, method: 'boleto' },
      count: 3,
      effectKey: `sale:${SALE_ID}:receivables`,
      at: '2026-12-10T15:00:00.000Z',
    });
    expect(data).toMatchObject({ customer: 'Cliente', amount: 33.34, amountCents: 3334, createdAt: '2026-12-10T15:00:00.000Z' });
    expect(data).not.toHaveProperty('costCenterId');
    expect(data).not.toHaveProperty('bankAccountId');
    expect(data).not.toHaveProperty('categoryId');
    expect(data.events).toEqual([{ at: '2026-12-10T15:00:00.000Z', kind: 'created', message: 'Conta a receber criada pela Venda nº 123' }]);
  });

  it('receivableStatusOf lê a situação gravada e decide vencida pela data de São Paulo', () => {
    expect(receivableStatusOf({ status: 'aberta', dueAt: '2026-12-09T12:00:00.000Z' }, '2026-12-10')).toBe('vencida');
    expect(receivableStatusOf({ status: 'aberta', dueAt: '2026-12-10T12:00:00.000Z' }, '2026-12-10')).toBe('aberta');
    // 01:00 UTC do dia 11 ainda é dia 10 em São Paulo: não vence no dia 10.
    expect(receivableStatusOf({ status: 'aberta', dueAt: '2026-12-11T01:00:00.000Z' }, '2026-12-10')).toBe('aberta');
    expect(receivableStatusOf({ status: 'vencida', dueAt: '2027-12-10T12:00:00.000Z' }, '2026-12-10')).toBe('vencida');
    expect(receivableStatusOf({ status: 'paga' }, '2026-12-10')).toBe('paga');
    expect(receivableStatusOf({ status: 'cancelada' }, '2026-12-10')).toBe('cancelada');
    expect(receivableStatusOf({ status: 'desconhecida' }, '2026-12-10')).toBe('aberta');
  });
});

/*
 * F2-FIX3 (achado 5 da revisão da onda 3): título com situação vazia ou desconhecida conta como ABERTO
 * nos dois lados — na venda (`statusForSale`) e no valor em aberto do cliente (`openAmountForParty`,
 * limite de crédito). Antes a venda o via aberto e o limite o ignorava (exposição subestimada).
 */
describe('F2-FIX3: situação vazia ou desconhecida é aberta também no valor em aberto do cliente', () => {
  it('sem situação, situação vazia, rascunho ou desconhecida: soma no valor em aberto (como a venda já a vê aberta)', async () => {
    const { store, adapter } = setup();
    const { receivableIds } = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    store.patchRecord(scopeA, receivableIds[0]!, { status: '' });
    store.patchRecord(scopeA, receivableIds[1]!, { status: 'rascunho' });
    store.patchRecord(scopeA, receivableIds[2]!, { status: 'em análise', paidAmount: 1 });
    expect((await adapter.statusForSale(scopeA, SALE_ID)).map((item) => item.status)).toEqual(['vencida', 'aberta', 'aberta']);
    // Avulso da mesma pessoa sem o campo `status`: também aberto.
    store.seedRecord(scopeA, { direction: 'receber', partyId: PARTY_ID, amount: 20 });
    expect(await adapter.openAmountForParty(scopeA, PARTY_ID)).toBe(10000 - 100 + 2000);
  });

  it('paga e cancelada continuam fora (inclusive com maiúsculas e espaços), como na venda', async () => {
    const { store, adapter } = setup();
    const { receivableIds } = await adapter.createForSale(txA, { sale: sale(), party, effectKey: `sale:${SALE_ID}:receivables` });
    store.patchRecord(scopeA, receivableIds[0]!, { status: ' Paga ' });
    store.patchRecord(scopeA, receivableIds[1]!, { status: 'CANCELADA' });
    expect((await adapter.statusForSale(scopeA, SALE_ID)).map((item) => item.status)).toEqual(['paga', 'cancelada', 'aberta']);
    expect(await adapter.openAmountForParty(scopeA, PARTY_ID)).toBe(3333);
  });
});
