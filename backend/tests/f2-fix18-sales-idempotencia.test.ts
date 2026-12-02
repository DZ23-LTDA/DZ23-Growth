import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { createSalesDocumentRouteSchema, updateSalesDocumentRouteSchema } from '../api/src/routes/sales/sales.schemas.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { SalesApiError, SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { SalesContext, SalesDocumentCommand } from '../api/src/sales/sales.service.js';

/*
 * F2-FIX18 (parecer Codex da FIX15/16, itens 4 e 6):
 *   - a mesma idempotencyKey só devolve o documento já criado quando o CORPO INTEIRO relevante é o
 *     mesmo: além do que a FIX16 comparava, parcelas, observações (todas as três), validade, entrega,
 *     referências financeiras, natureza da operação, oportunidade, contrato e a descrição dos itens.
 *     Decisão: observação diferente também é corpo diferente (422) — devolver o documento antigo calado
 *     com outra observação engana quem envia.
 *   - o 422 da rota declara IDEMPOTENCY_KEY_REUSED; o resumo do PATCH diz que a venda confirmada só
 *     muda observações (o vendedor saiu na FIX16).
 */
const scope = { tenantId: 'tenant-fix18', companyId: 'company-fix18' };
const TODAY = '2026-12-02';

async function buildFixture() {
  const partiesRepository = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const store = inMemorySalesStore(salesRepository);
  const item = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-FIX18', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const cliente = await partiesRepository.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente FIX18 Ltda' }, 'user-dono');
  const service = new SalesService({
    store, lookups: { parties: partiesRepository, catalog, pricing },
    receivables: new RecordingReceivablesPort(scope), commissions: new RecordingCommissionsPort(), inventory: new RecordingInventoryPort(),
    today: () => TODAY,
  });
  return { service, cliente, item };
}

let f: Awaited<ReturnType<typeof buildFixture>>;

function context(): SalesContext {
  return { scope, actorId: 'user-vendedor', canApprove: true, audit: async () => undefined, authorize: () => undefined };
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

const opportunityId = randomUUID();
const contractId = randomUUID();

function full(): SalesDocumentCommand {
  return {
    partyId: f.cliente.id,
    validUntil: '2026-12-20',
    deliveryDate: '2026-12-15',
    financeCategoryId: 'cat-receita',
    costCenterId: 'cc-loja',
    bankAccountId: 'conta-1',
    items: [{ itemId: f.item.id, quantity: '2', unitPriceCents: 10000, description: 'Consultoria (2 h)' }],
    installments: [
      { number: 1, dueDate: '2026-12-10', amountCents: 10000, method: 'pix' },
      { number: 2, dueDate: '2027-01-10', amountCents: 10000, method: 'boleto' },
    ],
    notes: 'Entregar pela manhã',
    internalNotes: 'Cliente antigo',
    fiscalNotes: 'Sem retenção',
    fiscalOperationNature: 'Prestação de serviço',
    opportunityId,
    contractId,
  };
}

beforeEach(async () => {
  f = await buildFixture();
});

describe('F2-FIX18: idempotência compara o corpo inteiro', () => {
  it('o mesmo corpo (com todos os campos) devolve o documento já criado', async () => {
    const first = await f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix18-igual', ...full() });
    const again = await f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix18-igual', ...full() });
    expect(again.id).toBe(first.id);
    expect(again.notes).toBe('Entregar pela manhã');
  });

  const changes: Array<[string, (body: SalesDocumentCommand) => SalesDocumentCommand]> = [
    ['parcelas (valor)', (b) => ({ ...b, installments: [{ number: 1, dueDate: '2026-12-10', amountCents: 20000, method: 'pix' }] })],
    ['parcelas (forma)', (b) => ({ ...b, installments: [b.installments![0]!, { ...b.installments![1]!, method: 'pix' }] })],
    ['parcelas (vencimento)', (b) => ({ ...b, installments: [b.installments![0]!, { ...b.installments![1]!, dueDate: '2027-01-11' }] })],
    ['parcelas ausentes', (b) => ({ ...b, installments: undefined })],
    ['observações', (b) => ({ ...b, notes: 'Entregar à tarde' })],
    ['observações ausentes', (b) => ({ ...b, notes: undefined })],
    ['observações internas', (b) => ({ ...b, internalNotes: 'Cliente novo' })],
    ['observações fiscais', (b) => ({ ...b, fiscalNotes: 'Com retenção' })],
    ['natureza da operação', (b) => ({ ...b, fiscalOperationNature: 'Venda' })],
    ['validade', (b) => ({ ...b, validUntil: '2026-12-21' })],
    ['entrega', (b) => ({ ...b, deliveryDate: '2026-12-16' })],
    ['entrega ausente', (b) => ({ ...b, deliveryDate: undefined })],
    ['categoria financeira', (b) => ({ ...b, financeCategoryId: 'cat-outra' })],
    ['centro de custo', (b) => ({ ...b, costCenterId: 'cc-outro' })],
    ['conta bancária', (b) => ({ ...b, bankAccountId: 'conta-2' })],
    ['oportunidade', (b) => ({ ...b, opportunityId: randomUUID() })],
    ['contrato', (b) => ({ ...b, contractId: undefined })],
    ['descrição do item', (b) => ({ ...b, items: [{ ...b.items[0]!, description: 'Outra coisa' }] })],
  ];

  it.each(changes)('mudou %s → 422 IDEMPOTENCY_KEY_REUSED, nada novo gravado', async (_label, change) => {
    await f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix18-chave', ...full() });
    expect(await errorOf(f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix18-chave', ...change(full()) })))
      .toMatchObject({ statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect((await f.service.list(scope, {})).items).toHaveLength(1);
  });

  it('campo que o servidor preenche sozinho (validade do orçamento, parcelas da venda, descrição do catálogo) não conta quando não veio', async () => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix18-orc', partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '1' }] });
    expect(quote.validUntil).toBeDefined();
    const again = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix18-orc', partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '1' }] });
    expect(again.id).toBe(quote.id);
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix18-venda', partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '1' }] });
    expect(sale.installments.length).toBeGreaterThan(0);
    const saleAgain = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix18-venda', partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '1' }] });
    expect(saleAgain.id).toBe(sale.id);
  });

  it('espaço em branco nas pontas da referência e observação vazia contam como o mesmo valor guardado', async () => {
    const first = await f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix18-norm', ...full(), notes: '   ', costCenterId: ' cc-loja ' });
    const again = await f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix18-norm', ...full(), notes: undefined, costCenterId: 'cc-loja' });
    expect(again.id).toBe(first.id);
  });
});

describe('F2-FIX18: contrato da rota de vendas', () => {
  it('o 422 da criação declara IDEMPOTENCY_KEY_REUSED', () => {
    const e422 = createSalesDocumentRouteSchema.response[422] as { properties: { error: { properties: { code: { enum: string[] } } } } };
    expect(e422.properties.error.properties.code.enum).toContain('IDEMPOTENCY_KEY_REUSED');
  });

  it('o resumo do PATCH diz que a venda confirmada só muda observações', () => {
    expect(updateSalesDocumentRouteSchema.summary).toContain('venda confirmada só muda observações');
    expect(updateSalesDocumentRouteSchema.summary).not.toContain('vendedor');
  });
});
