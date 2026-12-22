import { describe, expect, it } from 'vitest';

import {
  ACCOUNTING_EVENT_TYPES,
  ACCOUNTING_REVERSAL_TARGETS,
  ACCOUNTING_REVERSAL_TYPES,
  ACCOUNTING_SOURCE_DOMAINS,
  ACCOUNTING_VALUE_ROLES,
  AccountingEventError,
  InMemoryAccountingEventStore,
  INVENTORY_ACCOUNTING_EVENT_TYPES,
  InventoryAccountingRecorder,
  accountingEventId,
  buildAccountingEvent,
  inventoryOriginRef,
  validateAccountingEvent,
} from '../api/src/accounting-events/index.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';

import type { AccountingEvent, AccountingEventPayload } from '../api/src/accounting-events/index.js';
import type { PostedMovement, StockMovementRequest } from '../api/src/inventory/ledger/index.js';

/*
 * F5-H1 (REQ-F5-102, REQ-F5-116; ADR-0007 §2.13; ADR-0003): o razão de estoque grava o AccountingEvent do domínio `inventory`
 * NA MESMA transação do movimento — um evento por operação (`origin.kind/id`) e tipo, uma linha por movimento (papel
 * `valor_estoque`, `amountCents` = valor do movimento com sinal), sem conta contábil (F8). Sobre o razão em memória (mesmas
 * regras de escrita); a prova no Postgres real está em f5-evento-contabil-estoque.integration.test.ts. Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant-h1', companyId: 'empresa-h1' };
const ACTOR = 'user-estoque-h1';
const P = '11000000-0000-4000-8000-000000000001';
const Q = '11000000-0000-4000-8000-000000000002';
const R = '11000000-0000-4000-8000-000000000003';
const MAIN = '21000000-0000-4000-8000-000000000001';
const BACK = '21000000-0000-4000-8000-000000000002';

function setup(options: { recorder?: boolean } = {}) {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(scope, { productId: P, name: 'Caneta azul' });
  repository.seedProduct(scope, { productId: Q, name: 'Lápis' });
  repository.seedProduct(scope, { productId: R, name: 'Estojo montado' });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  repository.seedLocation(scope, { id: BACK, code: 'FUNDOS' });
  const store = new InMemoryAccountingEventStore(() => new Date('2026-12-13T12:00:00.000Z'));
  const recorder = new InventoryAccountingRecorder({ movements: repository, events: store });
  const service = new StockLedgerService(repository, { today: () => '2026-12-13', ...(options.recorder === false ? {} : { accounting: recorder }) });
  const post = (requests: StockMovementRequest[]) => repository.transaction((tx) => service.post(tx, scope, ACTOR, requests));
  const events = (): AccountingEvent[] => store.all(scope);
  return { repository, store, recorder, service, post, events };
}

let sequence = 0;
const key = (label: string) => `h1:${label}:${(sequence += 1)}`;
const origin = (kind: string, id: string, lineId?: string) => ({ kind, id, ...(lineId ? { lineId } : {}) });
const receipt = (productId: string, qtyMilli: number, valueCents: number, extra: Partial<StockMovementRequest> = {}): StockMovementRequest => ({
  kind: 'purchase_receipt', productId, locationId: MAIN, lotId: null, qtyMilli, valueCents, origin: origin('purchase_receipt', 'recebimento-1'),
  effectKey: key('entrada'), reason: 'Compra SINTETICO', ...extra,
});
const out = (kind: StockMovementRequest['kind'], productId: string, qtyMilli: number, extra: Partial<StockMovementRequest> = {}): StockMovementRequest => ({
  kind, productId, locationId: MAIN, lotId: null, qtyMilli, origin: origin('pdv_venda', 'venda-1'), effectKey: key(kind), reason: 'Saída SINTETICO', ...extra,
});
const signedValue = (repository: InMemoryStockLedgerRepository, movementId: string) => repository.movements(scope).find((row) => row.id === movementId)!.valueCents;
const ofType = (events: AccountingEvent[], type: string) => events.filter((event) => event.type === type);

describe('F5-H1: catálogo do contrato (ADR-0003 + ADR-0007 §2.13)', () => {
  it('domínio inventory, sete tipos versão 1, papel valor_estoque e o estorno do estoque com os alvos', () => {
    expect(ACCOUNTING_SOURCE_DOMAINS).toEqual(['finance', 'payments', 'banking', 'fiscal', 'inventory']);
    expect([...INVENTORY_ACCOUNTING_EVENT_TYPES]).toEqual(['inventory.receipt.posted', 'inventory.cogs.posted', 'inventory.adjustment.posted',
      'inventory.production.posted', 'inventory.service_order.consumed', 'inventory.movement.reversed', 'inventory.purchase_return.posted']);
    for (const type of INVENTORY_ACCOUNTING_EVENT_TYPES) expect(ACCOUNTING_EVENT_TYPES).toContain(type);
    expect(ACCOUNTING_VALUE_ROLES).toContain('valor_estoque');
    expect(ACCOUNTING_REVERSAL_TYPES).toContain('inventory.movement.reversed');
    expect(ACCOUNTING_REVERSAL_TARGETS['inventory.movement.reversed']).toEqual(['inventory.receipt.posted', 'inventory.cogs.posted', 'inventory.adjustment.posted',
      'inventory.production.posted', 'inventory.service_order.consumed']);
  });
});

describe('F5-H1: o razão grava o AccountingEvent do estoque na mesma transação', () => {
  it('venda do PDV gera inventory.cogs.posted com o CMV do razão', async () => {
    const env = setup();
    const [entry] = await env.post([receipt(P, 3_000, 1_000)]);
    const [saida] = await env.post([out('pos_sale', P, 1_000)]);
    const [received] = ofType(env.events(), 'inventory.receipt.posted');
    expect(received).toMatchObject({ totalCents: 1_000, direction: null, establishmentId: null });
    expect(received!.refs.movementIds).toEqual([entry!.id]);
    const [cogs] = ofType(env.events(), 'inventory.cogs.posted');
    expect(saida!.valueCents).toBe(333);
    expect(cogs).toMatchObject({
      totalCents: -333, occurredOn: '2026-12-13', competence: '2026-12', timezone: 'America/Sao_Paulo', reversalOf: null, establishmentId: null,
      source: { domain: 'inventory', entity: 'inventory_stock_movements', entityId: 'pdv_venda:venda-1' },
      refs: { origin: 'pdv_venda', movementIds: [saida!.id] },
    });
    expect(cogs!.lines).toEqual([{ role: 'valor_estoque', amountCents: -333, basis: null, categoryId: null, costCenterId: null, bankAccountId: null,
      ledgerEntryId: null, productId: P, locationId: MAIN, movementId: saida!.id }]);
    expect(cogs!.lines[0]!.amountCents).toBe(signedValue(env.repository, saida!.id));
    expect(cogs!.id).toBe(accountingEventId(scope, 'inventory', cogs!.source.eventId));
    expect(cogs!.source.eventId).toMatch(/^inventory\.cogs\.posted:[0-9a-f-]{36}$/u);
  });

  it('estorno gera inventory.movement.reversed apontando o original', async () => {
    const env = setup();
    await env.post([receipt(P, 3_000, 1_000)]);
    const [saida] = await env.post([out('pos_sale', P, 1_000)]);
    const [estorno] = await env.post([{ ...out('pos_reversal', P, 1_000), reversesMovementId: saida!.id, origin: origin('pdv_cancelamento', 'venda-1') }]);
    const [cogs] = ofType(env.events(), 'inventory.cogs.posted');
    const [reversed] = ofType(env.events(), 'inventory.movement.reversed');
    expect(reversed).toMatchObject({ reversalOf: cogs!.id, totalCents: 333, refs: { movementIds: [estorno!.id], origin: 'pdv_cancelamento' } });
    expect(reversed!.lines.map((line) => [line.movementId, line.amountCents])).toEqual([[estorno!.id, 333]]);
  });

  it('devolução parcial de venda gera inventory.cogs.posted positivo com returnOf', async () => {
    const env = setup();
    await env.post([receipt(P, 3_000, 1_000)]);
    const [saida] = await env.post([out('sale_output', P, 2_000, { origin: origin('venda', 'pedido-7') })]);
    const [volta] = await env.post([{ ...out('sale_reversal', P, 1_000), returnsMovementId: saida!.id, origin: origin('venda_devolucao', 'devolucao-1') }]);
    const cogs = ofType(env.events(), 'inventory.cogs.posted');
    expect(cogs).toHaveLength(2);
    const [original, devolucao] = cogs;
    expect(original).toMatchObject({ totalCents: -667, reversalOf: null });
    expect(devolucao).toMatchObject({ totalCents: volta!.valueCents, reversalOf: null, refs: { returnOf: original!.id, movementIds: [volta!.id] } });
    expect(devolucao!.totalCents).toBeGreaterThan(0);
    expect(ofType(env.events(), 'inventory.movement.reversed')).toHaveLength(0);
  });

  it('devolução de compra leva costDifferenceCents fora do total', async () => {
    const env = setup();
    const [caro] = await env.post([receipt(P, 1_000, 10_000, { origin: origin('purchase_receipt', 'recebimento-caro') })]);
    await env.post([receipt(P, 9_000, 1_000, { origin: origin('purchase_receipt', 'recebimento-barato') })]);
    await env.post([out('sale_output', P, 9_000, { origin: origin('venda', 'pedido-9') })]);
    const [devolvida] = await env.post([{ ...out('purchase_return', P, 1_000), returnsMovementId: caro!.id, origin: origin('devolucao_compra', 'devolucao-compra-1') }]);
    expect(devolvida!.costDifferenceCents).toBeGreaterThan(0);
    const receipts = ofType(env.events(), 'inventory.receipt.posted');
    const original = receipts.find((event) => event.refs.movementIds?.includes(caro!.id));
    const [event] = ofType(env.events(), 'inventory.purchase_return.posted');
    expect(event).toMatchObject({ totalCents: -devolvida!.valueCents, refs: { returnOf: original!.id, costDifferenceCents: devolvida!.costDifferenceCents } });
    expect(event!.lines.reduce((sum, line) => sum + line.amountCents, 0)).toBe(event!.totalCents);
    expect(event!.lines).toHaveLength(1);
  });

  it('abertura do legado não gera evento e openingBalanceSummary soma o valor de abertura', async () => {
    const env = setup();
    await env.post([
      { kind: 'opening_balance', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, valueCents: 500, origin: origin('abertura_f5', 'abertura'), effectKey: key('abertura'), reason: 'Abertura SINTETICO' },
      { kind: 'opening_balance', productId: Q, locationId: MAIN, lotId: null, qtyMilli: 1_000, valueCents: 0, origin: origin('abertura_f5', 'abertura'), effectKey: key('abertura'), reason: 'Abertura SINTETICO' },
    ]);
    expect(env.events()).toEqual([]);
    const summary = await env.recorder.openingBalanceSummary(undefined, scope);
    expect(summary).toEqual({
      products: [
        { productId: P, qtyMilli: 2_000, valueCents: 500, costUnknown: false, openedOn: '2026-12-13' },
        { productId: Q, qtyMilli: 1_000, valueCents: 0, costUnknown: true, openedOn: '2026-12-13' },
      ],
      totalValueCents: 500, costUnknownCount: 1, openedOn: '2026-12-13',
    });
  });

  it('o mesmo movimento não gera dois eventos', async () => {
    const env = setup();
    const request = receipt(P, 1_000, 700);
    const posted = await env.post([request]);
    // Repetição pela chave de efeito (replay): o razão não repassa o movimento repetido.
    const again = await env.post([request]);
    expect(again[0]!.replayed).toBe(true);
    // Chamada direta repetida, e com o movimento junto de um novo da mesma operação: o antigo não entra de novo.
    await env.repository.transaction((tx) => env.recorder.record(tx, scope, posted, { kind: 'purchase_receipt', id: 'recebimento-1' }));
    const [more] = await env.post([receipt(Q, 1_000, 300)]);
    await env.repository.transaction((tx) => env.recorder.record(tx, scope, [...posted, more!], { kind: 'purchase_receipt', id: 'recebimento-1' }));
    const seen = env.events().flatMap((event) => event.refs.movementIds ?? []);
    expect(seen.sort()).toEqual([posted[0]!.id, more!.id].sort());
    expect(env.events()).toHaveLength(2);
  });

  it('total do evento = Σ valores dos movimentos da operação', async () => {
    const env = setup();
    await env.post([receipt(P, 3_000, 1_000), receipt(Q, 2_000, 999)]);
    const sold = await env.post([out('pos_sale', P, 1_000), out('pos_sale', Q, 1_000)]);
    const [cogs] = ofType(env.events(), 'inventory.cogs.posted');
    const sum = sold.reduce((total, movement) => total + signedValue(env.repository, movement.id), 0);
    expect(cogs!.totalCents).toBe(sum);
    expect(cogs!.lines).toHaveLength(2);
    // Produção: consumo (−) e acabado (+) no mesmo evento; total = custo adicional.
    const produced = await env.post([
      { kind: 'production_consume', productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, origin: origin('producao', 'op-1'), effectKey: key('consumo'), reason: 'Produção SINTETICO' },
      { kind: 'production_consume', productId: Q, locationId: MAIN, lotId: null, qtyMilli: 1_000, origin: origin('producao', 'op-1'), effectKey: key('consumo'), reason: 'Produção SINTETICO' },
      { kind: 'production_output', productId: R, locationId: MAIN, lotId: null, qtyMilli: 1_000, valueCents: 250, origin: origin('producao', 'op-1'), effectKey: key('acabado'), reason: 'Produção SINTETICO' },
    ]);
    const [production] = ofType(env.events(), 'inventory.production.posted');
    expect(production!.totalCents).toBe(250);
    expect(production!.lines).toHaveLength(3);
    expect(production!.totalCents).toBe(produced.reduce((total, movement) => total + signedValue(env.repository, movement.id), 0));
  });

  it('transferência não gera evento (valor líquido zero)', async () => {
    const env = setup();
    await env.post([receipt(P, 3_000, 1_000)]);
    const before = env.events().length;
    await env.post([
      { kind: 'transfer_out', productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, origin: origin('transferencia', 'tr-1', 'linha-1'), effectKey: key('tr-saida'), reason: 'Transferência SINTETICO' },
      { kind: 'transfer_in', productId: P, locationId: BACK, lotId: null, qtyMilli: 1_000, origin: origin('transferencia', 'tr-1', 'linha-1'), effectKey: key('tr-entrada'), reason: 'Transferência SINTETICO' },
    ]);
    expect(env.events()).toHaveLength(before);
  });

  it('evento sem conta contábil', async () => {
    const env = setup();
    await env.post([receipt(P, 3_000, 1_000)]);
    await env.post([out('output', P, 1_000, { origin: origin('estoque_manual', 'saida-1') })]);
    await env.post([{ ...out('count_adjustment', P, 500, { origin: origin('inventario', 'contagem-1') }), direction: 'in' }]);
    await env.post([out('service_order_consume', P, 500, { origin: origin('ordem_servico', 'os-1') })]);
    const events = env.events();
    expect(events.map((event) => event.type).sort()).toEqual(['inventory.adjustment.posted', 'inventory.adjustment.posted', 'inventory.receipt.posted',
      'inventory.service_order.consumed']);
    for (const event of events) {
      for (const line of event.lines) {
        expect(line).toMatchObject({ role: 'valor_estoque', basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null });
      }
      expect(JSON.stringify(event)).not.toMatch(/"(account(Id|Code)|ledgerAccount\w*|contaContabil|debit\w*|credit\w*)":/u);
    }
    // O contrato recusa conta, razão financeiro ou papel do estoque fora do domínio inventory.
    const base = events[0]! as AccountingEventPayload;
    const strip = ({ seq: _seq, recordedAt: _at, payloadSha256: _sha, ...payload }: AccountingEvent) => payload as AccountingEventPayload;
    const payload = strip(events[0]!);
    expect(() => validateAccountingEvent({ ...payload, lines: [{ ...payload.lines[0]!, basis: 'competencia', ledgerEntryId: MAIN }] })).toThrow(AccountingEventError);
    expect(() => validateAccountingEvent({ ...payload, lines: [{ ...payload.lines[0]!, bankAccountId: MAIN }] })).toThrow(AccountingEventError);
    expect(() => buildAccountingEvent(scope, {
      type: 'finance.settlement.created', occurredOn: '2026-12-13', source: { domain: 'finance', entity: 'fin_settlements', entityId: base.id, eventId: base.id },
      lines: [{ role: 'valor_estoque', amountCents: 10, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null }],
      actor: { actorId: 'teste', actorKind: 'user' }, auditAction: 'teste.h1',
    })).toThrow(AccountingEventError);
    expect(() => buildAccountingEvent(scope, {
      type: 'inventory.receipt.posted', occurredOn: '2026-12-13', source: { domain: 'finance', entity: 'inventory_stock_movements', entityId: 'x:y', eventId: 'x' },
      lines: [], refs: { movementIds: [MAIN] }, actor: { actorId: 'teste', actorKind: 'user' }, auditAction: 'teste.h1',
    })).toThrow(AccountingEventError);
  });

  it('linha sem o movimento na lista, produto ou depósito: recusado; costDifferenceCents só na devolução de compra', async () => {
    const env = setup();
    await env.post([receipt(P, 1_000, 500)]);
    const strip = ({ seq: _seq, recordedAt: _at, payloadSha256: _sha, ...payload }: AccountingEvent) => payload as AccountingEventPayload;
    const payload = strip(env.events()[0]!);
    const line = payload.lines[0]!;
    expect(() => validateAccountingEvent({ ...payload, refs: { ...payload.refs, movementIds: [MAIN] } })).toThrow(AccountingEventError);
    const { productId: _product, ...withoutProduct } = line;
    expect(() => validateAccountingEvent({ ...payload, lines: [withoutProduct] })).toThrow(AccountingEventError);
    const { locationId: _location, ...withoutLocation } = line;
    expect(() => validateAccountingEvent({ ...payload, lines: [withoutLocation] })).toThrow(AccountingEventError);
    expect(() => validateAccountingEvent({ ...payload, refs: { ...payload.refs, costDifferenceCents: 10 } })).toThrow(AccountingEventError);
    expect(() => validateAccountingEvent({ ...payload, refs: { ...payload.refs, movementIds: [] } })).toThrow(AccountingEventError);
  });
});

describe('F5-H1: estorno e devolução de operação sem evento, e estorno em partes', () => {
  it('estorno de movimento gravado antes da H1 (sem evento) não grava evento: os dois lados ficam fora', async () => {
    const env = setup({ recorder: false });
    await env.post([receipt(P, 3_000, 1_000)]);
    const [saida] = await env.post([out('pos_sale', P, 1_000)]);
    // Agora com o gravador ligado (a H1 entrou depois da venda).
    const store = new InMemoryAccountingEventStore();
    const recorder = new InventoryAccountingRecorder({ movements: env.repository, events: store });
    const service = new StockLedgerService(env.repository, { today: () => '2026-12-13', accounting: recorder });
    await env.repository.transaction((tx) => service.post(tx, scope, ACTOR, [{ ...out('pos_reversal', P, 1_000), reversesMovementId: saida!.id, origin: origin('pdv_cancelamento', 'venda-1') }]));
    expect(store.all(scope)).toEqual([]);
  });

  it('dois estornos em momentos diferentes do mesmo evento (um movimento cada) apontam o mesmo original', async () => {
    const env = setup();
    await env.post([receipt(P, 3_000, 1_000), receipt(Q, 3_000, 900)]);
    const outputs = await env.post([out('output', P, 1_000, { origin: origin('estoque_manual', 'saida-dupla') }), out('output', Q, 1_000, { origin: origin('estoque_manual', 'saida-dupla') })]);
    const [adjustment] = ofType(env.events(), 'inventory.adjustment.posted');
    for (const movement of outputs) {
      await env.post([{ kind: 'adjustment', productId: movement.productId, locationId: MAIN, lotId: null, qtyMilli: movement.qtyMilli, reversesMovementId: movement.id,
        origin: origin('estorno_manual', movement.id), effectKey: key('estorno'), reason: 'Estorno SINTETICO' }]);
    }
    const reversed = ofType(env.events(), 'inventory.movement.reversed');
    expect(reversed).toHaveLength(2);
    expect(reversed.map((event) => event.reversalOf)).toEqual([adjustment!.id, adjustment!.id]);
    expect(reversed.reduce((sum, event) => sum + event.totalCents, 0)).toBe(-adjustment!.totalCents);
  });

  it('o estorno do financeiro continua um só por evento (a regra relaxa só no domínio inventory)', async () => {
    const store = new InMemoryAccountingEventStore();
    const settlementId = '31000000-0000-4000-8000-000000000001';
    const line = { role: 'principal' as const, amountCents: 100, basis: 'caixa' as const, categoryId: null, costCenterId: null, bankAccountId: null,
      ledgerEntryId: '31000000-0000-4000-8000-000000000002' };
    const created = buildAccountingEvent(scope, { type: 'finance.settlement.created', occurredOn: '2026-12-13', direction: 'receber',
      source: { domain: 'finance', entity: 'fin_settlements', entityId: settlementId, eventId: settlementId }, lines: [line], actor: { actorId: 'teste', actorKind: 'user' }, auditAction: 'teste.h1' });
    await store.record(undefined, created);
    const reversal = (eventId: string) => buildAccountingEvent(scope, { type: 'finance.settlement.reversed', occurredOn: '2026-12-13', direction: 'receber', reversalOf: created.id,
      source: { domain: 'finance', entity: 'fin_settlements', entityId: settlementId, eventId }, lines: [{ ...line, amountCents: -100 }],
      actor: { actorId: 'teste', actorKind: 'user' }, auditAction: 'teste.h1' });
    await store.record(undefined, reversal('estorno-1'));
    await expect(store.record(undefined, reversal('estorno-2'))).rejects.toThrow(/já estornado/u);
  });

  it('origem com caractere fora do id seguro vira referência por SHA-256 (o evento nunca quebra a operação)', () => {
    expect(inventoryOriginRef('pdv_venda', 'venda-1')).toBe('pdv_venda:venda-1');
    expect(inventoryOriginRef('pdv_venda', 'Venda-1')).toBe('pdv_venda:venda-1');
    expect(inventoryOriginRef('manual', 'nota fiscal/123')).toMatch(/^manual:sha256:[0-9a-f]{32}$/u);
    expect(inventoryOriginRef('manual', 'x'.repeat(200))).toMatch(/^manual:sha256:[0-9a-f]{32}$/u);
  });

  it('operação grande vira eventos de até 1000 linhas (cada um com os seus movimentos)', async () => {
    const env = setup();
    const ids: string[] = [];
    const products = Array.from({ length: 1_001 }, (_, index) => `12000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
    for (const productId of products) env.repository.seedProduct(scope, { productId });
    const posted: PostedMovement[] = await env.post(products.map((productId) => receipt(productId, 1_000, 10, { origin: origin('purchase_receipt', 'grande') })));
    ids.push(...posted.map((movement) => movement.id));
    const events = ofType(env.events(), 'inventory.receipt.posted');
    expect(events.map((event) => event.lines.length).sort((a, b) => a - b)).toEqual([1, 1_000]);
    expect(events.flatMap((event) => event.refs.movementIds ?? []).sort()).toEqual(ids.sort());
    expect(events.reduce((sum, event) => sum + event.totalCents, 0)).toBe(10_010);
  });
});
