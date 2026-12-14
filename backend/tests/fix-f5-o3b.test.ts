import { readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InMemoryStockLedgerRepository, InventoryLedgerError, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import * as reconciliation from '../api/src/inventory/ledger/stock-reconciliation.job.js';
import { InMemoryInventoryHoldRepository, InventoryReservationService } from '../api/src/inventory/reservations/index.js';
import { InMemorySalesInventoryReads, SalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { containsCardNumber } from '../api/src/pos/tef/card-terminal.port.js';
import * as receiptMath from '../api/src/purchases/receipts/receipt-math.js';
import { nonOverlappingTick } from '../api/src/scheduler/operations-worker.runtime.js';
import { splitSqlStatements } from './helpers/f5-down-transacao.js';
import { PURCHASE_SCOPE, newKey } from './helpers/purchase-fixtures.js';
import { RP, STOCKKEEPER, lineFrom, receiptFixture } from './helpers/purchase-receipt-fixtures.js';

import type { LedgerReservationRow, ReconciliationDivergence, ReconciliationLevel, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { SalesReservationPort } from '../api/src/inventory/sales-inventory.adapter.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * FIX-F5-O3b (achados da auditoria do FIX-F5-O3): provas sem banco. As do Postgres real estão em f5-juncao-o3 (R1),
 * f5-transacoes-cartao (R3, o MESMO corpus contra a função do banco) e f5-downs-autocommit (R4). Dados SINTETICOS.
 */
const root = new URL('../', import.meta.url);
const src = (path: string) => readFileSync(new URL(`api/src/${path}`, root), 'utf8');
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as { code?: string; statusCode?: number; message?: string; name?: string });

const scope = { tenantId: 'tenant-o3b', companyId: 'empresa-o3b' };
const P = '10000000-0000-4000-8000-0000000003b1';
const MAIN = '20000000-0000-4000-8000-0000000003b1';
const ORDER = '30000000-0000-4000-8000-0000000003b1';
const doc = (overrides: Record<string, unknown>): SalesDocument => JSON.parse(JSON.stringify({
  id: '30000000-0000-4000-8000-0000000003b9', kind: 'venda', status: 'confirmada', origin: 'manual', number: 7, sourceDocumentId: null,
  items: [{ id: 'linha-1', itemId: P, variantId: null, quantity: '1', description: 'Leite SINTETICO' }], ...overrides,
}));

/** Porta de reservas de teste: confere o disponível como a da B4 (409 falso aparece) e grava no razão em memória. */
class LotReservations implements SalesReservationPort<unknown> {
  readonly rows: LedgerReservationRow[] = [];
  readonly calls: Array<Array<{ lineId: string; lotId: string | null; qtyMilli: number }>> = [];
  readonly released: Array<{ lineId?: string; reason: string }> = [];
  constructor(private readonly ledger: InMemoryStockLedgerRepository) {}

  async reserve(tx: unknown, target: typeof scope, actorId: string, input: Parameters<SalesReservationPort<unknown>['reserve']>[3]) {
    return (await this.reserveMany(tx, target, actorId, [input]))[0]!;
  }

  async reserveMany(_tx: unknown, target: typeof scope, _actorId: string, inputs: ReadonlyArray<Parameters<SalesReservationPort<unknown>['reserve']>[3]>) {
    this.calls.push(inputs.map((input) => ({ lineId: input.owner.lineId, lotId: input.lotId, qtyMilli: input.qtyMilli })));
    return inputs.map((input) => {
      const balance = this.ledger.balanceRows(target).find((row) => row.locationId === input.locationId && row.productId === input.productId && row.lotId === input.lotId);
      const available = balance ? balance.onHandMilli - balance.reservedMilli - balance.blockedMilli : 0;
      if (available < input.qtyMilli) {
        throw new InventoryLedgerError('INVENTORY_INSUFFICIENT_STOCK', `Disponível insuficiente: ${available} < ${input.qtyMilli}.`, { availableQtyMilli: available });
      }
      const row = { locationId: input.locationId, productId: input.productId, lotId: input.lotId, qtyMilli: input.qtyMilli, ownerKind: input.owner.kind, ownerId: input.owner.id,
        ownerLineId: input.owner.lineId, expiresAt: input.expiresAt };
      const id = this.ledger.seedReservation(target, row);
      this.rows.push({ id, ...row });
      return { reservationId: id, replayed: false };
    });
  }

  async release(_tx: unknown, _target: typeof scope, _actorId: string, owner: { kind: string; id: string; lineId?: string }, reason: string): Promise<number> {
    this.released.push({ ...(owner.lineId ? { lineId: owner.lineId } : {}), reason });
    return 0;
  }
}

async function lotFixture(options: { today?: string; now?: Date; lots?: Array<[string, string, number]> } = {}) {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(scope, { productId: P, name: 'Leite SINTETICO', tracksLots: true, tracksExpiry: true });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  const today = options.today ?? '2026-12-13';
  const ledger = new StockLedgerService<unknown>(repository, { today: () => today });
  for (const [code, expiresOn, qtyMilli] of options.lots ?? [['L-A', '2027-01-10', 10_000], ['L-B', '2027-06-01', 10_000]]) {
    await repository.transaction((tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'purchase_receipt', productId: P, locationId: MAIN, lotId: null, newLot: { code, expiresOn }, qtyMilli, valueCents: qtyMilli,
      origin: { kind: 'teste', id: `entrada-${code}` }, effectKey: `entrada-o3b:${code}`, reason: 'Entrada SINTETICO',
    } satisfies StockMovementRequest]));
  }
  const port = new LotReservations(repository);
  const adapter = new SalesInventoryAdapter<unknown>({
    ledger, reads: new InMemorySalesInventoryReads(repository, { scope, reserveOnSalesOrder: true, reservations: () => port.rows, actorId: 'vendedor-o3b' }),
    reservations: port, today: () => today, ...(options.now ? { now: () => options.now! } : {}),
  });
  const lotOf = (code: string) => repository.lotRows(scope).find((lot) => lot.code === code)!.id;
  return { repository, ledger, port, adapter, lotOf };
}

/* ------------------------------------------------------------------------------------------------
 * R1 — reserva por lote expira no fim do dia da validade
 * ---------------------------------------------------------------------------------------------- */

describe('R1: reserva por lote expira no fim do dia da validade do lote', () => {
  const LOTTED = '10000000-0000-4000-8000-0000000003b2';
  const LOT = '40000000-0000-4000-8000-0000000003b1';
  function holds() {
    const memory = new InMemoryInventoryHoldRepository();
    memory.seedProduct(scope, { productId: LOTTED, name: 'Iogurte SINTETICO', tracksLots: true, tracksExpiry: true });
    memory.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    memory.seedLot(scope, { id: LOT, productId: LOTTED, code: 'L-AMANHA', expiresOn: '2026-12-14' });
    memory.seedOnHand(scope, { locationId: MAIN, productId: LOTTED, lotId: LOT }, 5_000);
    const service = new InventoryReservationService<unknown>(memory, { now: () => new Date('2026-12-13T15:00:00.000Z') });
    const reserve = (lineId: string, expiresAt: string | null) => memory.transaction((tx) => service.reserve(tx, scope, 'ator-o3b', {
      owner: { kind: 'venda', id: 'pedido-o3b', lineId }, productId: LOTTED, locationId: MAIN, lotId: LOT, qtyMilli: 1_000, expiresAt,
    }));
    const stored = (lineId: string) => memory.reservationRows(scope).find((row) => row.ownerLineId === lineId)!.expiresAt;
    return { reserve, stored };
  }

  it('sem prazo pedido: expira à meia-noite (America/Sao_Paulo) do dia seguinte à validade do lote', async () => {
    const { reserve, stored } = holds();
    await reserve('1', null);
    expect(stored('1')).toBe('2026-12-15T03:00:00.000Z');
  });

  it('o menor entre o prazo pedido e a validade do lote', async () => {
    const { reserve, stored } = holds();
    await reserve('antes', '2026-12-14T10:00:00.000Z');
    await reserve('depois', '2026-12-20T10:00:00.000Z');
    expect(stored('antes')).toBe('2026-12-14T10:00:00.000Z');
    expect(stored('depois')).toBe('2026-12-15T03:00:00.000Z');
  });

  it('venda faturada: reserva do pedido ainda ativa em lote já vencido (a rotina não rodou) não é consumida; a baixa sai pelo FEFO de outro lote', async () => {
    const f = await lotFixture({ today: '2026-12-15', now: new Date('2026-12-15T12:00:00.000Z'), lots: [['L-AMANHA', '2026-12-14', 5_000], ['L-LONGE', '2027-06-01', 5_000]] });
    const reservation = { locationId: MAIN, productId: P, lotId: f.lotOf('L-AMANHA'), qtyMilli: 2_000, ownerKind: 'venda', ownerId: ORDER, ownerLineId: 'linha-1:lote:x',
      expiresAt: '2026-12-15T03:00:00.000Z' };
    f.port.rows.push({ id: f.repository.seedReservation(scope, reservation), ...reservation });
    await f.repository.transaction(() => f.adapter.onSaleConfirmed(undefined, doc({ sourceDocumentId: ORDER, items: [{ id: 'linha-1', itemId: P, variantId: null, quantity: '2', description: 'Leite' }] })));
    const outputs = f.repository.movements(scope).filter((row) => row.kind === 'sale_output');
    expect(outputs.map((row) => [row.lotId, row.qtyMilli])).toEqual([[f.lotOf('L-LONGE'), -2_000]]);
    expect(f.port.released).toEqual([{ lineId: 'linha-1:lote:x', reason: 'Pedido faturado na venda nº 7: reserva não usada pela venda' }]);
  });

  it('reserva ativa em lote DENTRO da validade continua consumida pela venda (só o lote vencido sai do caminho)', async () => {
    const f = await lotFixture({ today: '2026-12-15', now: new Date('2026-12-15T12:00:00.000Z'), lots: [['L-HOJE', '2026-12-15', 5_000], ['L-LONGE', '2027-06-01', 5_000]] });
    const reservation = { locationId: MAIN, productId: P, lotId: f.lotOf('L-HOJE'), qtyMilli: 2_000, ownerKind: 'venda', ownerId: ORDER, ownerLineId: 'linha-1:lote:y' };
    const id = f.repository.seedReservation(scope, reservation);
    f.port.rows.push({ id, ...reservation });
    await f.repository.transaction(() => f.adapter.onSaleConfirmed(undefined, doc({ sourceDocumentId: ORDER, items: [{ id: 'linha-1', itemId: P, variantId: null, quantity: '2', description: 'Leite' }] })));
    expect(f.repository.movements(scope).filter((row) => row.kind === 'sale_output').map((row) => [row.lotId, row.qtyMilli])).toEqual([[f.lotOf('L-HOJE'), -2_000]]);
    expect(f.repository.reservationRow(scope, id)?.status).toBe('consumida');
    expect(f.port.released).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * R2 — duas linhas do mesmo produto com lote no mesmo pedido
 * ---------------------------------------------------------------------------------------------- */

describe('R2: reserva por lote desconta o que as linhas anteriores do pedido levam', () => {
  const order = (q1: string, q2: string) => doc({
    id: ORDER, kind: 'pedido', status: 'aberto',
    items: [{ id: 'linha-1', itemId: P, variantId: null, quantity: q1, description: 'Leite' }, { id: 'linha-2', itemId: P, variantId: null, quantity: q2, description: 'Leite' }],
  });

  it('lote A com 10 (vence antes) e B com 10, duas linhas de 6 → A:6, A:4, B:2 (sem 409 falso)', async () => {
    const f = await lotFixture();
    expect(await f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('6', '6')))).toEqual({ reserved: 3 });
    const [a, b] = [f.lotOf('L-A'), f.lotOf('L-B')];
    expect(f.port.calls).toEqual([[
      { lineId: `linha-1:lote:${a}`, lotId: a, qtyMilli: 6_000 },
      { lineId: `linha-2:lote:${a}`, lotId: a, qtyMilli: 4_000 },
      { lineId: `linha-2:lote:${b}`, lotId: b, qtyMilli: 2_000 },
    ]]);
  });

  it('repetição com a MESMA quantidade devolve as reservas; com outra quantidade → 409 INVENTORY_RESERVATION_CONFLICT (como a linha sem lote)', async () => {
    const f = await lotFixture();
    await f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('6', '6')));
    expect(await f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('6', '6')))).toEqual({ reserved: 3 });
    const changed = await errorOf(f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('6', '7'))));
    expect(changed).toMatchObject({ code: 'INVENTORY_RESERVATION_CONFLICT', statusCode: 409 });
    expect(f.port.calls).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------
 * R3 — detector de número de cartão (o MESMO corpus roda contra a função do banco na integração)
 * ---------------------------------------------------------------------------------------------- */

type CardCase = { caso: string; texto: string; cartao: boolean };
const corpus = (JSON.parse(readFileSync(new URL('tests/fixtures/tef/cartao-corpus.SINTETICO.json', root), 'utf8')) as { casos: CardCase[] }).casos;

describe('R3: número de cartão — contíguo ou só nos formatos de cartão, com o mesmo separador', () => {
  it('o corpus tem positivos e negativos de cada classe pedida', () => {
    expect(corpus.filter((item) => item.cartao).length).toBeGreaterThanOrEqual(15);
    expect(corpus.filter((item) => !item.cartao).length).toBeGreaterThanOrEqual(15);
  });

  it.each(corpus.map((item) => [item.caso, item.texto, item.cartao] as const))('%s', (_caso, texto, cartao) => {
    expect(containsCardNumber(texto)).toBe(cartao);
  });

  it('a função do banco segue a MESMA regra (normaliza os espaços, separador igual, formatos de cartão)', () => {
    const up = src('database/migration/scripts/20261213000450_f5_transacoes_cartao.sql');
    const fn = up.slice(up.indexOf('CREATE FUNCTION dz23_private.f5_contains_card_number'), up.indexOf('ALTER FUNCTION dz23_private.f5_contains_card_number'));
    expect(fn).toContain("'([0-9]+)([^0-9]*)'");
    expect(fn).toMatch(/\\u00a0/u);
    expect(fn).toContain("'^[ .:/_,-]+$'");
  });
});

/* ------------------------------------------------------------------------------------------------
 * BAIXOS
 * ---------------------------------------------------------------------------------------------- */

describe('B1: teto do recebimento — cada limite com a sua mensagem', () => {
  it('produtos acima de R$ 999.999.999.999,99 → a mensagem dos produtos', () => {
    const error = (() => { try { receiptMath.assertReceiptTotals([{ productCents: 99_999_999_999_999, costCents: 1 }, { productCents: 1, costCents: 1 }]); return null; } catch (failure) { return failure as { code: string; message: string }; } })();
    expect(error).toMatchObject({ code: 'PURCHASE_RECEIPT_INVALID' });
    expect(error!.message).toMatch(/total dos produtos.*R\$ 999\.999\.999\.999,99/u);
  });

  it('custo acima do inteiro seguro (produtos dentro do teto) → a mensagem do custo, com o limite do custo', () => {
    const error = (() => { try { receiptMath.assertReceiptTotals([{ productCents: 1_000, costCents: Number.MAX_SAFE_INTEGER }, { productCents: 1_000, costCents: 1 }]); return null; } catch (failure) { return failure as { code: string; message: string }; } })();
    expect(error).toMatchObject({ code: 'PURCHASE_RECEIPT_INVALID' });
    expect(error!.message).toMatch(/custo total.*R\$ 90\.071\.992\.547\.409,91/u);
    expect(error!.message).not.toMatch(/999\.999\.999\.999,99/u);
  });
});

describe('B2: uuidList do razão vem de sql-lists.ts (sem cópia)', () => {
  it('stock-ledger.repository.ts importa e não declara o seu', () => {
    const text = src('inventory/ledger/stock-ledger.repository.ts');
    expect(text).not.toMatch(/const uuidList\s*=/u);
    expect(text).toMatch(/import \{[^}]*\buuidList\b[^}]*\} from '\.\/sql-lists\.js'/u);
  });
});

describe('B3: tick_skipped uma vez por rodada longa', () => {
  it('a guarda avisa a primeira rodada pulada de cada rodada longa (não a cada intervalo)', async () => {
    const releases: Array<() => void> = [];
    const skips: number[] = [];
    const tick = nonOverlappingTick(async () => { await new Promise<void>((resolve) => { releases.push(resolve); }); return true; }, { onFirstSkip: () => { skips.push(Date.now()); } });
    const first = tick();
    for (let interval = 0; interval < 4; interval += 1) expect(await tick()).toBe('em_andamento');
    expect(skips).toHaveLength(1);
    releases.shift()!();
    await first;
    const second = tick();
    for (let interval = 0; interval < 3; interval += 1) expect(await tick()).toBe('em_andamento');
    releases.shift()!();
    await second;
    expect(skips).toHaveLength(2);
    expect(src('scheduler/operations.main.ts')).toMatch(/onFirstSkip/u);
  });
});

describe('B4: dono / unidade / acesso dos plugins de estoque num helper só', () => {
  const plugins = ['inventory-locations.ts', 'inventory-lots.ts', 'inventory-reservations.ts', 'inventory-transfers.ts', 'inventory-v2.ts'];
  it.each(plugins)('%s usa o helper compartilhado e não copia o bloco', (file) => {
    const text = src(`plugins/${file}`);
    expect(text).not.toMatch(/const ownerRequests = new WeakSet/u);
    expect(text).not.toMatch(/function unitAllowed\(/u);
    expect(text).not.toMatch(/const accessFirst = /u);
    expect(text).toMatch(/from '\.\/inventory-route-access\.js'/u);
  });
});

describe('B5: separador de comandos dos downs — comentário de bloco e literal com dólar de verdade', () => {
  it('comentário /* */ (aninhado, com ; dentro) não corta o comando', () => {
    expect(splitSqlStatements('SELECT 1; /* a; /* b; */ c; */ SELECT 2;')).toEqual(['SELECT 1;', ' /* a; /* b; */ c; */ SELECT 2;']);
  });

  it('$ dentro de identificador não abre literal com dólar', () => {
    expect(splitSqlStatements('SELECT a$b$c FROM t; SELECT 2;')).toEqual(['SELECT a$b$c FROM t;', ' SELECT 2;']);
  });

  it("literal E'…' com \\' escapado não fecha antes da hora", () => {
    expect(splitSqlStatements("SELECT E'a\\';b'; SELECT 2;")).toEqual(["SELECT E'a\\';b';", ' SELECT 2;']);
  });

  it('cada down/ da F5 é separado sem perder texto (a junção devolve o arquivo)', () => {
    const dir = new URL('api/src/database/migration/scripts/down/', root);
    for (const name of readdirSync(dir).filter((file) => /^20261213\d{6}_f5_.+\.sql$/u.test(file))) {
      const sql = readFileSync(new URL(name, dir), 'utf8');
      const joined = splitSqlStatements(sql).join('');
      expect(sql.startsWith(joined) || sql.replace(/\s+$/u, '').startsWith(joined.replace(/\s+$/u, '')), name).toBe(true);
    }
  });
});

describe('B6: testes que não ficam vermelhos por desenho nas próximas ondas', () => {
  it('cada migração da F5 tem o seu down/ com o mesmo nome (sem contagem fixa)', () => {
    const scripts = new URL('api/src/database/migration/scripts/', root);
    const f5 = (dir: URL) => readdirSync(dir).filter((name) => /^20261213\d{6}_f5_.+\.sql$/u.test(name)).sort();
    expect(f5(new URL('down/', scripts))).toEqual(f5(scripts));
    expect(f5(scripts).length).toBeGreaterThan(0);
  });

  it('os testes de "origem desconhecida" usam origem fictícia (não a da OS, que a E4 traz)', () => {
    for (const file of ['tests/fix-f5-o3.test.ts', 'tests/sales-inventory-adapter.test.ts']) {
      const text = readFileSync(new URL(file, root), 'utf8');
      expect(text, file).not.toMatch(/origin: 'ordem_servico' \}\)\)\.then/u);
      expect(text, file).toMatch(/origem_ficticia/u);
    }
  });
});

describe('B7: nível de valor da conferência por switch exaustivo', () => {
  const levels: ReadonlyArray<[ReconciliationLevel, boolean]> = [
    ['empresa_x_depositos', false], ['unidade_x_depositos', false], ['empresa_x_razao_quantidade', false], ['empresa_x_razao_valor', true],
    ['deposito_x_razao', false], ['saldo_zero_com_valor', true], ['reservado_x_reservas', false], ['bloqueado_x_bloqueios', false],
  ];
  it.each(levels)('%s → valor? %s', (level, value) => {
    expect(reconciliation.isValueLevel(level)).toBe(value);
    const divergence: ReconciliationDivergence = { level, productId: P, found: '2', expected: '1', difference: '1' };
    expect('foundCents' in (reconciliation.reconciliationAuditEvent(divergence).after ?? {})).toBe(value);
  });

  it('sem lista fixa: switch com o caso nunca (o compilador obriga o nível novo a ser classificado)', () => {
    const text = src('inventory/ledger/stock-reconciliation.job.ts');
    expect(text).not.toMatch(/VALUE_LEVELS/u);
    expect(text).toMatch(/switch \(level\)/u);
    expect(text).toMatch(/const unclassified: never = level/u);
  });
});

describe('B8: dublês em memória com o código do domínio para a mesma condição', () => {
  it('recebimento: item sem entrada no estoque → STATUS_INVALID; divergência sem aceite → PURCHASE_DIVERGENCE_NOT_ACCEPTED (nunca CONCURRENT_UPDATE)', async () => {
    const f = receiptFixture();
    const keeper = f.ctx('estoquista-1', STOCKKEEPER);
    const order = await f.approvedOrder({ supplierPartyId: RP.supplierA, locationId: RP.location, lines: [{ productId: RP.productA, qtyMilli: 1_000, unitPriceCents: 100 }] });
    const { receipt } = await f.receipts.start(keeper, { purchaseOrderId: order.id, supplierPartyId: RP.supplierA, locationId: RP.location }, newKey('o3b-dubles'));
    // 2 de 1 pedido: divergência "a mais" (pede aceite).
    const conferred = await f.receipts.setLines(keeper, receipt.id, [lineFrom(order.lines[0]!, 2_000)], 1);
    expect(conferred.divergences.some((item) => item.blocking)).toBe(true);
    const change = { version: conferred.version + 1, key: newKey('o3b-conf'), fingerprint: '0'.repeat(64), at: '2027-03-10T12:00:00.000Z', by: 'estoquista-1' };
    const unposted = await errorOf(f.backend.receipts.confirm(undefined, PURCHASE_SCOPE, receipt.id, change, conferred.version));
    expect(unposted).toMatchObject({ name: 'PurchaseReceiptError', code: 'PURCHASE_RECEIPT_STATUS_INVALID' });
    await f.backend.receipts.markLinesPosted(undefined, PURCHASE_SCOPE, receipt.id, conferred.lines.map((line) => ({ lineId: line.id, movementId: newKey('mov'), lotId: null })), 'teste');
    const blocking = await errorOf(f.backend.receipts.confirm(undefined, PURCHASE_SCOPE, receipt.id, change, conferred.version));
    expect(blocking).toMatchObject({ name: 'PurchaseReceiptError', code: 'PURCHASE_DIVERGENCE_NOT_ACCEPTED', statusCode: 409 });
  });

  it('pedido: inexistente → PURCHASE_ORDER_NOT_FOUND (404); fora de aprovado/parcial → PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE (o código do serviço)', async () => {
    const f = receiptFixture();
    const missing = await errorOf(f.backend.purchases.orders.addReceivedQty(undefined, PURCHASE_SCOPE, '99999999-9999-4999-8999-9999999993b0', [{ lineId: 'x', qtyMilli: 1 }], 'teste'));
    expect(missing).toMatchObject({ name: 'PurchaseError', code: 'PURCHASE_ORDER_NOT_FOUND', statusCode: 404 });
    const creator = f.ctx('comprador-1');
    const { order } = await f.orders.create(creator, { supplierPartyId: RP.supplierA, locationId: RP.location, lines: [{ productId: RP.productA, qtyMilli: 1_000, unitPriceCents: 100 }] }, newKey('o3b-rasc'));
    const draft = await errorOf(f.backend.purchases.orders.addReceivedQty(undefined, PURCHASE_SCOPE, order.id, [{ lineId: order.lines[0]!.id, qtyMilli: 1 }], 'teste'));
    expect(draft).toMatchObject({ name: 'PurchaseReceiptError', code: 'PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', statusCode: 409 });
  });
});
