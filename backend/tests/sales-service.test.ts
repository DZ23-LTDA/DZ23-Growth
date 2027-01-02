import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { SalesApiError, SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { SalesContext, SalesDocumentCommand } from '../api/src/sales/sales.service.js';

/*
 * F2-C4: serviço de vendas sem banco (o Postgres real está em sales-concurrency.integration.test.ts),
 * com portas falsas que registram as chamadas:
 *   - orçamento não chama recebíveis; preço do catálogo/tabela quando o pedido não traz preço;
 *   - converter duas vezes (mesma chave ou outra) devolve a MESMA venda e chama createForSale uma vez;
 *   - pedido → faturar confirma a venda; faturar de novo devolve a mesma;
 *   - desconto acima da alçada sem `sales.approve` → 403; com ela grava approvedDiscountBy;
 *   - limite de crédito estourado (ou cliente bloqueado) → 409 e NADA gravado (nem número);
 *   - cancelar com parcela paga → 409 SALE_HAS_PAYMENTS (nada muda); sem paga → cancelForSale e onSaleCancelled;
 *   - falha da porta de recebíveis desfaz a venda inteira (orçamento continua como estava).
 */
const scope = { tenantId: 'tenant-c4', companyId: 'company-a' };
const TODAY = '2026-12-02';

type Fixture = Awaited<ReturnType<typeof buildFixture>>;

async function buildFixture() {
  const partiesRepository = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const store = inMemorySalesStore(salesRepository);
  const receivables = new RecordingReceivablesPort(scope);
  const commissions = new RecordingCommissionsPort();
  const inventory = new RecordingInventoryPort();

  const party = (input: Parameters<InMemoryPartiesRepository['create']>[2]) => partiesRepository.create(undefined, scope, input, 'user-dono');
  const cliente = await party({ kind: 'pj', roles: ['customer'], name: 'Cliente Bom Ltda' });
  const comLimite = await party({ kind: 'pj', roles: ['customer'], name: 'Cliente Com Limite', creditLimitCents: 50000 });
  const bloqueado = await party({ kind: 'pj', roles: ['customer'], name: 'Cliente Bloqueado', creditStatus: 'bloqueado' });
  const fornecedor = await party({ kind: 'pj', roles: ['supplier'], name: 'Fornecedor Só' });
  const inativo = await party({ kind: 'pj', roles: ['customer'], name: 'Cliente Inativo', active: false });

  const lista = await pricing.transaction((tx) => pricing.createPriceList(tx, scope, {
    name: 'Atacado', kind: 'percentual', adjustmentBp: -1000, appliesTo: 'todos', active: true,
  }, 'user-dono'));
  const vendedor = await pricing.transaction((tx) => pricing.createSalesperson(tx, scope, {
    name: 'Vera Vendedora', userId: 'user-vendedor', active: true,
  }, 'user-dono'));
  const semUsuario = await pricing.transaction((tx) => pricing.createSalesperson(tx, scope, { name: 'Balcão', active: true }, 'user-dono'));

  const item = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-1', unit: 'H', salePriceCents: 10000, costPriceCents: 4000,
  }, 'user-dono'));
  const camiseta = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'produto', format: 'com_variacao', name: 'Camiseta', sku: 'CAM', unit: 'UN', salePriceCents: 5000,
    variants: [{ attributes: { cor: 'azul' }, sku: 'CAM-AZ', salePriceCents: 5500 }, { attributes: { cor: 'preta' }, sku: 'CAM-PR', active: false }],
  }, 'user-dono'));
  const parado = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Serviço antigo', sku: 'OLD', unit: 'UN', salePriceCents: 100, active: false,
  }, 'user-dono'));

  const service = new SalesService({
    store,
    lookups: { parties: partiesRepository, catalog, pricing },
    receivables,
    commissions,
    inventory,
    today: () => TODAY,
  });
  return {
    service, store, salesRepository, catalog, receivables, commissions, inventory,
    cliente, comLimite, bloqueado, fornecedor, inativo, lista, vendedor, semUsuario, item, camiseta, parado,
  };
}

let f: Fixture;
let events: AuditEvent[];

function context(overrides: Partial<SalesContext> = {}): SalesContext {
  return {
    scope,
    actorId: 'user-vendedor',
    canApprove: false,
    audit: async (event) => { events.push(event); },
    authorize: () => undefined,
    ...overrides,
  };
}

function quote(overrides: Partial<SalesDocumentCommand> = {}): SalesDocumentCommand {
  return {
    partyId: f.cliente.id,
    items: [{ itemId: f.item.id, quantity: '2', unitPriceCents: 10000 }],
    ...overrides,
  };
}

async function errorOf(promise: Promise<unknown>): Promise<SalesApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SalesApiError) return error;
    throw error;
  }
  throw new Error('esperava erro');
}

beforeEach(async () => {
  f = await buildFixture();
  events = [];
  await f.store.transaction(scope, (tx) => f.salesRepository.saveSettings(tx, scope, { maxDiscountBp: 1000, defaultInstallments: 2, defaultIntervalDays: 30 }, 'user-dono'));
});

describe('F2-C4: criar orçamento, pedido e venda', () => {
  it('orçamento: número, rascunho, validade padrão, preço e descrição do catálogo; não chama recebíveis', async () => {
    const created = await f.service.create(context(), {
      kind: 'orcamento', idempotencyKey: 'orc-0001',
      ...quote({ items: [{ itemId: f.item.id, quantity: '2' }, { itemId: f.camiseta.id, variantId: f.camiseta.variants[0]!.id, quantity: '1' }] }),
    });
    expect(created).toMatchObject({ kind: 'orcamento', number: 1, status: 'rascunho', issueDate: TODAY, validUntil: '2027-01-01', origin: 'manual' });
    expect(created.items.map((line) => [line.description, line.unitPriceCents, line.costCents])).toEqual([
      ['Consultoria', 10000, 4000],
      ['Camiseta (cor: azul)', 5500, undefined],
    ]);
    expect(created.totals.totalCents).toBe(25500);
    expect(f.receivables.calls).toEqual([]);
    expect(f.commissions.confirmed).toEqual([]);
    expect(events.map((event) => event.action)).toEqual(['sales.quote.create']);
  });

  it('preço pela tabela da venda (percentual −10 %) quando o item vem sem preço', async () => {
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-lista', ...quote({ priceListId: f.lista.id, items: [{ itemId: f.item.id, quantity: '1' }] }) });
    expect(created.items[0]!.unitPriceCents).toBe(9000);
    expect(created.priceListId).toBe(f.lista.id);
  });

  it('mesma idempotencyKey devolve o mesmo documento, sem segundo número nem segunda auditoria', async () => {
    const first = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-repetido', ...quote() });
    const again = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-repetido', ...quote() });
    expect(again.id).toBe(first.id);
    expect(events).toHaveLength(1);
    const next = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-outro-1', ...quote() });
    expect(next.number).toBe(2);
  });

  it('dono: o usuário do vendedor quando houver; senão quem criou', async () => {
    const own = await f.service.create(context({ actorId: 'user-gerente' }), { kind: 'orcamento', idempotencyKey: 'orc-dono-1', ...quote({ salespersonId: f.vendedor.id }) });
    expect(own.ownerId).toBe('user-vendedor');
    const counter = await f.service.create(context({ actorId: 'user-gerente' }), { kind: 'orcamento', idempotencyKey: 'orc-dono-2', ...quote({ salespersonId: f.semUsuario.id }) });
    expect(counter.ownerId).toBe('user-gerente');
  });

  it('confere o dono pelo perfil ("só os seus" não cria documento de outro dono)', async () => {
    const seen: Array<[string, string]> = [];
    const denying = context({
      actorId: 'user-gerente',
      authorize: (ownerId, action) => {
        seen.push([ownerId, action]);
        if (ownerId !== 'user-gerente') throw new SalesApiError(403, 'ACCESS_OWN_ONLY', 'só os seus');
      },
    });
    const error = await errorOf(f.service.create(denying, { kind: 'orcamento', idempotencyKey: 'orc-dono-3', ...quote({ salespersonId: f.vendedor.id }) }));
    expect(error.statusCode).toBe(403);
    expect(seen).toEqual([['user-vendedor', 'create']]);
    expect((await f.service.list(scope, {})).total).toBe(0);
  });

  it('recusa cliente que não é cliente, inativo, item inativo, variação de outro item e vendedor inexistente', async () => {
    expect((await errorOf(f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-erro-1', ...quote({ partyId: f.fornecedor.id }) })))).toMatchObject({ statusCode: 422, code: 'SALES_PARTY_NOT_CUSTOMER' });
    expect((await errorOf(f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-erro-2', ...quote({ partyId: f.inativo.id }) })))).toMatchObject({ statusCode: 422, code: 'SALES_PARTY_NOT_CUSTOMER' });
    expect((await errorOf(f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-erro-3', ...quote({ items: [{ itemId: f.parado.id, quantity: '1' }] }) })))).toMatchObject({ statusCode: 422, code: 'SALES_ITEM_INACTIVE' });
    expect((await errorOf(f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-erro-4', ...quote({ items: [{ itemId: f.camiseta.id, variantId: f.camiseta.variants[1]!.id, quantity: '1' }] }) })))).toMatchObject({ statusCode: 422, code: 'SALES_ITEM_INACTIVE' });
    expect((await errorOf(f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-erro-5', ...quote({ items: [{ itemId: f.item.id, variantId: f.camiseta.variants[0]!.id, quantity: '1' }] }) })))).toMatchObject({ statusCode: 422, code: 'SALES_ITEM_NOT_FOUND' });
    expect((await errorOf(f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-erro-6', ...quote({ salespersonId: f.cliente.id }) })))).toMatchObject({ statusCode: 422, code: 'SALES_SALESPERSON_NOT_FOUND' });
    expect((await f.service.list(scope, {})).total).toBe(0);
  });

  it('venda direta nasce confirmada, com parcelas padrão, recebíveis, comissão e estoque na mesma transação', async () => {
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-0001', ...quote() });
    expect(sale).toMatchObject({ kind: 'venda', number: 1, status: 'confirmada' });
    expect(sale.installments).toEqual([
      { number: 1, dueDate: '2027-01-01', amountCents: 10000, method: 'a_combinar' },
      { number: 2, dueDate: '2027-01-31', amountCents: 10000, method: 'a_combinar' },
    ]);
    expect(f.receivables.calls).toEqual([{ method: 'createForSale', saleId: sale.id, effectKey: `sale:${sale.id}:receivables` }]);
    expect(f.commissions.confirmed).toEqual([sale.id]);
    expect(f.inventory.confirmed).toEqual([sale.id]);
    expect(events.map((event) => event.action)).toEqual(['sales.sale.confirm']);
  });
});

describe('F2-C4: orçamento → venda em 1 clique', () => {
  it('converter duas vezes devolve a mesma venda e chama createForSale uma vez', async () => {
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-conv-1', ...quote({ salespersonId: f.vendedor.id, costCenterId: 'cc-1', notes: 'Entrega rápida' }) });
    const sale = await f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: 'conv-0001' });
    const again = await f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: 'conv-0001' });
    const otherKey = await f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: 'conv-0002' });
    expect(again.id).toBe(sale.id);
    expect(otherKey.id).toBe(sale.id);
    expect(sale).toMatchObject({
      kind: 'venda', status: 'confirmada', sourceDocumentId: created.id, salespersonId: f.vendedor.id, costCenterId: 'cc-1',
      notes: 'Entrega rápida', ownerId: 'user-vendedor',
    });
    expect(sale.items.map((line) => [line.itemId, line.quantity, line.unitPriceCents])).toEqual([[f.item.id, '2', 10000]]);
    expect(f.receivables.creates()).toBe(1);
    expect(f.receivables.countForSale(sale.id)).toBe(2);
    expect(f.commissions.confirmed).toEqual([sale.id]);
    const source = await f.service.get(scope, created.id);
    expect(source?.status).toBe('convertido');
    const history = await f.salesRepository.listEvents(scope, created.id);
    expect(history.map((event) => event.toStatus)).toEqual(['rascunho', 'aprovado', 'convertido']);
    expect(events.map((event) => event.action)).toEqual(['sales.quote.create', 'sales.quote.convert', 'sales.sale.confirm']);
  });

  it('conversões simultâneas (chaves diferentes) devolvem a mesma venda; edição simultânea → 409 SALES_DOCUMENT_CHANGED', async () => {
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-conc-1', ...quote() });
    const results = await Promise.all(Array.from({ length: 5 }, (_, index) => f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: `conc-${index}-chave` })));
    expect(new Set(results.map((sale) => sale.id)).size).toBe(1);
    expect(f.receivables.creates()).toBe(1);

    const other = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-conc-2', ...quote() });
    const edits = await Promise.allSettled([
      f.service.update(context(), other.id, { notes: 'primeira' }),
      f.service.update(context(), other.id, { notes: 'segunda' }),
    ]);
    expect(edits.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect((edits[1] as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, code: 'SALES_DOCUMENT_CHANGED' });
    expect((await f.service.get(scope, other.id))?.notes).toBe('primeira');
  });

  it('usa as parcelas do pedido de conversão quando vêm (e confere a soma)', async () => {
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-conv-2', ...quote() });
    const mismatch = await errorOf(f.service.convert(context(), created.id, {
      to: 'venda', idempotencyKey: 'conv-parc-1', installments: [{ number: 1, dueDate: '2026-12-10', amountCents: 19999, method: 'pix' }],
    }));
    expect(mismatch).toMatchObject({ statusCode: 422, code: 'SALES_INSTALLMENTS_MISMATCH' });
    expect((await f.service.get(scope, created.id))?.status).toBe('rascunho');
    const sale = await f.service.convert(context(), created.id, {
      to: 'venda', idempotencyKey: 'conv-parc-2', installments: [{ number: 1, dueDate: '2026-12-10', amountCents: 20000, method: 'pix' }],
    });
    expect(sale.installments).toEqual([{ number: 1, dueDate: '2026-12-10', amountCents: 20000, method: 'pix' }]);
  });

  it('orçamento → pedido → faturar confirma a venda; faturar de novo devolve a mesma', async () => {
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-ped-1', ...quote() });
    const order = await f.service.convert(context(), created.id, { to: 'pedido', idempotencyKey: 'conv-ped-1' });
    expect(order).toMatchObject({ kind: 'pedido', status: 'aberto', number: 1, sourceDocumentId: created.id });
    expect(f.receivables.creates()).toBe(0);
    const sale = await f.service.invoiceOrder(context(), order.id, { idempotencyKey: 'fat-0001' });
    const again = await f.service.invoiceOrder(context(), order.id, { idempotencyKey: 'fat-0002' });
    expect(again.id).toBe(sale.id);
    expect(sale).toMatchObject({ kind: 'venda', status: 'confirmada', sourceDocumentId: order.id });
    expect((await f.service.get(scope, order.id))?.status).toBe('faturado');
    expect(f.receivables.creates()).toBe(1);
    // Orçamento já convertido em pedido não vira venda de novo.
    expect(await errorOf(f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: 'conv-ped-2' }))).toMatchObject({ statusCode: 409, code: 'SALES_INVALID_TRANSITION' });
  });

  it('falha da porta de recebíveis desfaz a venda inteira (orçamento continua rascunho, número volta)', async () => {
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-falha-1', ...quote() });
    f.receivables.failNextCreate = new Error('financeiro fora do ar');
    await expect(f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: 'conv-falha-1' })).rejects.toThrow('financeiro fora do ar');
    expect((await f.service.get(scope, created.id))?.status).toBe('rascunho');
    expect((await f.service.list(scope, { kind: 'venda' })).total).toBe(0);
    expect(f.commissions.confirmed).toEqual([]);
    const sale = await f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: 'conv-falha-2' });
    expect(sale.number).toBe(1);
  });
});

describe('F2-C4: alçada de desconto', () => {
  const discounted = () => quote({ discount: { type: 'percentual', value: 2000 } });

  it('desconto de 20 % com limite de 10 % e sem aprovar → 403 e nada gravado', async () => {
    const error = await errorOf(f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-desc-1', ...discounted() }));
    expect(error).toMatchObject({ statusCode: 403, code: 'SALES_DISCOUNT_APPROVAL_REQUIRED' });
    expect(error.message).toContain('Peça a quem aprova descontos');
    expect((await f.service.list(scope, {})).total).toBe(0);
  });

  it('desconto da linha também conta para a alçada', async () => {
    const error = await errorOf(f.service.create(context(), {
      kind: 'orcamento', idempotencyKey: 'orc-desc-linha', ...quote({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 10000, discountCents: 1500 }] }),
    }));
    expect(error.code).toBe('SALES_DISCOUNT_APPROVAL_REQUIRED');
    const ok = await f.service.create(context(), {
      kind: 'orcamento', idempotencyKey: 'orc-desc-limite', ...quote({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 10000, discountCents: 1000 }] }),
    });
    expect(ok.approvedDiscountBy).toBeUndefined();
  });

  it('com `sales.approve` grava approvedDiscountBy; a conversão herda a aprovação', async () => {
    const approved = await f.service.create(context({ actorId: 'user-gerente', canApprove: true }), { kind: 'orcamento', idempotencyKey: 'orc-desc-2', ...discounted() });
    expect(approved.approvedDiscountBy).toBe('user-gerente');
    const sale = await f.service.convert(context(), approved.id, { to: 'venda', idempotencyKey: 'conv-desc-2' });
    expect(sale.approvedDiscountBy).toBe('user-gerente');
    expect(sale.totals.discountCents).toBe(4000);
  });

  it('editar o desconto para cima sem aprovar → 403; voltar para dentro do limite limpa a aprovação', async () => {
    const created = await f.service.create(context({ canApprove: true, actorId: 'user-gerente' }), { kind: 'orcamento', idempotencyKey: 'orc-desc-3', ...discounted() });
    const raised = await errorOf(f.service.update(context(), created.id, { discount: { type: 'percentual', value: 3000 }, version: created.version }));
    expect(raised.code).toBe('SALES_DISCOUNT_APPROVAL_REQUIRED');
    const lowered = await f.service.update(context(), created.id, { discount: { type: 'percentual', value: 500 }, version: created.version });
    expect(lowered.approvedDiscountBy).toBeUndefined();
  });

  describe('a aprovação vale para o cliente, os itens, as quantidades e os preços aprovados', () => {
    const REFUSED = { statusCode: 403, code: 'SALES_DISCOUNT_APPROVAL_REQUIRED' };
    const manager = () => context({ actorId: 'user-gerente', canApprove: true });
    const approvedPrice = (kind: 'orcamento' | 'pedido', key: string) => f.service.create(manager(), {
      kind, idempotencyKey: key, ...quote({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 1000 }] }),
    });
    const stored = async (id: string) => (await f.service.get(scope, id))!;

    it.each(['orcamento', 'pedido'] as const)('duplicar %s com preço aprovado pede a aprovação de quem duplica', async (kind) => {
      const source = await approvedPrice(kind, 'apr-dup');
      const refused = await errorOf(f.service.duplicate(context(), source.id, { idempotencyKey: 'dup-vendedor' }));
      expect(refused).toMatchObject(REFUSED);
      expect(refused.message).toContain('cópia');
      expect((await f.service.list(scope, {})).total).toBe(1);
      const copy = await f.service.duplicate(context({ actorId: 'user-dono', canApprove: true }), source.id, { idempotencyKey: 'dup-dono' });
      expect(copy.approvedDiscountBy).toBe('user-dono');
    });

    it('duplicar a venda que herdou a aprovação também pede aprovação', async () => {
      const source = await approvedPrice('orcamento', 'apr-venda');
      const sale = await f.service.convert(context(), source.id, { to: 'venda', idempotencyKey: 'apr-venda-conv' });
      expect(sale.approvedDiscountBy).toBe('user-gerente');
      expect(await errorOf(f.service.duplicate(context(), sale.id, {}))).toMatchObject(REFUSED);
    });

    it.each(['orcamento', 'pedido'] as const)('trocar o cliente de %s aprovado pede nova aprovação; quem aprova troca e assina', async (kind) => {
      const source = await approvedPrice(kind, 'apr-cliente');
      expect(await errorOf(f.service.update(context(), source.id, { partyId: f.comLimite.id, version: source.version }))).toMatchObject(REFUSED);
      expect(await stored(source.id)).toMatchObject({ partyId: f.cliente.id, approvedDiscountBy: 'user-gerente' });
      const changed = await f.service.update(context({ actorId: 'user-dono', canApprove: true }), source.id, { partyId: f.comLimite.id, version: source.version });
      expect(changed).toMatchObject({ partyId: f.comLimite.id, approvedDiscountBy: 'user-dono' });
    });

    it('trocar só a tabela de preço também mede de novo; o mesmo cliente e as observações mantêm a aprovação', async () => {
      const source = await approvedPrice('orcamento', 'apr-tabela');
      expect(await errorOf(f.service.update(context(), source.id, { priceListId: f.lista.id, version: source.version }))).toMatchObject(REFUSED);
      const same = await f.service.update(context(), source.id, { partyId: f.cliente.id, notes: 'Entregar cedo', version: source.version });
      expect(same.approvedDiscountBy).toBe('user-gerente');
    });

    it.each([
      ['item', () => ({ itemId: f.camiseta.id, variantId: f.camiseta.variants[0]!.id, quantity: '1', unitPriceCents: 1000 })],
      ['quantidade', () => ({ itemId: f.item.id, quantity: '50', unitPriceCents: 1000 })],
      ['preço', () => ({ itemId: f.item.id, quantity: '1', unitPriceCents: 500 })],
    ])('mudar %s depois de aprovado pede nova aprovação', async (_name, line) => {
      const source = await approvedPrice('orcamento', 'apr-linha');
      await f.service.setQuoteStatus(context(), source.id, 'aprovado');
      const current = await stored(source.id);
      expect(await errorOf(f.service.update(context(), source.id, { items: [line()], version: current.version }))).toMatchObject(REFUSED);
      expect((await stored(source.id)).items).toEqual(current.items);
    });

    it('item que saiu do catálogo não deixa o preço aprovado seguir para outro cliente nem para outro desconto', async () => {
      const source = await approvedPrice('orcamento', 'apr-inativo');
      await f.catalog.transaction((tx) => f.catalog.update(tx, scope, f.item.id, { active: false }, 'user-dono'));
      expect(await errorOf(f.service.update(context(), source.id, { partyId: f.comLimite.id, version: source.version }))).toMatchObject(REFUSED);
      expect(await errorOf(f.service.update(context(), source.id, { discount: { type: 'percentual', value: 100 }, version: source.version }))).toMatchObject(REFUSED);
    });

    it('a venda e o pedido saem do documento como ele está: sem aprovação vigente não há conversão com o preço antigo', async () => {
      const source = await approvedPrice('orcamento', 'apr-conv');
      const raised = await f.service.update(context(), source.id, { items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 10000 }], version: source.version });
      expect(raised.approvedDiscountBy).toBeUndefined();
      const order = await f.service.convert(context(), source.id, { to: 'pedido', idempotencyKey: 'apr-conv-pedido' });
      expect(order.approvedDiscountBy).toBeUndefined();
      expect(await errorOf(f.service.update(context(), order.id, { items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 1000 }], version: order.version }))).toMatchObject(REFUSED);
      const sale = await f.service.invoiceOrder(context(), order.id, { idempotencyKey: 'apr-conv-venda' });
      expect(sale).toMatchObject({ partyId: f.cliente.id, totals: { totalCents: 10000 } });
    });

    it('dentro do limite o vendedor duplica e troca o cliente sem pedir nada', async () => {
      const source = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'apr-livre', ...quote({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 9500 }] }) });
      const copy = await f.service.duplicate(context(), source.id, {});
      const changed = await f.service.update(context(), copy.id, { partyId: f.comLimite.id, version: copy.version });
      expect(changed.partyId).toBe(f.comLimite.id);
      expect(changed.approvedDiscountBy).toBeUndefined();
    });
  });
});

describe('F2-C4: limite de crédito na confirmação', () => {
  it('estourado → 409 CREDIT_LIMIT_EXCEEDED com valores; nada gravado, número não consumido', async () => {
    f.receivables.addOpen(f.comLimite.id, 40000);
    const error = await errorOf(f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-limite-1', ...quote({ partyId: f.comLimite.id }) }));
    expect(error).toMatchObject({ statusCode: 409, code: 'CREDIT_LIMIT_EXCEEDED', details: { openCents: 40000, limitCents: 50000 } });
    expect((await f.service.list(scope, {})).total).toBe(0);
    expect(f.receivables.creates()).toBe(0);
    expect(events).toEqual([]);
    const ok = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-limite-2', ...quote({ partyId: f.comLimite.id, items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 10000 }] }) });
    expect(ok.number).toBe(1);
  });

  it('orçamento não confere crédito; a conversão confere', async () => {
    f.receivables.addOpen(f.comLimite.id, 40000);
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-limite-1', ...quote({ partyId: f.comLimite.id }) });
    const error = await errorOf(f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: 'conv-limite-1' }));
    expect(error.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect((await f.service.get(scope, created.id))?.status).toBe('rascunho');
  });

  it('liberar acima do limite exige overrideCreditLimit E `sales.approve` (auditado)', async () => {
    f.receivables.addOpen(f.comLimite.id, 40000);
    const withoutApprove = await errorOf(f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-libera-1', overrideCreditLimit: true, ...quote({ partyId: f.comLimite.id }) }));
    expect(withoutApprove.code).toBe('CREDIT_LIMIT_EXCEEDED');
    const sale = await f.service.create(context({ canApprove: true, actorId: 'user-gerente' }), { kind: 'venda', idempotencyKey: 'venda-libera-2', overrideCreditLimit: true, ...quote({ partyId: f.comLimite.id }) });
    expect(sale.status).toBe('confirmada');
    expect(events.map((event) => event.action)).toEqual(['sales.credit_limit.override', 'sales.sale.confirm']);
    expect(events[0]!.after).toMatchObject({ openCents: 40000, limitCents: 50000, totalCents: 20000 });
  });

  it('cliente com crédito bloqueado → 409 com o motivo', async () => {
    const error = await errorOf(f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-bloq-1', ...quote({ partyId: f.bloqueado.id }) }));
    expect(error).toMatchObject({ statusCode: 409, code: 'CREDIT_LIMIT_EXCEEDED', details: { reason: 'credito_bloqueado' } });
  });
});

describe('F2-C4: cancelar, status, editar e duplicar', () => {
  it('cancelar venda com parcela paga → 409 SALE_HAS_PAYMENTS e nada muda', async () => {
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-canc-1', ...quote() });
    f.receivables.markPaid(sale.id, 1);
    const error = await errorOf(f.service.cancel(context(), sale.id, { reason: 'Cliente desistiu' }));
    expect(error).toMatchObject({ statusCode: 409, code: 'SALE_HAS_PAYMENTS' });
    expect(error.message).toContain('Estorne o recebimento no Financeiro primeiro');
    expect((await f.service.get(scope, sale.id))?.status).toBe('confirmada');
    expect(f.commissions.cancelled).toEqual([]);
  });

  it('cancelar venda sem parcela paga chama cancelForSale e onSaleCancelled', async () => {
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-canc-2', ...quote() });
    const cancelled = await f.service.cancel(context(), sale.id, { reason: 'Cliente desistiu' });
    expect(cancelled.status).toBe('cancelada');
    expect(f.receivables.calls.at(-1)).toEqual({ method: 'cancelForSale', saleId: sale.id, reason: 'Cliente desistiu' });
    expect(f.commissions.cancelled).toEqual([sale.id]);
    expect(f.inventory.cancelled).toEqual([sale.id]);
    expect(events.at(-1)?.action).toBe('sales.sale.cancel');
    // F2-FIX6: repetir o cancelamento devolve a venda já cancelada (idempotente), sem novo efeito.
    expect(await f.service.cancel(context(), sale.id, { reason: 'De novo' })).toMatchObject({ id: sale.id, status: 'cancelada' });
    expect(f.commissions.cancelled).toEqual([sale.id]);
  });

  it('cancelar pedido não chama recebíveis; orçamento não se cancela (é recusado)', async () => {
    const order = await f.service.create(context(), { kind: 'pedido', idempotencyKey: 'ped-canc-1', ...quote() });
    expect((await f.service.cancel(context(), order.id, { reason: 'Sem estoque' })).status).toBe('cancelado');
    expect(f.receivables.calls).toEqual([]);
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-canc-1', ...quote() });
    expect(await errorOf(f.service.cancel(context(), created.id, { reason: 'x' }))).toMatchObject({ statusCode: 409, code: 'SALES_INVALID_TRANSITION' });
  });

  it('status do orçamento segue a tabela; convertido → aprovado é recusado', async () => {
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-status-1', ...quote() });
    expect((await f.service.setQuoteStatus(context(), created.id, 'enviado')).status).toBe('enviado');
    expect((await f.service.setQuoteStatus(context(), created.id, 'recusado')).status).toBe('recusado');
    expect(await errorOf(f.service.setQuoteStatus(context(), created.id, 'aprovado'))).toMatchObject({ statusCode: 409, code: 'SALES_INVALID_TRANSITION' });
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-status-1', ...quote() });
    expect(await errorOf(f.service.setQuoteStatus(context(), sale.id, 'aprovado'))).toMatchObject({ statusCode: 409, code: 'SALES_INVALID_TRANSITION' });
    expect(events.filter((event) => event.action === 'sales.quote.status')).toHaveLength(2);
  });

  it('venda confirmada: só observações mudam (SALE_LOCKED no resto; F2-FIX16: vendedor também)', async () => {
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-edit-1', ...quote() });
    expect(await errorOf(f.service.update(context(), sale.id, { freightCents: 100 }))).toMatchObject({ statusCode: 409, code: 'SALE_LOCKED' });
    const noted = await f.service.update(context(), sale.id, { notes: 'Entregue', internalNotes: 'ok' });
    expect(noted).toMatchObject({ notes: 'Entregue', internalNotes: 'ok', status: 'confirmada' });
    expect(events.at(-1)?.action).toBe('sales.document.update');
    expect(await errorOf(f.service.update(context(), sale.id, {}))).toMatchObject({ statusCode: 400, code: 'SALES_PATCH_EMPTY' });
  });

  it('editar orçamento recalcula; trocar o vendedor troca o dono', async () => {
    const created = await f.service.create(context({ actorId: 'user-gerente' }), { kind: 'orcamento', idempotencyKey: 'orc-edit-1', ...quote() });
    expect(created.ownerId).toBe('user-gerente');
    const changed = await f.service.update(context({ actorId: 'user-gerente' }), created.id, { salespersonId: f.vendedor.id, items: [{ itemId: f.item.id, quantity: '3' }], version: created.version });
    expect(changed.ownerId).toBe('user-vendedor');
    expect(changed.totals.totalCents).toBe(30000);
  });

  describe('FIX-REV-E: tela velha e orçamento já aprovado', () => {
    const price = (unitPriceCents: number) => ({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents }] });

    it('valor sem versão → 400; versão velha → 409 com quem mudou e o que vale agora; observação passa sem versão', async () => {
      const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-reve-1', ...quote() });
      expect(await errorOf(f.service.update(context(), created.id, { freightCents: 100 }))).toMatchObject({ statusCode: 400, code: 'SALES_VERSION_REQUIRED', details: { fields: ['version'] } });
      const changed = await f.service.update(context({ actorId: 'user-gerente' }), created.id, { freightCents: 500, version: created.version });
      expect(changed.version).not.toBe(created.version);
      expect(await errorOf(f.service.update(context(), created.id, { freightCents: 0, version: created.version }))).toMatchObject({
        statusCode: 409, code: 'SALES_DOCUMENT_CHANGED', details: { changedBy: 'outra_pessoa', current: { totalCents: changed.totals.totalCents } },
      });
      expect((await f.service.update(context(), created.id, { notes: 'Ligar antes' })).freightCents).toBe(500);
    });

    it('aprovado: mudar o valor volta a aguardar a aprovação e fica na trilha; mudar só a observação mantém', async () => {
      const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-reve-2', ...quote() });
      await f.service.setQuoteStatus(context(), created.id, 'enviado');
      const approved = await f.service.setQuoteStatus(context(), created.id, 'aprovado');
      const noted = await f.service.update(context(), created.id, { notes: 'x', version: approved.version });
      expect(noted.status).toBe('aprovado');
      const changed = await f.service.update(context(), created.id, { ...price(12000), version: noted.version });
      expect(changed).toMatchObject({ status: 'enviado', totals: { totalCents: 12000 } });
      expect(events.some((event) => event.action === 'sales.quote.reopen')).toBe(true);
    });

    it('aprovado: mandar os mesmos valores não derruba a aprovação', async () => {
      const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-reve-3', ...quote({ items: price(10000).items }) });
      await f.service.setQuoteStatus(context(), created.id, 'enviado');
      const approved = await f.service.setQuoteStatus(context(), created.id, 'aprovado');
      expect((await f.service.update(context(), created.id, { ...price(10000), version: approved.version })).status).toBe('aprovado');
    });

    it('converter com a versão velha → 409 e nenhuma venda nasce; sem versão segue como antes', async () => {
      const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-reve-4', ...quote() });
      await f.service.update(context(), created.id, { freightCents: 700, version: created.version });
      expect(await errorOf(f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: 'conv-reve-4', version: created.version }))).toMatchObject({ statusCode: 409, code: 'SALES_DOCUMENT_CHANGED' });
      expect(f.receivables.creates()).toBe(0);
      expect((await f.service.convert(context(), created.id, { to: 'venda', idempotencyKey: 'conv-reve-5' })).kind).toBe('venda');
    });
  });

  it('duplicar: orçamento e pedido viram novo rascunho do mesmo tipo; venda vira orçamento (nunca nova cobrança)', async () => {
    const created = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'orc-dup-1', ...quote() });
    await f.service.setQuoteStatus(context(), created.id, 'enviado');
    const copy = await f.service.duplicate(context(), created.id, {});
    expect(copy).toMatchObject({ kind: 'orcamento', status: 'rascunho', number: 2 });
    expect(copy.sourceDocumentId).toBeUndefined();
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'venda-dup-1', ...quote() });
    const fromSale = await f.service.duplicate(context(), sale.id, { idempotencyKey: 'dup-venda-1' });
    const again = await f.service.duplicate(context(), sale.id, { idempotencyKey: 'dup-venda-1' });
    expect(fromSale).toMatchObject({ kind: 'orcamento', status: 'rascunho' });
    expect(again.id).toBe(fromSale.id);
    expect(f.receivables.creates()).toBe(1);
  });

  it('venda vinda de outro domínio (contrato/funil) na transação de quem chama', async () => {
    const sale = await f.store.transaction(scope, (tx) => f.service.createConfirmedSaleInTransaction(tx, context({ actorId: 'sistema-contratos' }), {
      ...quote(), origin: 'contrato', contractId: '6f1f5f8e-8d3f-4d0b-9b8a-1c2d3e4f5a6b', idempotencyKey: 'contrato-2026-12',
    }));
    expect(sale).toMatchObject({ kind: 'venda', status: 'confirmada', origin: 'contrato' });
    expect(f.receivables.creates()).toBe(1);
    const replay = await f.store.transaction(scope, (tx) => f.service.createConfirmedSaleInTransaction(tx, context({ actorId: 'sistema-contratos' }), {
      ...quote(), origin: 'contrato', idempotencyKey: 'contrato-2026-12',
    }));
    expect(replay.id).toBe(sale.id);
    expect(f.receivables.creates()).toBe(1);
  });
});
