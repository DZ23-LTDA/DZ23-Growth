import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import {
  InMemorySalesInventoryReads, SALES_INVENTORY_SKIPPED_ORIGINS, SalesInventoryAdapter, createInMemorySalesInventoryAdapter, saleOutputEffectKey,
} from '../api/src/inventory/sales-inventory.adapter.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { SALES_ORIGINS } from '../shared/src/sales.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { LedgerAuditEvent, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { LedgerReservationRow } from '../api/src/inventory/ledger/stock-ledger.repository.js';
import type { SalesReservationPort } from '../api/src/inventory/sales-inventory.adapter.js';
import type { SalesContext, SalesStore } from '../api/src/sales/sales.service.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F5-B8 — a venda de Vendas movimenta o estoque (adaptador real da porta `InventoryPort`), sobre o razão da B2 EM MEMÓRIA e o
 * serviço de vendas de verdade (o Postgres real está em f5-venda-estoque.integration.test.ts):
 *   - venda confirmada baixa `sale_output` do depósito padrão pelo custo médio (casos 2→3 da ADR-0007 §2.4);
 *   - origem `pdv` (espelho do PDV, que já baixou) e `ordem_servico` (a OS baixa) não baixam;
 *   - serviço não mexe; kit baixa os componentes (4 casas, NBR 5891) e o que arredonda para 0,000 só grava a trilha;
 *   - sem saldo: 409 INVENTORY_INSUFFICIENT_STOCK em português, a venda NÃO existe e nada sai do estoque;
 *   - confirmar/repetir não baixa duas vezes; cancelar estorna pelo valor EXATO da saída, uma vez só, e respeita devolução parcial;
 *   - pedido com reserva: `reserveForOrder` (atrás da configuração, porta da B4 em dublê), a venda faturada consome a reserva
 *     no MESMO `post`, a reserva que sobrar é liberada depois; cancelar o pedido libera.
 */
const scope = { tenantId: 'tenant-b8', companyId: 'company-b8' };
const TODAY = '2026-12-13';
const ACTOR = 'user-vendedor';
const ENGLISH = /\b(the|is|was|not|already|required|invalid)\b/iu;

/** Dublê da porta de reservas da B4: reserva/libera no razão em memória (coluna `reserved`) e guarda o índice por dono. */
class FakeReservations implements SalesReservationPort<unknown> {
  readonly rows: LedgerReservationRow[] = [];
  readonly released: Array<{ owner: { kind: string; id: string; lineId?: string }; reason: string }> = [];
  constructor(private readonly ledger: InMemoryStockLedgerRepository) {}

  async reserve(_tx: unknown, target: typeof scope, _actorId: string, input: Parameters<SalesReservationPort<unknown>['reserve']>[3]) {
    const row = { locationId: input.locationId, productId: input.productId, lotId: input.lotId, qtyMilli: input.qtyMilli, ownerKind: input.owner.kind, ownerId: input.owner.id, ownerLineId: input.owner.lineId };
    const id = this.ledger.seedReservation(target, row);
    this.rows.push({ id, ...row });
    return { reservationId: id, replayed: false };
  }

  async release(_tx: unknown, _target: typeof scope, _actorId: string, owner: { kind: string; id: string; lineId?: string }, reason: string): Promise<number> {
    this.released.push({ owner, reason });
    return 0;
  }
}

async function buildFixture(options: { reserveOnSalesOrder?: boolean; withReservations?: boolean } = {}) {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const memory = inMemorySalesStore(salesRepository);
  const ledgerRepository = new InMemoryStockLedgerRepository();
  const ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => TODAY });
  // A transação da venda em memória desfaz também o razão em memória (como o ROLLBACK único do Postgres).
  const store: SalesStore<unknown> = { ...memory, transaction: (target, work) => ledgerRepository.transaction(() => memory.transaction(target, work)) };
  const receivables = new RecordingReceivablesPort(scope);
  const commissions = new RecordingCommissionsPort();
  const reservations = new FakeReservations(ledgerRepository);
  const kits = new Map<string, Array<{ productId: string; factor4: number }>>();
  const audits: LedgerAuditEvent[] = [];
  const adapter = new SalesInventoryAdapter<unknown>({
    ledger,
    reads: new InMemorySalesInventoryReads(ledgerRepository, { scope, kits, reserveOnSalesOrder: options.reserveOnSalesOrder ?? false, reservations: () => reservations.rows, actorId: ACTOR }),
    ...(options.withReservations === false ? {} : { reservations }),
    audit: async (event) => { audits.push(event); },
  });
  const service = new SalesService<unknown>({ store, lookups: { parties, catalog, pricing }, receivables, commissions, inventory: adapter, today: () => TODAY });

  const cliente = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Estoque SINTETICO' }, 'user-dono');
  const item = async (input: { name: string; type: 'produto' | 'servico' | 'kit'; priceCents: number; catalogComponent?: string }) => {
    const created = await catalog.transaction((tx) => catalog.create(tx, scope, {
      type: input.type, format: 'simples', name: input.name, sku: `SKU-${randomUUID()}`, unit: input.type === 'kit' ? 'KIT' : 'UN', salePriceCents: input.priceCents,
      // O cadastro do kit exige componente; quem baixa é o mapa de componentes do razão (`kits`), lido pela porta.
      ...(input.type === 'kit' && input.catalogComponent
        ? { kit: { pricing: 'soma' as const, components: [{ componentItemId: input.catalogComponent, quantity: '1', unitPriceCents: input.priceCents }] } }
        : {}),
    }, 'user-dono'));
    ledgerRepository.seedProduct(scope, { productId: created.id, name: input.name, type: input.type });
    return created;
  };
  const caneta = await item({ name: 'Caneta SINTETICO', type: 'produto', priceCents: 500 });
  const lapis = await item({ name: 'Lápis SINTETICO', type: 'produto', priceCents: 200 });
  const consultoria = await item({ name: 'Consultoria SINTETICO', type: 'servico', priceCents: 10000 });
  const location = await ledger.resolveDefaultSalesLocation(undefined, scope, ACTOR, null);
  const entry = (productId: string, qtyMilli: number, valueCents: number) => ledgerRepository.transaction((tx) => ledger.post(tx, scope, ACTOR, [{
    kind: 'purchase_receipt', productId, locationId: location.id, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: randomUUID() },
    effectKey: `entrada:${randomUUID()}`, reason: 'Compra SINTETICO',
  } satisfies StockMovementRequest]));
  return { service, adapter, ledger, ledgerRepository, receivables, commissions, reservations, kits, audits, cliente, caneta, lapis, consultoria, location, entry, item, salesRepository };
}

type Fixture = Awaited<ReturnType<typeof buildFixture>>;
let f: Fixture;
let events: AuditEvent[];

function context(): SalesContext {
  return { scope, actorId: ACTOR, canApprove: true, audit: async (event) => { events.push(event); }, authorize: () => undefined };
}

const venda = (items: Array<{ itemId: string; quantity: string }>, key = `venda-${randomUUID()}`) =>
  f.service.create(context(), { kind: 'venda', idempotencyKey: key, partyId: f.cliente.id, items });
const company = (productId: string) => f.ledgerRepository.companyRow(scope, productId);
const movementsOf = (saleId: string) => f.ledgerRepository.movements(scope).filter((row) => row.originId === saleId);
const errorOf = async (work: Promise<unknown>) => work.then(() => { throw new Error('esperava erro'); }, (error: unknown) => error as { code?: string; message: string; statusCode?: number; details?: Record<string, unknown> });

beforeEach(async () => {
  f = await buildFixture();
  events = [];
});

describe('F5-B8: venda confirmada baixa o estoque', () => {
  it('venda confirmada baixa o estoque pelo custo médio (ADR-0007 §2.4 casos 2 → 3)', async () => {
    await f.entry(f.caneta.id, 10_000, 10_000);
    await f.entry(f.caneta.id, 10_000, 12_000);
    const sale = await venda([{ itemId: f.caneta.id, quantity: '5' }]);
    const moved = movementsOf(sale.id);
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({
      kind: 'sale_output', productId: f.caneta.id, locationId: f.location.id, qtyMilli: -5_000, valueCents: -5_500,
      effectKey: saleOutputEffectKey(sale.id, sale.items[0]!.id), originKind: 'venda', originLineId: sale.items[0]!.id, reason: `Venda nº ${sale.number}`,
    });
    expect(company(f.caneta.id)).toMatchObject({ qtyMilli: 15_000, valueCents: 16_500 });
  });

  it('venda de origem pdv não baixa de novo (o PDV já baixou: espelho da PosSalesBridge)', async () => {
    await f.entry(f.caneta.id, 3_000, 300);
    const mirror = await f.ledgerRepository.transaction(() => f.service.createConfirmedSaleInTransaction(undefined, context(), {
      idempotencyKey: `pdv-venda:${randomUUID()}`, origin: 'pdv', partyId: f.cliente.id, items: [{ itemId: f.caneta.id, quantity: '2' }],
    }));
    expect(mirror.origin).toBe('pdv');
    expect(movementsOf(mirror.id)).toEqual([]);
    expect(company(f.caneta.id)).toMatchObject({ qtyMilli: 3_000, valueCents: 300 });
    // FIX-F5-O3 (B4): só origens que Vendas conhece; a da OS entra com a E4 (que a acrescenta a SALES_ORIGINS e, então, às
    // ignoradas). FIX-F5-O3b (B6): a lista esperada acompanha SALES_ORIGINS (o teste não fica vermelho por desenho na E4).
    const serviceOrderKnown = (SALES_ORIGINS as readonly string[]).includes('ordem_servico');
    expect([...SALES_INVENTORY_SKIPPED_ORIGINS].sort()).toEqual(serviceOrderKnown ? ['ordem_servico', 'pdv'] : ['pdv']);
  });

  it('origem que Vendas não conhece (origem_ficticia) é recusada com 422; a da OS nunca baixa (recusada antes da E4, ignorada depois)', async () => {
    await f.entry(f.caneta.id, 3_000, 300);
    const sale = await venda([{ itemId: f.caneta.id, quantity: '1' }]);
    const before = f.ledgerRepository.movements(scope).length;
    // FIX-F5-O3 (B4): origem fora de SALES_ORIGINS — a porta recusa (nunca baixa em dobro nem ignora calada). FIX-F5-O3b (B6):
    // com uma origem FICTÍCIA, que nenhuma onda vai criar.
    const unknown: SalesDocument = JSON.parse(JSON.stringify({ ...sale, id: randomUUID(), origin: 'origem_ficticia_sintetica' }));
    await expect(f.adapter.onSaleConfirmed(undefined, unknown)).rejects.toMatchObject({ code: 'SALES_INVENTORY_ORIGIN_UNKNOWN', statusCode: 422 });
    expect(f.ledgerRepository.movements(scope)).toHaveLength(before);
    // A OS baixa as peças na E3: a venda de origem `ordem_servico` nunca baixa de novo pela porta (422 antes da E4; ignorada depois).
    const fromServiceOrder: SalesDocument = JSON.parse(JSON.stringify({ ...sale, id: randomUUID(), origin: 'ordem_servico' }));
    if ((SALES_ORIGINS as readonly string[]).includes('ordem_servico')) await f.adapter.onSaleConfirmed(undefined, fromServiceOrder);
    else await expect(f.adapter.onSaleConfirmed(undefined, fromServiceOrder)).rejects.toMatchObject({ code: 'SALES_INVENTORY_ORIGIN_UNKNOWN', statusCode: 422 });
    expect(f.ledgerRepository.movements(scope)).toHaveLength(before);
  });

  it('serviço não mexe no estoque; produto e serviço na mesma venda: só o produto sai', async () => {
    await f.entry(f.lapis.id, 4_000, 800);
    const onlyService = await venda([{ itemId: f.consultoria.id, quantity: '2' }]);
    expect(movementsOf(onlyService.id)).toEqual([]);
    const mixed = await venda([{ itemId: f.consultoria.id, quantity: '1' }, { itemId: f.lapis.id, quantity: '1.5' }]);
    expect(movementsOf(mixed.id).map((row) => [row.productId, row.qtyMilli, row.valueCents])).toEqual([[f.lapis.id, -1_500, -300]]);
    expect(f.ledgerRepository.companyRow(scope, f.consultoria.id)).toBeUndefined();
  });

  it('kit baixa os componentes (fator de 4 casas, NBR 5891) e o componente que arredonda para 0,000 só grava a trilha', async () => {
    const kit = await f.item({ name: 'Kit escolar SINTETICO', type: 'kit', priceCents: 900, catalogComponent: f.caneta.id });
    const borracha = await f.item({ name: 'Borracha SINTETICO', type: 'produto', priceCents: 100 });
    f.kits.set(kit.id, [
      { productId: f.caneta.id, factor4: 20_000 }, // 2 canetas por kit
      { productId: f.lapis.id, factor4: 3_333 }, // 0,3333 lápis por kit
      { productId: borracha.id, factor4: 4 }, // 0,0004 borracha por kit → 1 kit = 0,0004 → 0,000
      { productId: f.consultoria.id, factor4: 10_000 }, // serviço dentro do kit: não mexe
    ]);
    await f.entry(f.caneta.id, 10_000, 1_000);
    await f.entry(f.lapis.id, 3_000, 900);
    await f.entry(borracha.id, 1_000, 100);
    const sale = await venda([{ itemId: kit.id, quantity: '1' }]);
    const line = sale.items[0]!.id;
    expect(movementsOf(sale.id).map((row) => [row.productId, row.qtyMilli, row.valueCents, row.effectKey])).toEqual([
      [f.caneta.id, -2_000, -200, saleOutputEffectKey(sale.id, `${line}:${f.caneta.id}`)],
      [f.lapis.id, -333, -100, saleOutputEffectKey(sale.id, `${line}:${f.lapis.id}`)],
    ]);
    expect(company(borracha.id)).toMatchObject({ qtyMilli: 1_000, valueCents: 100 });
    expect(f.audits.map((event) => [event.action, event.after?.componentProductId, event.after?.exactQuantity])).toEqual([
      ['inventory.component.rounded_to_zero', borracha.id, '0.0004000'],
    ]);
  });

  it('kit sem componentes no catálogo: 409 SALES_KIT_COMPONENTS_REQUIRED e a venda não existe', async () => {
    const kit = await f.item({ name: 'Kit vazio SINTETICO', type: 'kit', priceCents: 900, catalogComponent: f.caneta.id });
    const error = await errorOf(venda([{ itemId: kit.id, quantity: '1' }]));
    expect(error).toMatchObject({ code: 'SALES_KIT_COMPONENTS_REQUIRED', statusCode: 409 });
    expect(error.message).toContain('Kit vazio SINTETICO');
    expect((await f.salesRepository.list(scope, { kind: 'venda', page: 1, pageSize: 50 })).items).toEqual([]);
  });

  it('quantidade com a 4ª casa diferente de zero em produto: 422 INVENTORY_QUANTITY_PRECISION (nunca arredonda calado); em serviço vale', async () => {
    await f.entry(f.caneta.id, 3_000, 300);
    const error = await errorOf(venda([{ itemId: f.caneta.id, quantity: '1.2345' }]));
    expect(error).toMatchObject({ code: 'INVENTORY_QUANTITY_PRECISION', statusCode: 422 });
    expect(error.message).toContain('mais de 3 casas decimais');
    const service = await venda([{ itemId: f.consultoria.id, quantity: '1.2345' }]);
    expect(service.status).toBe('confirmada');
  });

  it('confirmar sem saldo falha e a venda continua não confirmada (nada gravado, nada baixado, número não anda)', async () => {
    await f.entry(f.caneta.id, 5_000, 500);
    await f.entry(f.lapis.id, 1_000, 200);
    const before = f.ledgerRepository.movements(scope).length;
    // A primeira linha tem saldo; a segunda não: a venda inteira é recusada (nunca baixa parcial).
    const error = await errorOf(venda([{ itemId: f.caneta.id, quantity: '2' }, { itemId: f.lapis.id, quantity: '3' }]));
    expect(error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409 });
    expect(error.message).toMatch(/^A venda não foi confirmada\. Estoque insuficiente de Lápis SINTETICO no depósito PRINCIPAL: disponível 1,000, pedido 3,000\./u);
    expect(error.message).not.toMatch(ENGLISH);
    expect(error.details).toMatchObject({ productId: f.lapis.id, availableQtyMilli: 1_000, requestedQtyMilli: 3_000 });
    expect(f.ledgerRepository.movements(scope)).toHaveLength(before);
    expect(company(f.caneta.id)).toMatchObject({ qtyMilli: 5_000, valueCents: 500 });
    expect((await f.salesRepository.list(scope, { kind: 'venda', page: 1, pageSize: 50 })).items).toEqual([]);
    const next = await venda([{ itemId: f.caneta.id, quantity: '1' }]);
    expect(next.number).toBe(1);
  });

  it('confirmar duas vezes baixa uma vez (mesma chave = mesma venda; a porta chamada de novo não grava)', async () => {
    await f.entry(f.caneta.id, 5_000, 500);
    const key = `venda-repetida-${randomUUID()}`;
    const first = await venda([{ itemId: f.caneta.id, quantity: '2' }], key);
    const again = await venda([{ itemId: f.caneta.id, quantity: '2' }], key);
    expect(again.id).toBe(first.id);
    await f.ledgerRepository.transaction(() => f.adapter.onSaleConfirmed(undefined, first));
    expect(movementsOf(first.id)).toHaveLength(1);
    expect(company(f.caneta.id)).toMatchObject({ qtyMilli: 3_000, valueCents: 300 });
  });

  it('venda sem depósito padrão de venda na empresa: 409 INVENTORY_DEFAULT_LOCATION_MISSING com a próxima ação', async () => {
    const other = await buildFixture();
    // Empresa com depósito (sem unidade) que NÃO é padrão de venda: o razão não provisiona e não cai em outro.
    const repository = new InMemoryStockLedgerRepository();
    repository.seedLocation(scope, { id: randomUUID(), code: 'FUNDOS', isDefaultForSales: false });
    repository.seedProduct(scope, { productId: other.caneta.id, name: 'Caneta SINTETICO' });
    const adapter = createInMemorySalesInventoryAdapter(repository, { scope, actorId: ACTOR });
    const sale = await other.service.create(context(), { kind: 'orcamento', idempotencyKey: `o-${randomUUID()}`, partyId: other.cliente.id, items: [{ itemId: other.caneta.id, quantity: '1' }] });
    const asSale: SalesDocument = { ...sale, kind: 'venda', status: 'confirmada' };
    const error = await errorOf(adapter.onSaleConfirmed(undefined, asSale));
    expect(error).toMatchObject({ code: 'INVENTORY_DEFAULT_LOCATION_MISSING', statusCode: 409 });
    expect(error.message).toContain('Estoque → Depósitos');
    expect(error.message).not.toMatch(ENGLISH);
  });
});

describe('F5-B8: cancelar a venda estorna pelo valor exato', () => {
  it('cancelar a venda estorna pelo valor exato da saída (não pelo custo médio do dia)', async () => {
    await f.entry(f.caneta.id, 10_000, 10_000);
    await f.entry(f.caneta.id, 10_000, 12_000);
    const sale = await venda([{ itemId: f.caneta.id, quantity: '5' }]);
    // Uma compra depois muda o custo médio; o estorno volta pelos 5500 da saída.
    await f.entry(f.caneta.id, 5_000, 9_000);
    await f.service.cancel(context(), sale.id, { reason: 'Cliente desistiu' });
    const reversal = movementsOf(sale.id).filter((row) => row.kind === 'sale_reversal');
    expect(reversal).toHaveLength(1);
    expect(reversal[0]).toMatchObject({ qtyMilli: 5_000, valueCents: 5_500, reversesMovementId: movementsOf(sale.id)[0]!.id });
    // Posição = a que seria sem a venda: 20 + 5 = 25 unidades, 22000 + 9000 = 31000.
    expect(company(f.caneta.id)).toMatchObject({ qtyMilli: 25_000, valueCents: 31_000 });
  });

  it('cancelar duas vezes não estorna em dobro (o segundo cancelamento devolve a venda; a porta chamada de novo não grava)', async () => {
    await f.entry(f.caneta.id, 3_000, 1_000);
    const sale = await venda([{ itemId: f.caneta.id, quantity: '1' }]);
    await f.service.cancel(context(), sale.id, { reason: 'Erro de digitação' });
    const again = await f.service.cancel(context(), sale.id, { reason: 'Erro de digitação' });
    expect(again.status).toBe('cancelada');
    await f.ledgerRepository.transaction(() => f.adapter.onSaleCancelled(undefined, sale.id));
    expect(movementsOf(sale.id).filter((row) => row.kind === 'sale_reversal')).toHaveLength(1);
    expect(company(f.caneta.id)).toMatchObject({ qtyMilli: 3_000, valueCents: 1_000 });
  });

  it('devolução parcial antes do cancelamento: volta proporcional com o teto e o cancelamento estorna só o que falta', async () => {
    await f.entry(f.caneta.id, 3_000, 1_000);
    const sale = await venda([{ itemId: f.caneta.id, quantity: '3' }]);
    const output = movementsOf(sale.id)[0]!;
    expect(output).toMatchObject({ qtyMilli: -3_000, valueCents: -1_000 });
    // Devolução parcial pelo razão (returnsMovementId): 1,000 de 3,000 por R$ 10,00 → 333 (ADR-0007 §2.5 (2)).
    const returned = await f.ledgerRepository.transaction((tx) => f.ledger.post(tx, scope, ACTOR, [{
      kind: 'sale_reversal', productId: f.caneta.id, locationId: f.location.id, lotId: null, qtyMilli: 1_000, returnsMovementId: output.id,
      origin: { kind: 'venda_devolucao', id: sale.id, lineId: 'd1' }, effectKey: `devolucao:${sale.id}:1`, reason: 'Devolução parcial SINTETICO',
    }]));
    expect(returned[0]).toMatchObject({ qtyMilli: 1_000, valueCents: 333 });
    await f.service.cancel(context(), sale.id, { reason: 'Cancelamento depois da devolução' });
    const reversal = movementsOf(sale.id).filter((row) => row.kind === 'sale_reversal' && row.reversesMovementId === output.id);
    expect(reversal).toHaveLength(1);
    expect(reversal[0]).toMatchObject({ qtyMilli: 2_000, valueCents: 667 });
    expect(company(f.caneta.id)).toMatchObject({ qtyMilli: 3_000, valueCents: 1_000 });
  });

  it('saída que já voltou inteira pelas devoluções: o cancelamento não estorna nada e não falha', async () => {
    await f.entry(f.caneta.id, 2_000, 700);
    const sale = await venda([{ itemId: f.caneta.id, quantity: '2' }]);
    const output = movementsOf(sale.id)[0]!;
    for (const part of [1, 2]) {
      await f.ledgerRepository.transaction((tx) => f.ledger.post(tx, scope, ACTOR, [{
        kind: 'sale_reversal', productId: f.caneta.id, locationId: f.location.id, lotId: null, qtyMilli: 1_000, returnsMovementId: output.id,
        origin: { kind: 'venda_devolucao', id: sale.id, lineId: `d${part}` }, effectKey: `devolucao:${sale.id}:${part}`, reason: 'Devolução SINTETICO',
      }]));
    }
    const cancelled = await f.service.cancel(context(), sale.id, { reason: 'Tudo já devolvido' });
    expect(cancelled.status).toBe('cancelada');
    expect(movementsOf(sale.id).filter((row) => row.reversesMovementId === output.id)).toEqual([]);
    expect(company(f.caneta.id)).toMatchObject({ qtyMilli: 2_000, valueCents: 700 });
  });

  it('cancelar venda sem saída de estoque (só serviço, ou espelho do PDV) não grava nada; libera as reservas da venda depois', async () => {
    const sale = await venda([{ itemId: f.consultoria.id, quantity: '1' }]);
    await f.service.cancel(context(), sale.id, { reason: 'Sem estoque envolvido' });
    expect(movementsOf(sale.id)).toEqual([]);
    expect(f.reservations.released).toEqual([{ owner: { kind: 'venda', id: sale.id }, reason: 'Venda cancelada' }]);
  });
});

describe('F5-B8: pedido com reserva', () => {
  it('reservar no pedido desligado (padrão): nada reservado', async () => {
    await f.entry(f.caneta.id, 5_000, 500);
    const order = await f.service.create(context(), { kind: 'pedido', idempotencyKey: `p-${randomUUID()}`, partyId: f.cliente.id, items: [{ itemId: f.caneta.id, quantity: '2' }] });
    expect(await f.adapter.reserveForOrder(undefined, order)).toEqual({ reserved: 0 });
    expect(f.reservations.rows).toEqual([]);
  });

  it('venda com reserva consome a reserva no mesmo post; a que sobrar é liberada depois; cancelar o pedido libera', async () => {
    f = await buildFixture({ reserveOnSalesOrder: true });
    await f.entry(f.caneta.id, 5_000, 500);
    await f.entry(f.lapis.id, 2_000, 400);
    const order = await f.service.create(context(), {
      kind: 'pedido', idempotencyKey: `p-${randomUUID()}`, partyId: f.cliente.id,
      items: [{ itemId: f.caneta.id, quantity: '4' }, { itemId: f.consultoria.id, quantity: '1' }],
    });
    expect(await f.ledgerRepository.transaction(() => f.adapter.reserveForOrder(undefined, order))).toEqual({ reserved: 1 });
    expect(f.reservations.rows).toEqual([expect.objectContaining({ ownerKind: 'venda', ownerId: order.id, ownerLineId: order.items[0]!.id, productId: f.caneta.id, qtyMilli: 4_000 })]);
    // Reserva de 4 de 5: outra venda (sem reserva) só tem 1 disponível.
    const blocked = await errorOf(venda([{ itemId: f.caneta.id, quantity: '2' }]));
    expect(blocked).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 1_000 } });
    // Reserva "esquecida" de outra linha do mesmo pedido (lápis): não casa com nenhuma linha da venda → liberada depois do post.
    await f.reservations.reserve(undefined, scope, ACTOR, { owner: { kind: 'venda', id: order.id, lineId: 'linha-sem-venda' }, productId: f.lapis.id, locationId: f.location.id, lotId: null, qtyMilli: 1_000, expiresAt: null });
    const invoiced = await f.service.invoiceOrder(context(), order.id, { idempotencyKey: `fat-${randomUUID()}` });
    const output = movementsOf(invoiced.id);
    expect(output.map((row) => [row.productId, row.qtyMilli, row.valueCents])).toEqual([[f.caneta.id, -4_000, -400]]);
    const reservation = f.ledgerRepository.reservationRow(scope, f.reservations.rows[0]!.id);
    expect(reservation?.status).toBe('consumida');
    const balance = f.ledgerRepository.balanceRows(scope).find((row) => row.productId === f.caneta.id)!;
    expect(balance).toMatchObject({ onHandMilli: 1_000, reservedMilli: 0 });
    expect(f.reservations.released).toEqual([{
      owner: { kind: 'venda', id: order.id, lineId: 'linha-sem-venda' }, reason: `Pedido faturado na venda nº ${invoiced.number}: reserva não usada pela venda`,
    }]);
    // Cancelar o pedido (E4 liga a chamada): libera as reservas do dono.
    expect(await f.adapter.releaseForOrder(undefined, order.id, 'Pedido cancelado')).toBe(0);
    expect(f.reservations.released.at(-1)).toEqual({ owner: { kind: 'venda', id: order.id }, reason: 'Pedido cancelado' });
  });

  it('porta com reserveMany (a da B4): todas as linhas do pedido numa chamada só, na ordem do pedido', async () => {
    f = await buildFixture({ reserveOnSalesOrder: true });
    await f.entry(f.caneta.id, 5_000, 500);
    await f.entry(f.lapis.id, 5_000, 500);
    const calls: Array<Array<{ productId: string; qtyMilli: number; owner: { lineId: string } }>> = [];
    const port: SalesReservationPort<unknown> = {
      reserve: async () => { throw new Error('não deveria reservar uma a uma'); },
      reserveMany: async (_tx, _scope, _actor, inputs) => { calls.push([...inputs]); return inputs.map(() => ({ reservationId: randomUUID(), replayed: false })); },
      release: async () => 0,
    };
    const adapter = new SalesInventoryAdapter<unknown>({
      ledger: f.ledger, reads: new InMemorySalesInventoryReads(f.ledgerRepository, { scope, reserveOnSalesOrder: true, actorId: ACTOR }), reservations: port,
    });
    const order = await f.service.create(context(), {
      kind: 'pedido', idempotencyKey: `p-${randomUUID()}`, partyId: f.cliente.id, items: [{ itemId: f.lapis.id, quantity: '1' }, { itemId: f.caneta.id, quantity: '2' }],
    });
    expect(await adapter.reserveForOrder(undefined, order)).toEqual({ reserved: 2 });
    expect(calls.map((call) => call.map((input) => [input.productId, input.qtyMilli, input.owner.lineId]))).toEqual([
      [[f.lapis.id, 1_000, order.items[0]!.id], [f.caneta.id, 2_000, order.items[1]!.id]],
    ]);
  });

  it('reservar no pedido ligado SEM a porta de reservas: 409 em português (não reserva calado)', async () => {
    f = await buildFixture({ reserveOnSalesOrder: true, withReservations: false });
    await f.entry(f.caneta.id, 5_000, 500);
    const order = await f.service.create(context(), { kind: 'pedido', idempotencyKey: `p-${randomUUID()}`, partyId: f.cliente.id, items: [{ itemId: f.caneta.id, quantity: '1' }] });
    const error = await errorOf(f.adapter.reserveForOrder(undefined, order));
    expect(error).toMatchObject({ code: 'SALES_INVENTORY_RESERVATIONS_UNAVAILABLE', statusCode: 409 });
    expect(error.message).not.toMatch(ENGLISH);
    expect(await f.adapter.releaseForOrder(undefined, order.id, 'x')).toBe(0);
  });
});
