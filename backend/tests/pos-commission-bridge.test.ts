import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { CommissionsService, inMemoryCommissionStore } from '../api/src/commissions/index.js';
import { posSaleToCommissionInput, resolvePosSalesperson } from '../api/src/commissions/pos-commission.bridge.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { catalogRepositoryPosCatalog } from '../api/src/pos/pos-catalog.port.js';
import { PosSalesBridge, posMirrorSaleId } from '../api/src/pos/pos-sales.bridge.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { InMemoryCommissionStore } from '../api/src/commissions/index.js';
import type { PosSale } from '../api/src/pos/index.js';
import type { Salesperson } from '../api/src/pricing/index.js';
import type { CommissionsPort } from '../api/src/sales/sales.ports.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F2-F1: a venda do PDV é gravada também no domínio de vendas (documento `venda`, origem `pdv`,
 * confirmado) e a comissão sai do motor ÚNICO da C6, com as regras e vendedores da C1:
 *   - os casos do `computeSaleCommission` antigo dão o MESMO valor (regra do item 50 % + geral 10 %
 *     sobre a base com o desconto rateado: 27,00 + 3,60 = 30,60);
 *   - vendedor do PDV (texto) → `salespeople` por nome exato (sem diferenciar maiúscula) ou, sem
 *     vendedor digitado, pelo usuário do operador; nome sem cadastro ou ambíguo → nenhuma comissão e
 *     aviso — nunca comissão para o vendedor errado;
 *   - nada de financeiro nem estoque em dobro: o PDV já lançou os títulos (pos_finance_ledger) e a
 *     baixa de estoque; o espelho NUNCA chama `createForSale`;
 *   - repetir (sincronização offline, outro operador) devolve o mesmo documento, sem comissão em dobro;
 *   - cancelar a venda do PDV cancela o espelho e estorna a comissão.
 */
const scope = { tenantId: 'tenant-f1', companyId: 'empresa-a' };
const CORTE = '7dabba9b-10ab-4be7-9eaa-f2cfa88a7262';
const POMADA = '069854db-e43c-49ca-8c97-8ca3e202697d';
const SALE_ID = '42712d7c-c1bb-4d71-b637-d2f154dd5b11';

function posSale(overrides: Partial<PosSale> = {}): PosSale {
  return {
    id: SALE_ID,
    registerId: '4d257816-d110-44d5-942f-19da27e3ff5d',
    vendor: 'Lucas',
    items: [
      { productId: CORTE, name: 'Corte', unitPrice: 60, quantity: 1 },
      { productId: POMADA, name: 'Pomada', unitPrice: 40, quantity: 1 },
    ],
    discount: 10,
    subtotal: 100,
    total: 90,
    payments: [{ method: 'pix', amount: 50 }, { method: 'dinheiro', amount: 40 }],
    createdAt: '2026-12-02T15:00:00.000Z',
    status: 'concluida',
    synced: true,
    ...overrides,
  };
}

/** A C6 em memória tem a própria transação: a porta abre uma por chamada (no Postgres é a mesma da venda). */
class InMemoryCommissionsPort implements CommissionsPort<unknown> {
  constructor(private readonly service: CommissionsService<unknown>, private readonly store: InMemoryCommissionStore) {}
  onSaleConfirmed(_tx: unknown, sale: SalesDocument): Promise<void> {
    return this.store.transaction(scope, (tx) => this.service.onSaleConfirmed(tx, sale));
  }
  onSaleCancelled(_tx: unknown, saleId: string): Promise<void> {
    return this.store.transaction(scope, (tx) => this.service.onSaleCancelled(tx, saleId));
  }
}

async function buildFixture() {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const store = inMemorySalesStore(salesRepository);
  const receivables = new RecordingReceivablesPort(scope);
  const commissionStore = inMemoryCommissionStore({ pricing });
  const commissionsService = new CommissionsService(commissionStore, { receivables });
  const events: AuditEvent[] = [];

  const corte = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Corte masculino', sku: 'CORTE', unit: 'UN', salePriceCents: 6000,
  }, 'user-dono', { id: CORTE }));
  const pomada = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'produto', format: 'simples', name: 'Pomada modeladora', sku: 'POM', unit: 'UN', salePriceCents: 4000,
  }, 'user-dono', { id: POMADA }));
  const cliente = await parties.create(undefined, scope, { kind: 'pf', roles: ['customer'], name: 'Maria Cliente' }, 'user-dono');
  const fornecedor = await parties.create(undefined, scope, { kind: 'pj', roles: ['supplier'], name: 'Fornecedor' }, 'user-dono');

  const people = await pricing.transaction(async (tx) => {
    const lucas = await pricing.createSalesperson(tx, scope, { name: 'Lucas', userId: 'user-lucas', active: true }, 'user-dono');
    const ana = await pricing.createSalesperson(tx, scope, { name: 'Ana', userId: 'user-operadora', active: true }, 'user-dono');
    await pricing.createCommissionRule(tx, scope, { salespersonId: lucas.id, scope: 'geral', percentBp: 1000, base: 'faturamento', active: true }, 'user-dono');
    await pricing.createCommissionRule(tx, scope, { salespersonId: lucas.id, scope: 'item', itemId: CORTE, percentBp: 5000, base: 'faturamento', active: true }, 'user-dono');
    await pricing.createCommissionRule(tx, scope, { salespersonId: ana.id, scope: 'geral', percentBp: 9900, base: 'faturamento', active: true }, 'user-dono');
    return { lucas, ana };
  });

  const bridge = new PosSalesBridge<unknown>({
    store,
    lookups: { parties, catalog, pricing },
    receivables,
    commissions: new InMemoryCommissionsPort(commissionsService, commissionStore),
    salespeople: { list: (target) => pricing.listSalespeople(target) },
    consumers: {
      ensure: async (target, id, actorId) => {
        if (await parties.get(target, id)) return;
        await parties.create(undefined, target, { id, kind: 'pf', roles: ['customer'], name: 'Consumidor final' }, actorId);
      },
    },
    catalog: catalogRepositoryPosCatalog(catalog),
    today: () => '2026-12-02',
  });
  const audit = async (event: AuditEvent) => { events.push(event); };
  return { bridge, parties, catalog, pricing, salesRepository, store, receivables, commissionStore, commissionsService, events, audit, corte, pomada, cliente, fornecedor, ...people };
}

let f: Awaited<ReturnType<typeof buildFixture>>;
beforeEach(async () => {
  f = await buildFixture();
});

async function entriesOf(saleId: string) {
  return (await f.commissionStore.repository.all(scope, {})).filter((entry) => entry.saleId === saleId);
}

describe('F2-F1: vendedor do PDV (texto) → vendedor do cadastro', () => {
  const people: Salesperson[] = [
    { id: 'sp-lucas', name: 'Lucas', userId: 'user-lucas', active: true },
    { id: 'sp-ana', name: 'Ana Souza', userId: 'user-ana', active: true },
    { id: 'sp-bia-1', name: 'Bia', active: true },
    { id: 'sp-bia-2', name: 'bia', active: true },
    { id: 'sp-velho', name: 'Velho', active: false },
  ];

  it('nome exato (sem diferenciar maiúscula nem espaços nas pontas)', () => {
    expect(resolvePosSalesperson({ vendor: '  lucas ', operatorUserId: 'user-x', salespeople: people })).toEqual({ salesperson: people[0], via: 'nome' });
  });

  it('nome sem cadastro → nenhum vendedor e aviso (nunca o operador no lugar)', () => {
    expect(resolvePosSalesperson({ vendor: 'Lucas Silva', operatorUserId: 'user-lucas', salespeople: people }))
      .toEqual({ salesperson: null, warning: 'vendedor_sem_cadastro' });
  });

  it('dois cadastros com o mesmo nome → ambíguo, nenhum vendedor', () => {
    expect(resolvePosSalesperson({ vendor: 'BIA', operatorUserId: 'user-x', salespeople: people })).toEqual({ salesperson: null, warning: 'vendedor_ambiguo' });
  });

  it('vendedor inativo não recebe', () => {
    expect(resolvePosSalesperson({ vendor: 'Velho', operatorUserId: 'user-x', salespeople: people })).toEqual({ salesperson: null, warning: 'vendedor_sem_cadastro' });
  });

  it('sem vendedor digitado: o vendedor vinculado ao usuário do operador; sem vínculo, ninguém e sem aviso', () => {
    expect(resolvePosSalesperson({ operatorUserId: 'user-ana', salespeople: people })).toEqual({ salesperson: people[1], via: 'operador' });
    expect(resolvePosSalesperson({ operatorUserId: 'user-sem-cadastro', salespeople: people })).toEqual({ salesperson: null, warning: null });
  });
});

describe('F2-F1: venda do PDV → comando de venda', () => {
  it('preço cobrado, desconto do cabeçalho e parcelas pelas formas de pagamento, somando o total ao centavo', () => {
    const command = posSaleToCommissionInput(posSale({
      items: [{ productId: CORTE, name: 'Corte', unitPrice: 33.33, quantity: 3, discount: 0.99 }],
      discount: 1, subtotal: 99, total: 98,
      payments: [{ method: 'credito', amount: 50, installments: 3 }, { method: 'fiado', amount: 48 }],
    }), {
      partyId: 'party-1', salespersonId: 'sp-1', issueDate: '2026-12-02',
      sellables: new Map([[CORTE, { id: CORTE, itemId: CORTE, name: 'Corte', unitPriceCents: 3333, isService: true }]]),
    });
    expect(command).toMatchObject({
      partyId: 'party-1', salespersonId: 'sp-1', issueDate: '2026-12-02', origin: 'pdv', idempotencyKey: `pdv-venda:${SALE_ID}`,
      items: [{ itemId: CORTE, quantity: '3', unitPriceCents: 3333, discountCents: 99 }],
      discount: { type: 'valor', value: 100 },
      installments: [
        { number: 1, dueDate: '2026-12-02', amountCents: 5000, method: 'cartao_credito' },
        { number: 2, dueDate: '2026-12-02', amountCents: 4800, method: 'a_combinar' },
      ],
    });
    expect(JSON.parse(command.internalNotes!)).toEqual({ pdvSaleId: SALE_ID });
  });
});

describe('F2-F1: venda do PDV no domínio de vendas e comissão da C6', () => {
  it('os casos do computeSaleCommission antigo dão o mesmo valor (27,00 + 3,60 = 30,60)', async () => {
    const result = await f.bridge.recordSale({ scope, sale: posSale({ clientId: f.cliente.id }), actorId: 'user-operadora', audit: f.audit });
    expect(result).toMatchObject({ created: true, salespersonId: f.lucas.id, warning: null, salesDocumentId: posMirrorSaleId(scope, SALE_ID) });
    const doc = await f.salesRepository.get(scope, result.salesDocumentId!);
    expect(doc).toMatchObject({ kind: 'venda', status: 'confirmada', origin: 'pdv', partyId: f.cliente.id, salespersonId: f.lucas.id, ownerId: 'user-lucas' });
    expect(doc!.totals.totalCents).toBe(9000);
    const entries = await entriesOf(doc!.id);
    expect(entries.map((entry) => ({ itemId: entry.itemId, baseCents: entry.baseCents, percentBp: entry.percentBp, amountCents: entry.amountCents })).sort((a, b) => b.amountCents - a.amountCents)).toEqual([
      { itemId: CORTE, baseCents: 5400, percentBp: 5000, amountCents: 2700 },
      { itemId: POMADA, baseCents: 3600, percentBp: 1000, amountCents: 360 },
    ]);
    expect(entries.reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(3060);
  });

  it('não lança financeiro em dobro: o espelho nunca chama createForSale', async () => {
    await f.bridge.recordSale({ scope, sale: posSale(), actorId: 'user-operadora', audit: f.audit });
    expect(f.receivables.calls.filter((call) => call.method === 'createForSale')).toEqual([]);
  });

  it('repetir (outro operador, sincronização) devolve o mesmo documento e não duplica comissão', async () => {
    const first = await f.bridge.recordSale({ scope, sale: posSale(), actorId: 'user-operadora', audit: f.audit });
    const again = await f.bridge.recordSale({ scope, sale: posSale(), actorId: 'user-outro', audit: f.audit });
    expect(again).toMatchObject({ created: false, salesDocumentId: first.salesDocumentId });
    expect((await f.salesRepository.list(scope, { page: 1, pageSize: 50 })).total).toBe(1);
    expect(await entriesOf(first.salesDocumentId!)).toHaveLength(2);
  });

  it('vendedor sem cadastro: venda gravada, nenhuma comissão e aviso', async () => {
    const result = await f.bridge.recordSale({ scope, sale: posSale({ vendor: 'Fulano' }), actorId: 'user-operadora', audit: f.audit });
    expect(result).toMatchObject({ created: true, salespersonId: null, warning: 'vendedor_sem_cadastro' });
    const doc = await f.salesRepository.get(scope, result.salesDocumentId!);
    expect(doc!.salespersonId).toBeUndefined();
    expect(await entriesOf(doc!.id)).toEqual([]);
  });

  it('vendedor cadastrado depois da venda: repetir liga o vendedor ao espelho e gera a comissão uma vez', async () => {
    const first = await f.bridge.recordSale({ scope, sale: posSale({ vendor: 'Carla' }), actorId: 'user-operadora', audit: f.audit });
    expect(first).toMatchObject({ salespersonId: null, warning: 'vendedor_sem_cadastro' });
    const carla = await f.pricing.transaction(async (tx) => {
      const person = await f.pricing.createSalesperson(tx, scope, { name: 'Carla', userId: 'user-carla', active: true }, 'user-dono');
      await f.pricing.createCommissionRule(tx, scope, { salespersonId: person.id, scope: 'geral', percentBp: 500, base: 'faturamento', active: true }, 'user-dono');
      return person;
    });
    const again = await f.bridge.recordSale({ scope, sale: posSale({ vendor: 'Carla' }), actorId: 'user-operadora', audit: f.audit });
    expect(again).toMatchObject({ created: false, salesDocumentId: first.salesDocumentId, salespersonId: carla.id, warning: null });
    expect((await f.salesRepository.get(scope, first.salesDocumentId!))!.salespersonId).toBe(carla.id);
    expect((await entriesOf(first.salesDocumentId!)).reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(450);
    await f.bridge.recordSale({ scope, sale: posSale({ vendor: 'Carla' }), actorId: 'user-operadora', audit: f.audit });
    expect(await entriesOf(first.salesDocumentId!)).toHaveLength(2);
    expect(f.events.map((event) => event.action)).toContain('sales.sale.salesperson_from_pos');
  });

  it('sem cliente (ou cliente que não é cliente): consumidor final, criado uma vez por empresa', async () => {
    const first = await f.bridge.recordSale({ scope, sale: posSale({ id: '00000000-0000-4000-8000-000000000001' }), actorId: 'user-operadora', audit: f.audit });
    const second = await f.bridge.recordSale({ scope, sale: posSale({ id: '00000000-0000-4000-8000-000000000002', clientId: f.fornecedor.id }), actorId: 'user-operadora', audit: f.audit });
    const a = await f.salesRepository.get(scope, first.salesDocumentId!);
    const b = await f.salesRepository.get(scope, second.salesDocumentId!);
    expect(a!.partyId).toBe(b!.partyId);
    const consumer = await f.parties.get(scope, a!.partyId);
    expect(consumer).toMatchObject({ name: 'Consumidor final', roles: ['customer'] });
    expect((await f.parties.list(scope, { page: 1, pageSize: 50 })).items.filter((party) => party.name === 'Consumidor final')).toHaveLength(1);
  });

  it('venda cancelada no PDV: espelho cancelado e comissão estornada', async () => {
    const recorded = await f.bridge.recordSale({ scope, sale: posSale(), actorId: 'user-operadora', audit: f.audit });
    const cancelled = await f.bridge.cancelSale({ scope, saleId: SALE_ID, reason: 'Cliente desistiu', actorId: 'user-operadora', audit: f.audit });
    expect(cancelled).toEqual({ cancelled: true, salesDocumentId: recorded.salesDocumentId });
    expect((await f.salesRepository.get(scope, recorded.salesDocumentId!))!.status).toBe('cancelada');
    expect((await entriesOf(recorded.salesDocumentId!)).every((entry) => entry.status === 'estornada')).toBe(true);
    expect(f.events.map((event) => event.action)).toEqual(expect.arrayContaining(['sales.sale.confirm', 'sales.sale.cancel']));
  });

  it('a venda do PDV não se cancela pela tela de Vendas (409 SALE_FROM_POS): cancela-se no caixa', async () => {
    const recorded = await f.bridge.recordSale({ scope, sale: posSale(), actorId: 'user-operadora', audit: f.audit });
    const sales = new SalesService({ store: f.store, lookups: { parties: f.parties, catalog: f.catalog, pricing: f.pricing }, receivables: f.receivables, commissions: { onSaleConfirmed: async () => undefined, onSaleCancelled: async () => undefined } });
    const error = await sales.cancel({ scope, actorId: 'user-dono', canApprove: true, audit: f.audit, authorize: () => undefined }, recorded.salesDocumentId!, { reason: 'pela tela' })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ statusCode: 409, code: 'SALE_FROM_POS' });
    expect((await f.salesRepository.get(scope, recorded.salesDocumentId!))!.status).toBe('confirmada');
    expect((await entriesOf(recorded.salesDocumentId!)).every((entry) => entry.status === 'prevista')).toBe(true);
  });

  it('F4-FIX-DS-C: a marca do caixa nas observações internas do espelho não muda pela tela de Vendas (409 SALE_FROM_POS)', async () => {
    const recorded = await f.bridge.recordSale({ scope, sale: posSale(), actorId: 'user-operadora', audit: f.audit });
    const sales = new SalesService({ store: f.store, lookups: { parties: f.parties, catalog: f.catalog, pricing: f.pricing }, receivables: f.receivables, commissions: { onSaleConfirmed: async () => undefined, onSaleCancelled: async () => undefined } });
    const context = { scope, actorId: 'user-dono', canApprove: true, audit: f.audit, authorize: () => undefined };
    const before = (await f.salesRepository.get(scope, recorded.salesDocumentId!))!.internalNotes;
    for (const internalNotes of ['tirei a marca', '']) {
      const error = await sales.update(context, recorded.salesDocumentId!, { internalNotes }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ statusCode: 409, code: 'SALE_FROM_POS' });
    }
    expect((await f.salesRepository.get(scope, recorded.salesDocumentId!))!.internalNotes).toBe(before);
    // As observações (não internas) continuam livres; e a cancelamento pela tela de Vendas segue recusado.
    await sales.update(context, recorded.salesDocumentId!, { notes: 'entregar na loja' });
    expect((await sales.cancel(context, recorded.salesDocumentId!, { reason: 'pela tela' }).catch((caught: unknown) => caught))).toMatchObject({ code: 'SALE_FROM_POS' });
  });

  it('cancelar venda sem espelho não faz nada', async () => {
    expect(await f.bridge.cancelSale({ scope, saleId: SALE_ID, reason: 'x', actorId: 'user-operadora', audit: f.audit })).toEqual({ cancelled: false, salesDocumentId: null });
  });

  it('venda já cancelada no PDV não vira venda no domínio', async () => {
    const result = await f.bridge.recordSale({ scope, sale: posSale({ status: 'cancelada' }), actorId: 'user-operadora', audit: f.audit });
    expect(result).toMatchObject({ created: false, salesDocumentId: null, skipped: 'venda_cancelada' });
  });
});
