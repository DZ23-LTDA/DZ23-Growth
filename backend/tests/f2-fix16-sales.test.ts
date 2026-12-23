import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { SalesApiError, SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { SALE_CONFIRMED_EDITABLE_FIELDS } from '../shared/src/sales.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { SalesContext, SalesDocumentCommand } from '../api/src/sales/sales.service.js';

/*
 * F2-FIX16 (revisão final Opus da F2), sem banco:
 *   I-1  a alçada de desconto mede o desconto EFETIVO da linha contra o preço de referência (tabela de
 *        preço do cliente/da venda, variação ou item, o mesmo que o formulário sugere) — preço digitado
 *        abaixo da referência é desconto. Alçada 10 %, item de R$ 100 vendido a R$ 50 → 403.
 *   I-2  vendedor de documento travado não muda (409 SALE_LOCKED); em documento editável, atribuir a
 *        um colega exige poder editar o documento do novo dono ("só os seus" → 403).
 *   M-5  a mesma idempotencyKey com corpo diferente → 422 IDEMPOTENCY_KEY_REUSED (o mesmo corpo devolve
 *        o documento já criado, como antes).
 */
const scope = { tenantId: 'tenant-fix16', companyId: 'company-fix16' };
const TODAY = '2026-12-02';

async function buildFixture() {
  const partiesRepository = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const store = inMemorySalesStore(salesRepository);
  const receivables = new RecordingReceivablesPort(scope);
  const commissions = new RecordingCommissionsPort();
  const inventory = new RecordingInventoryPort();
  const item = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-FIX16', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const outro = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Treinamento', sku: 'TREI-FIX16', unit: 'H', salePriceCents: 20000,
  }, 'user-dono'));
  const atacado = await pricing.transaction((tx) => pricing.createPriceList(tx, scope, {
    name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true, items: [{ itemId: item.id, priceCents: 8000 }],
  } as never, 'user-dono'));
  const cliente = await partiesRepository.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente FIX16 Ltda' }, 'user-dono');
  const clienteAtacado = await partiesRepository.create(undefined, scope, {
    kind: 'pj', roles: ['customer'], name: 'Cliente Atacado FIX16', defaultPriceListId: atacado.id,
  }, 'user-dono');
  const vera = await pricing.transaction((tx) => pricing.createSalesperson(tx, scope, { name: 'Vera', userId: 'user-vendedor', active: true }, 'user-dono'));
  const colega = await pricing.transaction((tx) => pricing.createSalesperson(tx, scope, { name: 'Caio', userId: 'user-colega', active: true }, 'user-dono'));
  const service = new SalesService({ store, lookups: { parties: partiesRepository, catalog, pricing }, receivables, commissions, inventory, today: () => TODAY });
  await store.transaction(scope, (tx) => salesRepository.saveSettings(tx, scope, { maxDiscountBp: 1000, defaultInstallments: 1, defaultIntervalDays: 30 }, 'user-dono'));
  return { service, store, receivables, commissions, cliente, clienteAtacado, vera, colega, item, outro, atacado };
}

let f: Awaited<ReturnType<typeof buildFixture>>;
let events: AuditEvent[];

function context(overrides: Partial<SalesContext> = {}): SalesContext {
  return { scope, actorId: 'user-vendedor', canApprove: false, audit: async (event) => { events.push(event); }, authorize: () => undefined, ...overrides };
}

/** "Só os seus": quem age só cria/edita/vê documento cujo dono é ele mesmo. */
function ownOnly(actorId = 'user-vendedor'): SalesContext {
  return context({
    actorId,
    authorize: (ownerId) => {
      if (ownerId !== actorId) throw new SalesApiError(403, 'ACCESS_OWN_ONLY', 'Só os seus.');
    },
  });
}

function doc(overrides: Partial<SalesDocumentCommand> = {}): SalesDocumentCommand {
  return { partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '1' }], ...overrides };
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
});

describe('F2-FIX16 I-1: alçada contra o preço de referência', () => {
  it('cenário do parecer: alçada 10 %, item de R$ 100 vendido a R$ 50 sem desconto e sem sales.approve → 403, nada gravado', async () => {
    const error = await errorOf(f.service.create(context(), {
      kind: 'venda', idempotencyKey: 'fix16-preco-50', ...doc({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 5000 }] }),
    }));
    expect(error).toMatchObject({ statusCode: 403, code: 'SALES_DISCOUNT_APPROVAL_REQUIRED', details: { maxDiscountBp: 1000 } });
    expect(f.receivables.creates()).toBe(0);
    expect(f.commissions.confirmed).toEqual([]);
    expect((await f.service.list(scope, {})).items).toHaveLength(0);
  });

  it('o mesmo preço também é recusado em orçamento e pedido (não só na venda)', async () => {
    for (const kind of ['orcamento', 'pedido'] as const) {
      const error = await errorOf(f.service.create(context(), {
        kind, idempotencyKey: `fix16-preco-50-${kind}`, ...doc({ items: [{ itemId: f.item.id, quantity: '2', unitPriceCents: 5000 }] }),
      }));
      expect(error).toMatchObject({ statusCode: 403, code: 'SALES_DISCOUNT_APPROVAL_REQUIRED' });
    }
  });

  it('com sales.approve passa e grava quem aprovou; a comissão sai sobre o valor real (R$ 50)', async () => {
    const sale = await f.service.create(context({ canApprove: true, actorId: 'user-gerente' }), {
      kind: 'venda', idempotencyKey: 'fix16-preco-50-ok', ...doc({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 5000 }] }),
    });
    expect(sale).toMatchObject({ status: 'confirmada', approvedDiscountBy: 'user-gerente', totals: { totalCents: 5000 } });
    expect(f.commissions.confirmed).toEqual([sale.id]);
  });

  it('preço digitado dentro da alçada (R$ 95 = 5 %) passa sem aprovação', async () => {
    const sale = await f.service.create(context(), {
      kind: 'venda', idempotencyKey: 'fix16-preco-95', ...doc({ items: [{ itemId: f.item.id, quantity: '3', unitPriceCents: 9500 }] }),
    });
    expect(sale.approvedDiscountBy).toBeUndefined();
    expect(sale.totals.totalCents).toBe(28500);
  });

  it('preço digitado + desconto da linha + desconto do cabeçalho rateado somam (R$ 95 − R$ 3 − 3 % → 403)', async () => {
    const error = await errorOf(f.service.create(context(), {
      kind: 'orcamento', idempotencyKey: 'fix16-soma', ...doc({
        items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 9500, discountCents: 300 }],
        discount: { type: 'percentual', value: 300 },
      }),
    }));
    expect(error).toMatchObject({ statusCode: 403, code: 'SALES_DISCOUNT_APPROVAL_REQUIRED' });
  });

  it('a alçada é por linha: um item a R$ 50 não se esconde atrás de outro vendido acima da tabela', async () => {
    const error = await errorOf(f.service.create(context(), {
      kind: 'orcamento', idempotencyKey: 'fix16-por-linha', ...doc({
        items: [
          { itemId: f.item.id, quantity: '1', unitPriceCents: 5000 },
          { itemId: f.outro.id, quantity: '1', unitPriceCents: 30000 },
        ],
      }),
    }));
    expect(error).toMatchObject({ statusCode: 403, code: 'SALES_DISCOUNT_APPROVAL_REQUIRED' });
  });

  it('a referência é a tabela de preço do cliente: R$ 80 na tabela Atacado não é desconto', async () => {
    const quote = await f.service.create(context(), {
      kind: 'orcamento', idempotencyKey: 'fix16-atacado', ...doc({ partyId: f.clienteAtacado.id, items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 8000 }] }),
    });
    expect(quote.approvedDiscountBy).toBeUndefined();
    // Sem tabela (cliente comum), R$ 80 contra R$ 100 é 20 %: 403.
    expect(await errorOf(f.service.create(context(), {
      kind: 'orcamento', idempotencyKey: 'fix16-sem-tabela', ...doc({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 8000 }] }),
    }))).toMatchObject({ statusCode: 403, code: 'SALES_DISCOUNT_APPROVAL_REQUIRED' });
  });

  it('alterar o preço de um orçamento para abaixo da alçada também é 403 (PATCH), e nada muda', async () => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix16-patch', ...doc() });
    const error = await errorOf(f.service.update(context(), quote.id, { items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 5000 }], version: quote.version }));
    expect(error).toMatchObject({ statusCode: 403, code: 'SALES_DISCOUNT_APPROVAL_REQUIRED' });
    expect((await f.service.get(scope, quote.id))?.items[0]?.unitPriceCents).toBe(10000);
  });

  it('PATCH só do desconto do cabeçalho mede as linhas gravadas contra a referência (preço aprovado antes + 5 % → 403 sem aprovação)', async () => {
    const quote = await f.service.create(context({ canApprove: true, actorId: 'user-gerente' }), {
      kind: 'orcamento', idempotencyKey: 'fix16-patch-desc', ...doc({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 9000 }] }),
    });
    const error = await errorOf(f.service.update(context({ actorId: 'user-gerente' }), quote.id, { discount: { type: 'percentual', value: 500 }, version: quote.version }));
    expect(error).toMatchObject({ statusCode: 403, code: 'SALES_DISCOUNT_APPROVAL_REQUIRED' });
  });

  it('orçamento aprovado com preço abaixo da alçada converte em venda por quem não aprova (herda a aprovação)', async () => {
    const quote = await f.service.create(context({ canApprove: true, actorId: 'user-gerente' }), {
      kind: 'orcamento', idempotencyKey: 'fix16-conv', ...doc({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 5000 }] }),
    });
    const sale = await f.service.convert(context({ actorId: 'user-gerente' }), quote.id, { to: 'venda', idempotencyKey: 'fix16-conv-1' });
    expect(sale).toMatchObject({ kind: 'venda', approvedDiscountBy: 'user-gerente', totals: { totalCents: 5000 } });
  });
});

describe('F2-FIX16 I-2: vendedor de documento travado e dono do novo vendedor', () => {
  it('o vendedor saiu da lista de campos editáveis da venda confirmada', () => {
    expect(SALE_CONFIRMED_EDITABLE_FIELDS).not.toContain('salespersonId');
  });

  it('venda confirmada: trocar o vendedor → 409 SALE_LOCKED e nada muda (observação continua editável)', async () => {
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix16-lock-vend', ...doc({ salespersonId: f.vera.id }) });
    expect(await errorOf(f.service.update(context(), sale.id, { salespersonId: f.colega.id }))).toMatchObject({ statusCode: 409, code: 'SALE_LOCKED' });
    expect((await f.service.get(scope, sale.id))?.salespersonId).toBe(f.vera.id);
    expect((await f.service.update(context(), sale.id, { notes: 'Entregar pela manhã' })).notes).toBe('Entregar pela manhã');
  });

  it('documento editável: quem tem "só os seus" não atribui o orçamento a um colega (403) e nada muda', async () => {
    const quote = await f.service.create(ownOnly(), { kind: 'orcamento', idempotencyKey: 'fix16-own-quote', ...doc({ salespersonId: f.vera.id }) });
    expect(quote.ownerId).toBe('user-vendedor');
    expect(await errorOf(f.service.update(ownOnly(), quote.id, { salespersonId: f.colega.id }))).toMatchObject({ statusCode: 403, code: 'ACCESS_OWN_ONLY' });
    expect((await f.service.get(scope, quote.id))).toMatchObject({ salespersonId: f.vera.id, ownerId: 'user-vendedor' });
  });

  it('documento editável: quem pode editar de todos troca o vendedor e o dono acompanha', async () => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix16-all-quote', ...doc({ salespersonId: f.vera.id }) });
    const after = await f.service.update(context(), quote.id, { salespersonId: f.colega.id });
    expect(after).toMatchObject({ salespersonId: f.colega.id, ownerId: 'user-colega' });
  });
});

describe('F2-FIX16 M-5: mesma chave, corpo diferente', () => {
  it('a mesma idempotencyKey com outro corpo → 422 IDEMPOTENCY_KEY_REUSED; o mesmo corpo devolve o documento já criado', async () => {
    const first = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix16-idem', ...doc({ items: [{ itemId: f.item.id, quantity: '2' }] }) });
    const again = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix16-idem', ...doc({ items: [{ itemId: f.item.id, quantity: '2' }] }) });
    expect(again.id).toBe(first.id);
    for (const changed of [
      doc({ items: [{ itemId: f.item.id, quantity: '3' }] }),
      doc({ items: [{ itemId: f.outro.id, quantity: '2' }] }),
      doc({ partyId: f.clienteAtacado.id, items: [{ itemId: f.item.id, quantity: '2' }] }),
      doc({ items: [{ itemId: f.item.id, quantity: '2' }], freightCents: 500 }),
    ]) {
      expect(await errorOf(f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix16-idem', ...changed })))
        .toMatchObject({ statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED' });
    }
    expect(await errorOf(f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix16-idem', ...doc({ items: [{ itemId: f.item.id, quantity: '2' }] }) })))
      .toMatchObject({ statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect((await f.service.list(scope, {})).items).toHaveLength(1);
  });
});
