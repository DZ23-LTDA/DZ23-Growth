import { describe, expect, it } from 'vitest';

import {
  LedgerFinanceRefs,
  inMemoryLedgerFinanceRefsBackend,
} from '../api/src/finance/ledger-finance-refs.js';
import {
  LedgerReceivablesError,
  inMemoryLedgerReceivables,
} from '../api/src/finance/ledger-receivables.adapter.js';
import { SalesError } from '../api/src/sales/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { InMemoryLedgerReceivables } from '../api/src/finance/ledger-receivables.adapter.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F3-C1: a venda confirmada vira UM documento a receber no razão (origem `venda`, ou `contrato` quando a
 * venda veio de um contrato), com as parcelas da venda, rateio por categoria e um vínculo por parcela em
 * sales_receivable_links (fin_installment_id). Aqui o adaptador roda sobre o razão em memória (o mesmo
 * serviço da B3); o Postgres está em ledger-receivables.integration.test.ts.
 *
 * Os casos da F2 (sales-receivables-adapter.test.ts) rodam contra o adaptador novo com as mesmas
 * asserções (nomes trocados: o "título" agora é a parcela do razão).
 */
const scopeA = { tenantId: 'tenant-c1', companyId: 'empresa-a' };
const scopeB = { tenantId: 'tenant-c1', companyId: 'empresa-b' };
const txA = { scope: scopeA };
const txB = { scope: scopeB };
const SALE_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_PARTY = '33333333-3333-4333-8333-333333333333';
const PRODUCT = '44444444-4444-4444-8444-444444444444';
const SERVICE = '55555555-5555-4555-8555-555555555555';
const CONTRACT_ID = '66666666-6666-4666-8666-666666666666';
const POS_SALE_ID = '77777777-7777-4777-8777-777777777777';
const party = { id: PARTY_ID, name: 'João da Silva Comércio' };
const effectKey = `sale:${SALE_ID}:receivables`;
// "Hoje" em São Paulo: 2026-12-10 (o relógio do teste é fixo).
const now = () => new Date('2026-12-10T15:00:00.000Z');

type Fixture = InMemoryLedgerReceivables & {
  category: string;
  despesa: string;
  center: string;
  otherCenter: string;
  account: string;
  otherAccount: string;
  contractAccount: string;
  defaultAccount: string;
};

async function setup(): Promise<Fixture> {
  const env = inMemoryLedgerReceivables({ now });
  const fixture: Partial<Fixture> = { ...env };
  for (const scope of [scopeA, scopeB]) {
    await env.setup.provisionDefaults(scope);
    env.parties.add(scope, { id: PARTY_ID, kind: 'pj', documentKind: 'cnpj' });
    env.parties.add(scope, { id: OTHER_PARTY, kind: 'pf', documentKind: 'cpf' });
  }
  const accounts = await env.setup.listBankAccounts(null, scopeA);
  fixture.defaultAccount = accounts.find((account) => account.isDefault)!.id;
  fixture.category = (await env.setup.saveCategory(null, scopeA, { name: 'Vendas de consultoria', kind: 'receita', dreGroup: 'receita_bruta' }, 'dono')).id;
  fixture.despesa = (await env.setup.saveCategory(null, scopeA, { name: 'Despesa de teste C1', kind: 'despesa', dreGroup: 'despesas_operacionais' }, 'dono')).id;
  fixture.center = (await env.setup.saveCostCenter(null, scopeA, { name: 'Loja Centro' }, 'dono')).id;
  fixture.otherCenter = (await env.setup.saveCostCenter(null, scopeA, { name: 'Loja Sul' }, 'dono')).id;
  for (const [key, name] of [['account', 'Banco do Brasil'], ['otherAccount', 'Caixa Econômica'], ['contractAccount', 'Itaú Contratos']] as const) {
    fixture[key] = (await env.setup.saveBankAccount(null, scopeA, { name, kind: 'corrente', openingDate: '2026-01-01' }, 'dono')).id;
  }
  env.store.setItemTypes(scopeA, { [PRODUCT]: 'produto', [SERVICE]: 'servico' });
  return fixture as Fixture;
}

function sale(fx: Fixture, overrides: Partial<SalesDocument> = {}): SalesDocument {
  return {
    id: SALE_ID,
    kind: 'venda',
    number: 123,
    status: 'confirmada',
    partyId: PARTY_ID,
    issueDate: '2026-11-01',
    costCenterId: fx.center,
    bankAccountId: fx.account,
    financeCategoryId: fx.category,
    items: [{ id: 'linha-1', itemId: SERVICE, description: 'Consultoria', quantity: '1', unitPriceCents: 10000, lineTotalCents: 10000, allocatedDiscountCents: 0 }],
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

function restricted(scopes: { bankAccountIds?: 'all' | string[]; costCenterIds?: 'all' | string[] }): EffectiveAccess {
  return {
    profileId: 'perfil-restrito', profileName: 'Restrito', isOwner: false,
    grants: [{ resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: false }],
    scopes: { bankAccountIds: scopes.bankAccountIds ?? 'all', costCenterIds: scopes.costCenterIds ?? 'all' },
  } as unknown as EffectiveAccess;
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('era esperado um erro');
}

async function documentOf(fx: Fixture, scope = scopeA) {
  const id = await fx.ledger.findByIdempotencyKey(null, scope, 'document', `venda:${SALE_ID}`);
  return id ? fx.ledger.findDocument(null, scope, id) : null;
}

async function settle(fx: Fixture, installmentId: string, principalCents?: number) {
  return fx.service.settle(txA, { actorId: 'financeiro', access: 'system', via: 'api' }, scopeA, {
    installmentId, paidOn: '2026-12-10', bankAccountId: fx.account, method: 'pix', source: 'manual',
    ...(principalCents !== undefined ? { principalCents, fineCents: 0, interestCents: 0 } : { fineCents: 0, interestCents: 0 }),
    idempotencyKey: `baixa-${installmentId}-${principalCents ?? 'total'}`,
  });
}

describe('F3-C1: createForSale grava um documento no razão', () => {
  it('venda de 10000 em 3 → um documento de 10000 com parcelas 3334/3333/3333, origem venda, dono da venda e um vínculo por parcela', async () => {
    const fx = await setup();
    const result = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });

    const doc = (await documentOf(fx))!;
    expect(doc.document).toMatchObject({
      direction: 'receber', partyId: PARTY_ID, origin: 'venda', originRef: SALE_ID, totalCents: 10000, installmentsCount: 3,
      ownerId: 'user-vendedor', documentNumber: '123', competenceDate: '2026-11-01', status: 'ativo',
    });
    expect(doc.document.description).toBe('Venda nº 123');
    expect(doc.installments.map((row) => [row.number, row.amountCents, row.dueDate, row.paymentMethod, row.ownerId, row.expectedBankAccountId])).toEqual([
      [1, 3334, '2026-12-01', 'boleto', 'user-vendedor', fx.account],
      [2, 3333, '2027-01-01', 'pix', 'user-vendedor', fx.account],
      [3, 3333, '2027-02-01', 'boleto', 'user-vendedor', fx.account],
    ]);
    expect(doc.allocations.map((row) => [row.categoryId, row.costCenterId, row.amountCents])).toEqual([[fx.category, fx.center, 10000]]);
    expect(result.receivableIds).toEqual(doc.installments.map((row) => row.id));
    expect(fx.store.linksOf(scopeA).map((link) => [link.installment, link.finInstallmentId, link.workspaceRecordId, link.effectKey]))
      .toEqual(doc.installments.map((row, index) => [index + 1, row.id, null, effectKey]));
    expect(fx.events.map((event) => event.action)).toContain('finance.document.create');
  });

  it('produto de 6000 e serviço de 4000 sem categoria → rateio 6000 vendas_produtos + 4000 servicos, com o centro da venda', async () => {
    const fx = await setup();
    const mixed = sale(fx, {
      financeCategoryId: undefined,
      items: [
        { id: 'l1', itemId: PRODUCT, description: 'Cadeira', quantity: '2', unitPriceCents: 3000, lineTotalCents: 6000, allocatedDiscountCents: 0 },
        { id: 'l2', itemId: SERVICE, description: 'Montagem', quantity: '1', unitPriceCents: 4000, lineTotalCents: 4000, allocatedDiscountCents: 0 },
      ],
    });
    await fx.adapter.createForSale(txA, { sale: mixed, party, effectKey });
    const products = await fx.setup.categoryBySystemKey(null, scopeA, 'vendas_produtos');
    const services = await fx.setup.categoryBySystemKey(null, scopeA, 'servicos');
    expect((await documentOf(fx))!.allocations.map((row) => [row.categoryId, row.costCenterId, row.amountCents])).toEqual([
      [products.id, fx.center, 6000],
      [services.id, fx.center, 4000],
    ]);
  });

  it('rateio por tipo com desconto, frete e centavo sobrando: soma exata do total (allocateProportionally)', async () => {
    const fx = await setup();
    const odd = sale(fx, {
      financeCategoryId: undefined,
      items: [
        { id: 'l1', itemId: PRODUCT, description: 'Cadeira', quantity: '1', unitPriceCents: 1000, lineTotalCents: 1000, allocatedDiscountCents: 1 },
        { id: 'l2', itemId: SERVICE, description: 'Montagem', quantity: '1', unitPriceCents: 1000, lineTotalCents: 1000, allocatedDiscountCents: 0 },
      ],
      freightCents: 2,
      totals: { itemsCents: 2000, discountCents: 1, freightCents: 2, otherCostsCents: 0, totalCents: 2001 },
      installments: [{ number: 1, dueDate: '2026-12-20', amountCents: 2001, method: 'pix' }],
    });
    await fx.adapter.createForSale(txA, { sale: odd, party, effectKey });
    const amounts = (await documentOf(fx))!.allocations.map((row) => row.amountCents);
    expect(amounts.reduce((sum, value) => sum + value, 0)).toBe(2001);
    expect(amounts).toEqual([1000, 1001]);
  });

  it('efeito repetido (mesma chave ou outra) devolve as mesmas parcelas: um documento e três vínculos', async () => {
    const fx = await setup();
    const first = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    const again = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    const otherKey = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey: `outra-chave-${SALE_ID}` });
    expect(again.receivableIds).toEqual(first.receivableIds);
    expect(otherKey.receivableIds).toEqual(first.receivableIds);
    expect(fx.store.linksOf(scopeA)).toHaveLength(3);
    expect((await fx.ledger.listTitles(null, scopeA, { direction: 'receber' }, { costCenterIds: 'all', bankAccountIds: 'all' })).total).toBe(3);
  });

  it('venda de contrato → origem contrato; sem conta na venda, a conta do contrato; sem as duas, a conta padrão', async () => {
    const fx = await setup();
    fx.store.setContractBankAccount(scopeA, CONTRACT_ID, fx.contractAccount);
    await fx.adapter.createForSale(txA, { sale: sale(fx, { contractId: CONTRACT_ID, origin: 'contrato', bankAccountId: undefined }), party, effectKey });
    const doc = (await documentOf(fx))!;
    expect(doc.document).toMatchObject({ origin: 'contrato', originRef: SALE_ID });
    expect(doc.installments.every((row) => row.expectedBankAccountId === fx.contractAccount)).toBe(true);

    const plain = await setup();
    await plain.adapter.createForSale(txA, { sale: sale(plain, { bankAccountId: undefined }), party, effectKey });
    expect((await documentOf(plain))!.installments.every((row) => row.expectedBankAccountId === plain.defaultAccount)).toBe(true);
  });

  it('conta fora do escopo de quem confirma → 403 FINANCE_SCOPE_DENIED (também a do contrato e a padrão); nada gravado', async () => {
    const fx = await setup();
    fx.store.setSaleActor(scopeA, SALE_ID, 'user-restrito');
    fx.setAccess('user-restrito', restricted({ bankAccountIds: [fx.otherAccount] }));
    const own = await errorOf(fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey }));
    expect(own).toMatchObject({ code: 'FINANCE_SCOPE_DENIED', statusCode: 403 });

    fx.store.setContractBankAccount(scopeA, CONTRACT_ID, fx.contractAccount);
    const contract = await errorOf(fx.adapter.createForSale(txA, {
      sale: sale(fx, { contractId: CONTRACT_ID, origin: 'contrato', bankAccountId: undefined }), party, effectKey,
    }));
    expect(contract).toMatchObject({ code: 'FINANCE_SCOPE_DENIED', statusCode: 403 });

    const fallback = await errorOf(fx.adapter.createForSale(txA, { sale: sale(fx, { bankAccountId: undefined }), party, effectKey }));
    expect(fallback).toMatchObject({ code: 'FINANCE_SCOPE_DENIED', statusCode: 403 });
    expect(await documentOf(fx)).toBeNull();
    expect(fx.store.linksOf(scopeA)).toHaveLength(0);

    // Com a conta no escopo, passa.
    fx.setAccess('user-restrito', restricted({ bankAccountIds: [fx.account] }));
    expect((await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey })).receivableIds).toHaveLength(3);
  });

  it('centro de custo fora do escopo de quem confirma → 403 FINANCE_SCOPE_DENIED', async () => {
    const fx = await setup();
    fx.store.setSaleActor(scopeA, SALE_ID, 'user-restrito');
    fx.setAccess('user-restrito', restricted({ costCenterIds: [fx.otherCenter] }));
    expect(await errorOf(fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey }))).toMatchObject({ code: 'FINANCE_SCOPE_DENIED' });
  });

  it('categoria, centro e conta que não são do razão (ids antigos do JSON) → regra padrão: tipo do item, sem centro, conta padrão', async () => {
    const fx = await setup();
    await fx.adapter.createForSale(txA, { sale: sale(fx, { financeCategoryId: 'cat-antiga', costCenterId: 'cc-antigo', bankAccountId: 'conta-antiga' }), party, effectKey });
    const doc = (await documentOf(fx))!;
    const services = await fx.setup.categoryBySystemKey(null, scopeA, 'servicos');
    expect(doc.allocations.map((row) => [row.categoryId, row.costCenterId, row.amountCents])).toEqual([[services.id, null, 10000]]);
    expect(doc.installments.every((row) => row.expectedBankAccountId === fx.defaultAccount)).toBe(true);
  });

  it('o documento nasce com quem confirmou a venda (atualizou o documento); sem isso, com o dono da venda', async () => {
    const fx = await setup();
    fx.store.setSaleActor(scopeA, SALE_ID, 'user-gerente');
    await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    expect((await documentOf(fx))!.document.createdBy).toBe('user-gerente');

    const other = await setup();
    await other.adapter.createForSale(txA, { sale: sale(other), party, effectKey });
    expect((await documentOf(other))!.document.createdBy).toBe('user-vendedor');
  });

  it('venda de total zero não gera título; parcela de valor zero é pulada', async () => {
    const fx = await setup();
    const zero = sale(fx, {
      totals: { itemsCents: 0, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 0 },
      installments: [{ number: 1, dueDate: '2026-12-01', amountCents: 0, method: 'dinheiro' }],
    });
    expect((await fx.adapter.createForSale(txA, { sale: zero, party, effectKey })).receivableIds).toEqual([]);
    expect(await documentOf(fx)).toBeNull();

    const skip = await setup();
    const partial = sale(skip, {
      installments: [
        { number: 1, dueDate: '2026-12-01', amountCents: 0, method: 'dinheiro' },
        { number: 2, dueDate: '2027-01-01', amountCents: 10000, method: 'pix' },
      ],
    });
    const { receivableIds } = await skip.adapter.createForSale(txA, { sale: partial, party, effectKey });
    expect(receivableIds).toHaveLength(1);
    expect(skip.store.linksOf(scopeA).map((link) => link.installment)).toEqual([2]);
  });

  it('recusa documento que não é venda confirmada, parcelas que não somam o total e chave curta', async () => {
    const fx = await setup();
    const quote = await errorOf(fx.adapter.createForSale(txA, { sale: sale(fx, { kind: 'orcamento', status: 'aprovado' }), party, effectKey }));
    expect(quote).toBeInstanceOf(LedgerReceivablesError);
    expect(quote).toMatchObject({ code: 'RECEIVABLES_SALE_NOT_CONFIRMED', statusCode: 409 });
    expect(await errorOf(fx.adapter.createForSale(txA, { sale: sale(fx, { status: 'cancelada' }), party, effectKey }))).toMatchObject({ code: 'RECEIVABLES_SALE_NOT_CONFIRMED' });
    const mismatch = await errorOf(fx.adapter.createForSale(txA, {
      sale: sale(fx, { installments: [{ number: 1, dueDate: '2026-12-01', amountCents: 9999, method: 'pix' }] }), party, effectKey,
    }));
    expect(mismatch).toBeInstanceOf(SalesError);
    expect(mismatch).toMatchObject({ code: 'SALES_INSTALLMENTS_MISMATCH' });
    expect(await errorOf(fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey: 'curta' }))).toMatchObject({ code: 'RECEIVABLES_EFFECT_KEY_INVALID', statusCode: 422 });
    expect(await documentOf(fx)).toBeNull();
  });

  it('cada empresa só vê os próprios títulos e vínculos', async () => {
    const fx = await setup();
    await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    expect(await fx.adapter.statusForSale(scopeB, SALE_ID)).toEqual([]);
    expect(await fx.adapter.openAmountForParty(scopeB, PARTY_ID)).toBe(0);
    expect(await fx.adapter.cancelForSale(txB, { saleId: SALE_ID, reason: 'teste' })).toEqual({ cancelled: 0, paid: 0 });
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID)).map((item) => item.status)).toEqual(['vencida', 'aberta', 'aberta']);
  });
});

describe('F3-C1: cancelForSale, statusForSale e openAmountForParty leem o razão', () => {
  it('cancelar com 1 parcela paga → { cancelled: 2, paid: 1 }; competência estornada só nas duas; repetir não muda nada', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    await settle(fx, receivableIds[0]!);

    expect(await fx.adapter.cancelForSale(txA, { saleId: SALE_ID, reason: 'Cliente desistiu' })).toEqual({ cancelled: 2, paid: 1 });
    const doc = (await documentOf(fx))!;
    expect(doc.installments.map((row) => row.status)).toEqual(['paga', 'cancelada', 'cancelada']);
    expect(doc.installments[1]!.cancelReason).toBe('Venda cancelada: Cliente desistiu');
    const competence = (await fx.ledger.listEntries(null, scopeA, { documentId: doc.document.id })).filter((row) => row.basis === 'competencia');
    expect(competence.reduce((sum, row) => sum + row.amountCents, 0)).toBe(3334);

    expect(await fx.adapter.cancelForSale(txA, { saleId: SALE_ID, reason: 'de novo' })).toEqual({ cancelled: 0, paid: 1 });
  });

  it('parcela com recebimento parcial conta como paga e não é cancelada', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    await settle(fx, receivableIds[1]!, 1000);
    expect(await fx.adapter.cancelForSale(txA, { saleId: SALE_ID, reason: 'teste' })).toEqual({ cancelled: 2, paid: 1 });
    expect((await documentOf(fx))!.installments.map((row) => row.status)).toEqual(['cancelada', 'parcial', 'cancelada']);
  });

  it('statusForSale: uma linha por parcela, vencida = aberta depois do vencimento, valor pago da baixa', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    await settle(fx, receivableIds[1]!);
    await fx.service.cancelInstallments(txA, { actorId: 'vendas', access: 'system', via: 'venda' }, scopeA, { installmentIds: [receivableIds[2]!], reason: 'teste' });

    expect(await fx.adapter.statusForSale(scopeA, SALE_ID)).toEqual([
      { installment: 1, receivableId: receivableIds[0], status: 'vencida', amountCents: 3334, paidCents: 0, dueDate: '2026-12-01' },
      { installment: 2, receivableId: receivableIds[1], status: 'paga', amountCents: 3333, paidCents: 3333, dueDate: '2027-01-01' },
      { installment: 3, receivableId: receivableIds[2], status: 'cancelada', amountCents: 3333, paidCents: 0, dueDate: '2027-02-01' },
    ]);
    // Com a transação de quem chama, a mesma leitura.
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID, txA)).map((row) => row.status)).toEqual(['vencida', 'paga', 'cancelada']);
  });

  it('openAmountForParty soma só o aberto da pessoa no razão (menos o recebido em parte); trava a pessoa com a transação', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    expect(await fx.adapter.openAmountForParty(scopeA, PARTY_ID)).toBe(10000);

    await settle(fx, receivableIds[0]!);
    await fx.service.cancelInstallments(txA, { actorId: 'vendas', access: 'system', via: 'venda' }, scopeA, { installmentIds: [receivableIds[2]!], reason: 'teste' });
    await settle(fx, receivableIds[1]!, 1000);
    // Título avulso da mesma pessoa também conta; a pagar e de outra pessoa, não.
    const api = { actorId: 'financeiro', access: 'system' as const, via: 'api' as const };
    await fx.service.createDocument(txA, api, scopeA, { direction: 'receber', partyId: PARTY_ID, description: 'Avulso', competenceDate: '2026-12-01', origin: 'manual',
      ownerId: 'financeiro', allocations: [{ categoryId: fx.category, amountCents: 5000 }], installments: [{ dueDate: '2026-12-05', amountCents: 5000 }], idempotencyKey: 'avulso-receber' });
    await fx.service.createDocument(txA, api, scopeA, { direction: 'pagar', partyId: PARTY_ID, description: 'Fornecedor', competenceDate: '2026-12-01', origin: 'manual',
      ownerId: 'financeiro', allocations: [{ categoryId: fx.despesa, amountCents: 7000 }], installments: [{ dueDate: '2026-12-05', amountCents: 7000 }], idempotencyKey: 'avulso-pagar' });
    await fx.service.createDocument(txA, api, scopeA, { direction: 'receber', partyId: OTHER_PARTY, description: 'Outro', competenceDate: '2026-12-01', origin: 'manual',
      ownerId: 'financeiro', allocations: [{ categoryId: fx.category, amountCents: 9000 }], installments: [{ dueDate: '2026-12-05', amountCents: 9000 }], idempotencyKey: 'avulso-outro' });

    expect(await fx.adapter.openAmountForParty(scopeA, PARTY_ID)).toBe(3333 - 1000 + 5000);
    expect(await fx.adapter.openAmountForParty(scopeA, PARTY_ID, txA)).toBe(3333 - 1000 + 5000);
    expect(fx.store.lockedParties(scopeA)).toEqual([PARTY_ID]);
  });

  it('listForParty: as parcelas a receber da pessoa (todas as origens), com filtro em aberto e paginação', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    await settle(fx, receivableIds[1]!);
    const all = await fx.adapter.listForParty(scopeA, PARTY_ID, { page: 1, pageSize: 10 });
    expect(all.total).toBe(3);
    expect(all.items[0]).toMatchObject({ id: receivableIds[0], description: 'Venda nº 123 · parcela 1/3', amountCents: 3334, openCents: 3334, status: 'vencida',
      origin: 'venda', saleId: SALE_ID, saleNumber: 123, installment: 1, installments: 3, dueDate: '2026-12-01' });
    const open = await fx.adapter.listForParty(scopeA, PARTY_ID, { status: 'em_aberto', page: 1, pageSize: 1 });
    expect(open.total).toBe(2);
    expect(open.items.map((item) => item.id)).toEqual([receivableIds[0]]);
  });
});

describe('F3-C1: troca de dono (H3) e renegociação pela venda (B3)', () => {
  it('transferOwner muda o dono do documento e das parcelas abertas; a paga fica; repetir → 0', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    await settle(fx, receivableIds[0]!);
    expect(await fx.adapter.transferOwner(txA, { saleId: SALE_ID, ownerId: 'user-novo' })).toEqual({ moved: 2 });
    const doc = (await documentOf(fx))!;
    expect(doc.document.ownerId).toBe('user-novo');
    expect(doc.installments.map((row) => row.ownerId)).toEqual(['user-vendedor', 'user-novo', 'user-novo']);
    expect(await fx.adapter.transferOwner(txA, { saleId: SALE_ID, ownerId: 'user-novo' })).toEqual({ moved: 0 });
  });

  it('venda do PDV (sem vínculo): os títulos que o PDV lançou também mudam de dono (pendência da H3)', async () => {
    const fx = await setup();
    const pdv = await fx.service.createDocument(txA, { actorId: 'sistema:pdv', access: 'system', via: 'pdv' }, scopeA, {
      direction: 'receber', partyId: PARTY_ID, description: 'Venda do PDV · fiado', competenceDate: '2026-12-10', origin: 'pdv', originRef: `${POS_SALE_ID}:1`,
      ownerId: 'user-vendedor', allocations: [{ categoryId: fx.category, amountCents: 3000 }], installments: [{ dueDate: '2027-01-10', amountCents: 3000 }],
      idempotencyKey: `pdv:${POS_SALE_ID}:1`,
    });
    fx.store.setPdvDocuments(scopeA, SALE_ID, [pdv.document.id]);
    expect(await fx.adapter.transferOwner(txA, { saleId: SALE_ID, ownerId: 'user-novo' })).toEqual({ moved: 1 });
    const after = (await fx.ledger.findDocument(null, scopeA, pdv.document.id))!;
    expect(after.document.ownerId).toBe('user-novo');
    expect(after.installments[0]!.ownerId).toBe('user-novo');
  });

  it('renegociar pela venda: o título travado vira um título de renegociação; pela API continua recusado', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    const locked = await errorOf(fx.service.renegotiate(txA, { actorId: 'financeiro', access: 'system', via: 'api' }, scopeA, {
      installmentIds: [receivableIds[1]!], adjustmentCents: 0, reason: 'teste', installments: [{ dueDate: '2027-03-01', amountCents: 3333 }], idempotencyKey: 'reneg-api-1',
    }));
    expect(locked).toMatchObject({ code: 'FINANCE_TITLE_LOCKED_BY_ORIGIN' });

    const view = await fx.adapter.renegotiateForSale(txA, {
      saleId: SALE_ID, installmentIds: [receivableIds[1]!, receivableIds[2]!], adjustmentCents: 100, reason: 'Cliente pediu mais prazo',
      installments: { count: 2, firstDueDate: '2027-03-01', every: 'mes' }, idempotencyKey: 'reneg-venda-123', actorId: 'user-gerente',
    });
    expect(view.document).toMatchObject({ origin: 'renegociacao', totalCents: 6766, ownerId: 'user-vendedor' });
    expect(view.installments.map((row) => row.amountCents)).toEqual([3383, 3383]);

    // A venda vê as parcelas renegociadas como em aberto (a dívida continua, no título novo) e não cancela.
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID)).map((row) => row.status)).toEqual(['vencida', 'aberta', 'aberta']);
    expect(await fx.adapter.cancelForSale(txA, { saleId: SALE_ID, reason: 'teste' })).toEqual({ cancelled: 1, paid: 2 });

    // Quitado o título da renegociação, as parcelas renegociadas aparecem pagas para a venda (comissão por recebimento).
    for (const row of view.installments) await settle(fx, row.id);
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID)).map((row) => [row.status, row.paidCents])).toEqual([['cancelada', 0], ['paga', 3333], ['paga', 3333]]);

    // Repetir com a mesma chave devolve a mesma renegociação.
    const replay = await fx.adapter.renegotiateForSale(txA, {
      saleId: SALE_ID, installmentIds: [receivableIds[1]!, receivableIds[2]!], adjustmentCents: 100, reason: 'Cliente pediu mais prazo',
      installments: { count: 2, firstDueDate: '2027-03-01', every: 'mes' }, idempotencyKey: 'reneg-venda-123', actorId: 'user-gerente',
    });
    expect(replay).toMatchObject({ replayed: true, document: { id: view.document.id } });
  });

  it('FIX-O21A (T-O20-01): parcela renegociada duas vezes (pela venda e depois o título novo, pelo Financeiro) segue até o terceiro título', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    const second = await fx.adapter.renegotiateForSale(txA, {
      saleId: SALE_ID, installmentIds: [receivableIds[1]!], adjustmentCents: 0, reason: 'Cliente pediu mais prazo',
      installments: [{ dueDate: '2026-12-04', amountCents: 3333 }], idempotencyKey: 'reneg-cadeia-1',
    });
    // O título novo (origem renegociacao, não travada) é renegociado de novo pela API do Financeiro: o terceiro vence em 01/03/2027.
    const third = await fx.service.renegotiate(txA, { actorId: 'financeiro', access: 'system', via: 'api' }, scopeA, {
      installmentIds: [second.installments[0]!.id], adjustmentCents: 0, reason: 'De novo', installments: [{ dueDate: '2027-03-01', amountCents: 3333 }],
      idempotencyKey: 'reneg-cadeia-2',
    });
    // Terceiro título no prazo: aberta (antes: vencida pela data da parcela renegociada do segundo, 04/12).
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID))[1]).toMatchObject({ status: 'aberta', paidCents: 0 });
    // Terceiro título quitado: paga, com o pago igual ao valor (antes: vencida para sempre, comissão nunca liberava).
    await settle(fx, third.installments[0]!.id);
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID))[1]).toMatchObject({ status: 'paga', amountCents: 3333, paidCents: 3333 });
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID, txA)).map((row) => row.status)).toEqual(['vencida', 'paga', 'aberta']);
  });

  it('FIX-O21A (T-O20-06 / D-O20-01): renegociação com desconto quitada → pago = o que entrou (2333 de 3333), não o valor cheio', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    const view = await fx.adapter.renegotiateForSale(txA, {
      saleId: SALE_ID, installmentIds: [receivableIds[1]!], adjustmentCents: -1000, reason: 'Desconto para quitar',
      installments: [{ dueDate: '2027-03-01', amountCents: 2333 }], idempotencyKey: 'reneg-desconto-1',
    });
    await settle(fx, view.installments[0]!.id);
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID))[1]).toMatchObject({ status: 'paga', amountCents: 3333, paidCents: 2333 });
  });

  /** Venda de 40,00 em uma parcela (vencendo 01/12/2026), para os exemplos da FIX-O22A. */
  const sale40 = (fx: Fixture) => sale(fx, {
    items: [{ id: 'linha-1', itemId: SERVICE, description: 'Consultoria', quantity: '1', unitPriceCents: 4000, lineTotalCents: 4000, allocatedDiscountCents: 0 }],
    totals: { itemsCents: 4000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 4000 },
    installments: [{ number: 1, dueDate: '2026-12-01', amountCents: 4000, method: 'boleto' }],
  });

  it('FIX-O22A (T-O21-01): parcela de 4000 renegociada com juros em 2 de 2200, uma paga → pago 2000 (antes 2200); quitada → 4000', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale40(fx), party, effectKey });
    const view = await fx.adapter.renegotiateForSale(txA, {
      saleId: SALE_ID, installmentIds: [receivableIds[0]!], adjustmentCents: 400, reason: 'Juros do atraso',
      installments: [{ dueDate: '2027-03-01', amountCents: 2200 }, { dueDate: '2027-04-01', amountCents: 2200 }], idempotencyKey: 'reneg-juros-o22a',
    });
    await settle(fx, view.installments[0]!.id);
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID))[0]).toMatchObject({ status: 'aberta', amountCents: 4000, paidCents: 2000 });
    await settle(fx, view.installments[1]!.id);
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID))[0]).toMatchObject({ status: 'paga', amountCents: 4000, paidCents: 4000 });
  });

  it('FIX-O22A (T-O21-04): parcela de 4000 com 1000 pagos antes, renegociada em 3000 e o título novo cancelado → cancelada com pago 1000 (igual ao PDV)', async () => {
    const fx = await setup();
    const { receivableIds } = await fx.adapter.createForSale(txA, { sale: sale40(fx), party, effectKey });
    await settle(fx, receivableIds[0]!, 1000);
    const view = await fx.adapter.renegotiateForSale(txA, {
      saleId: SALE_ID, installmentIds: [receivableIds[0]!], adjustmentCents: 0, reason: 'Novo prazo',
      installments: [{ dueDate: '2027-03-01', amountCents: 3000 }], idempotencyKey: 'reneg-cancelada-o22a',
    });
    await fx.service.cancelInstallments(txA, { actorId: 'financeiro', access: 'system', via: 'api' }, scopeA, {
      installmentIds: [view.installments[0]!.id], reason: 'Acordo desfeito SINTETICO',
    });
    expect((await fx.adapter.statusForSale(scopeA, SALE_ID))[0]).toMatchObject({ status: 'cancelada', amountCents: 4000, paidCents: 1000 });
  });

  it('renegociar parcela que não é da venda → 404 RECEIVABLES_INSTALLMENT_NOT_IN_SALE', async () => {
    const fx = await setup();
    await fx.adapter.createForSale(txA, { sale: sale(fx), party, effectKey });
    const error = await errorOf(fx.adapter.renegotiateForSale(txA, {
      saleId: SALE_ID, installmentIds: ['99999999-9999-4999-8999-999999999999'], adjustmentCents: 0, reason: 'x',
      installments: [{ dueDate: '2027-03-01', amountCents: 1 }], idempotencyKey: 'reneg-fora-1',
    }));
    expect(error).toMatchObject({ code: 'RECEIVABLES_INSTALLMENT_NOT_IN_SALE', statusCode: 404 });
  });
});

describe('F3-C1/C5: LedgerFinanceRefs confere categoria, centro e conta no razão (e, desde o corte, só no razão)', () => {
  it('ids do razão desta empresa passam; de outra empresa, inexistentes ou categoria de despesa não passam; ids antigos do JSON não passam mais (F3-C5)', async () => {
    const fx = await setup();
    const refs = new LedgerFinanceRefs(inMemoryLedgerFinanceRefsBackend(fx.setup));
    expect(await refs.unknownRefs(scopeA, { financeCategoryId: fx.category, costCenterId: fx.center, bankAccountId: fx.account })).toEqual([]);
    expect(await refs.unknownRefs(scopeB, { financeCategoryId: fx.category, costCenterId: fx.center, bankAccountId: fx.account }))
      .toEqual(['financeCategoryId', 'costCenterId', 'bankAccountId']);
    expect(await refs.unknownRefs(scopeA, { financeCategoryId: fx.despesa })).toEqual(['financeCategoryId']);
    expect(await refs.unknownRefs(scopeA, { financeCategoryId: '99999999-9999-4999-8999-999999999999', bankAccountId: 'nada' }))
      .toEqual(['financeCategoryId', 'bankAccountId']);
    // F3-C5: o id antigo do JSON (que a C3 não copiou com o mesmo id) não é mais aceito.
    expect(await refs.unknownRefs(scopeA, { financeCategoryId: 'cat-antiga', costCenterId: 'cc-antigo', bankAccountId: 'conta-antiga' }))
      .toEqual(['financeCategoryId', 'costCenterId', 'bankAccountId']);
    expect(await refs.unknownRefs(scopeA, {})).toEqual([]);
  });
});
