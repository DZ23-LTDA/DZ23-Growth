import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InMemoryStockLedgerRepository, InventoryLedgerError, StockLedgerService, businessEndOfDay } from '../api/src/inventory/ledger/index.js';
import { InMemoryLotRepository, LotService } from '../api/src/inventory/lots/index.js';
import { InMemorySalesInventoryReads, SalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { containsCardNumber, isCardNumber } from '../api/src/pos/tef/card-terminal.port.js';

import type { LedgerReservationRow, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { SalesReservationPort } from '../api/src/inventory/sales-inventory.adapter.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * FIX-F5-O3c (achados da auditoria do FIX-F5-O3b): provas sem banco. As do Postgres real estão em f5-transacoes-cartao (o
 * MESMO corpus contra a função do banco e a recusa pelo CHECK), f5-juncao-o3 (B5 e B6) e inventory-business-unit-database
 * (B3). Dados SINTETICOS.
 */
const root = new URL('../', import.meta.url);
const src = (path: string) => readFileSync(new URL(`api/src/${path}`, root), 'utf8');
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as { code?: string; statusCode?: number; message?: string });

/* ------------------------------------------------------------------------------------------------
 * M1, B1, B2 — detector de número de cartão (o MESMO corpus roda contra a função do banco na integração)
 * ---------------------------------------------------------------------------------------------- */

type CardCase = { caso: string; texto: string; cartao: boolean };
const corpus = (JSON.parse(readFileSync(new URL('tests/fixtures/tef/cartao-corpus.SINTETICO.json', root), 'utf8')) as { casos: CardCase[] }).casos;

/** Completa o dígito verificador de Luhn (para provar as bordas da faixa 2221–2720 sem número fixo à mão). */
function withLuhn(prefix: string): string {
  for (let digit = 0; digit <= 9; digit += 1) {
    const candidate = `${prefix}${digit}`;
    let sum = 0;
    for (let index = 0; index < candidate.length; index += 1) {
      let value = candidate.charCodeAt(candidate.length - 1 - index) - 48;
      if (index % 2 === 1) {
        value *= 2;
        if (value > 9) value -= 9;
      }
      sum += value;
    }
    if (sum % 10 === 0) return candidate;
  }
  throw new Error('sem dígito verificador');
}

describe('M1/B1/B2: detector de número de cartão — janelas na corrente, espaço repetido e faixa da série 2', () => {
  const required: ReadonlyArray<[string, boolean]> = [
    ['4111 1111 1111 1111 12/28', true], ['4111 1111 1111 1111 123', true], ['4111-1111-1111-1111-12', true], ['150 4111 1111 1111 1111', true],
    ['2026-12-13 4111 1111 1111 1111', true], ['3782 822463 10005 1234', true], ['4111  1111 1111 1111', true],
    ['3526 1211 2223 3300 0181 5500 1000 0000 0000 0000 0000', false], ['2026-12-13 10:05:00', false], ['2026-12-13-10-0001-0002', false],
    ['20261213103025', false], ['ref 2026 0001 0002 0003', false],
  ];

  it.each(required)('o corpus compartilhado traz "%s" (cartão: %s)', (texto, cartao) => {
    expect(corpus.find((item) => item.texto === texto)?.cartao).toBe(cartao);
  });

  it.each(corpus.filter((item) => item.caso.startsWith('FIX-F5-O3c')).map((item) => [item.caso, item.texto, item.cartao] as const))('%s', (_caso, texto, cartao) => {
    expect(containsCardNumber(texto)).toBe(cartao);
  });

  it('B2: primeiro dígito 2 só na faixa de bandeira 2221–2720 (bordas pelo Luhn)', () => {
    expect(isCardNumber(withLuhn('222100000000000'))).toBe(true);
    expect(isCardNumber(withLuhn('272099999999999'))).toBe(true);
    expect(isCardNumber(withLuhn('222099999999999'))).toBe(false);
    expect(isCardNumber(withLuhn('272100000000000'))).toBe(false);
    expect(isCardNumber(withLuhn('2026121310302'))).toBe(false);
    // As outras bandeiras (3 a 6) seguem como antes.
    expect(isCardNumber('4111111111111111')).toBe(true);
    expect(isCardNumber('378282246310005')).toBe(true);
  });

  it('a função do banco tem as mesmas três mudanças (janelas com vizinho, espaço repetido, faixa 2221–2720)', () => {
    const up = src('database/migration/scripts/20261213000450_f5_transacoes_cartao.sql');
    const fn = up.slice(up.indexOf('CREATE FUNCTION dz23_private.f5_contains_card_number'), up.indexOf('ALTER FUNCTION dz23_private.f5_contains_card_number'));
    expect(fn).toContain("' {2,}'");
    expect(fn).toMatch(/v_start/u);
    expect(fn).toMatch(/COALESCE\(pg_catalog\.char_length\(v_chain\[v_start - 1\]\), 0\) <> 4/u);
    expect(fn).toMatch(/BETWEEN '2221' AND '2720'/u);
    // A conferência final da migração prova um caso de cada mudança no próprio banco.
    expect(up).toContain("dz23_private.f5_contains_card_number('4111 1111 1111 1111 12/28') IS NOT TRUE");
    expect(up).toContain("dz23_private.f5_contains_card_number('20261213103025') IS NOT FALSE");
  });
});

/* ------------------------------------------------------------------------------------------------
 * B4 — fim do dia em America/Sao_Paulo
 * ---------------------------------------------------------------------------------------------- */

describe('B4: fim do dia em America/Sao_Paulo nas viradas de ano, no 29/02 e no horário de verão antigo', () => {
  it.each([
    ['2026-12-31', '2027-01-01T03:00:00.000Z'],
    ['2028-02-29', '2028-03-01T03:00:00.000Z'],
    ['2027-02-28', '2027-03-01T03:00:00.000Z'],
    // 2018: o horário de verão começou à 0h de 04/11 (relógio pulou para 1h). O dia 03/11 termina às 03:00Z (0h −03:00 = 1h −02:00);
    // o dia 04/11 tem 23 horas e termina à 0h de 05/11 já em −02:00 (02:00Z).
    ['2018-11-03', '2018-11-04T03:00:00.000Z'],
    ['2018-11-04', '2018-11-05T02:00:00.000Z'],
    // 2019: o horário de verão terminou à 0h de 17/02 (relógio voltou para 23h de 16/02): o dia 16/02 tem 25 horas.
    ['2019-02-16', '2019-02-17T03:00:00.000Z'],
  ])('%s termina em %s', (date, expected) => {
    expect(businessEndOfDay(date, 'America/Sao_Paulo')).toBe(expected);
  });

  it('data que não existe (29/02 de ano comum) ou fora do formato → INVENTORY_REQUEST_INVALID', () => {
    for (const date of ['2027-02-29', '2026-13-01', '13/12/2026']) {
      expect(() => businessEndOfDay(date, 'America/Sao_Paulo'), date).toThrow(InventoryLedgerError);
      expect((() => { try { businessEndOfDay(date, 'America/Sao_Paulo'); return null; } catch (error) { return (error as InventoryLedgerError).code; } })(), date).toBe('INVENTORY_REQUEST_INVALID');
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * B5 — repetição da reserva do pedido depois de parte das reservas por lote expirar
 * ---------------------------------------------------------------------------------------------- */

const scope = { tenantId: 'tenant-o3c', companyId: 'empresa-o3c' };
const P = '10000000-0000-4000-8000-0000000003c1';
const MAIN = '20000000-0000-4000-8000-0000000003c1';
const ORDER = '30000000-0000-4000-8000-0000000003c1';

/** Porta de reservas de teste: confere o disponível como a da B4 e grava no razão em memória. */
class LotReservations implements SalesReservationPort<unknown> {
  readonly rows: LedgerReservationRow[] = [];
  readonly calls: Array<Array<{ lineId: string; lotId: string | null; qtyMilli: number }>> = [];
  constructor(private readonly ledger: InMemoryStockLedgerRepository) {}

  async reserve(tx: unknown, target: typeof scope, actorId: string, input: Parameters<SalesReservationPort<unknown>['reserve']>[3]) {
    return (await this.reserveMany(tx, target, actorId, [input]))[0]!;
  }

  async reserveMany(_tx: unknown, target: typeof scope, _actorId: string, inputs: ReadonlyArray<Parameters<SalesReservationPort<unknown>['reserve']>[3]>) {
    this.calls.push(inputs.map((input) => ({ lineId: input.owner.lineId, lotId: input.lotId, qtyMilli: input.qtyMilli })));
    return inputs.map((input) => {
      const active = this.rows.find((row) => row.ownerLineId === input.owner.lineId && this.ledger.reservationRow(target, row.id)?.status === 'ativa');
      if (active) throw new Error(`linha do dono ${input.owner.lineId} já tem reserva ativa (o índice único do banco recusaria)`);
      const balance = this.ledger.balanceRows(target).find((row) => row.locationId === input.locationId && row.productId === input.productId && row.lotId === input.lotId);
      const available = balance ? balance.onHandMilli - balance.reservedMilli - balance.blockedMilli : 0;
      if (available < input.qtyMilli) throw new InventoryLedgerError('INVENTORY_INSUFFICIENT_STOCK', `Disponível insuficiente: ${available} < ${input.qtyMilli}.`);
      const row = { locationId: input.locationId, productId: input.productId, lotId: input.lotId, qtyMilli: input.qtyMilli, ownerKind: input.owner.kind, ownerId: input.owner.id,
        ownerLineId: input.owner.lineId, expiresAt: input.expiresAt };
      const id = this.ledger.seedReservation(target, row);
      this.rows.push({ id, ...row });
      return { reservationId: id, replayed: false };
    });
  }

  async release(): Promise<number> {
    return 0;
  }
}

async function lotFixture() {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(scope, { productId: P, name: 'Queijo SINTETICO', tracksLots: true, tracksExpiry: true });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  const clock = { today: '2026-12-13' };
  const ledger = new StockLedgerService<unknown>(repository, { today: () => clock.today });
  for (const [code, expiresOn, qtyMilli] of [['L-AMANHA', '2026-12-14', 1_000], ['L-LONGE', '2027-06-01', 10_000]] as const) {
    await repository.transaction((tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'purchase_receipt', productId: P, locationId: MAIN, lotId: null, newLot: { code, expiresOn }, qtyMilli, valueCents: qtyMilli,
      origin: { kind: 'teste', id: `entrada-${code}` }, effectKey: `entrada-o3c:${code}`, reason: 'Entrada SINTETICO',
    } satisfies StockMovementRequest]));
  }
  const port = new LotReservations(repository);
  const adapter = new SalesInventoryAdapter<unknown>({
    ledger, reads: new InMemorySalesInventoryReads(repository, { scope, reserveOnSalesOrder: true, reservations: () => port.rows, actorId: 'vendedor-o3c' }),
    reservations: port, today: () => clock.today,
  });
  const lotOf = (code: string) => repository.lotRows(scope).find((lot) => lot.code === code)!.id;
  return { repository, ledger, port, adapter, lotOf, clock };
}

const order = (quantity: string): SalesDocument => JSON.parse(JSON.stringify({
  id: ORDER, kind: 'pedido', status: 'aberto', origin: 'manual', number: 9, sourceDocumentId: null,
  items: [{ id: 'linha-1', itemId: P, variantId: null, quantity, description: 'Queijo' }],
}));

describe('B5: reserva por lote — parte expirou e o pedido reserva de novo', () => {
  it('reserva só o que falta (FEFO, outro lote), sem duplicar o que segue ativo; a próxima repetição devolve o que existe', async () => {
    const f = await lotFixture();
    const [amanha, longe] = [f.lotOf('L-AMANHA'), f.lotOf('L-LONGE')];
    expect(await f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('3')))).toEqual({ reserved: 2 });
    expect(f.port.calls).toEqual([[{ lineId: `linha-1:lote:${amanha}`, lotId: amanha, qtyMilli: 1_000 }, { lineId: `linha-1:lote:${longe}`, lotId: longe, qtyMilli: 2_000 }]]);

    // O lote L-AMANHA venceu: a rotina expira a reserva dele (a da L-LONGE segue ativa).
    f.clock.today = '2026-12-15';
    f.repository.expireReservation(scope, f.port.rows[0]!.id);

    // Repetição: falta 1,000 (o que expirou) → sai do L-LONGE numa linha do dono nova (a ativa do mesmo lote não é tocada).
    expect(await f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('3')))).toEqual({ reserved: 2 });
    expect(f.port.calls[1]).toEqual([{ lineId: `linha-1:lote:${longe}:2`, lotId: longe, qtyMilli: 1_000 }]);
    const active = f.port.rows.filter((row) => f.repository.reservationRow(scope, row.id)?.status === 'ativa');
    expect(active.map((row) => [row.lotId, row.qtyMilli])).toEqual([[longe, 2_000], [longe, 1_000]]);

    // De novo: a linha já está inteira (3,000 ativos) → devolve as que existem, nada novo.
    expect(await f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('3')))).toEqual({ reserved: 2 });
    expect(f.port.calls).toHaveLength(2);
  });

  it('o que falta maior que o que expirou (a quantidade da linha mudou) → 409 INVENTORY_RESERVATION_CONFLICT, nada novo', async () => {
    const f = await lotFixture();
    await f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('3')));
    f.clock.today = '2026-12-15';
    f.repository.expireReservation(scope, f.port.rows[0]!.id);
    const changed = await errorOf(f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('5'))));
    expect(changed).toMatchObject({ code: 'INVENTORY_RESERVATION_CONFLICT', statusCode: 409 });
    expect(f.port.calls).toHaveLength(1);
  });

  it('sem disponível dentro da validade para repor o que expirou → 409 INVENTORY_LOT_EXPIRED "não foi reservado", nada novo', async () => {
    const f = await lotFixture();
    await f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('3')));
    f.clock.today = '2026-12-15';
    f.repository.expireReservation(scope, f.port.rows[0]!.id);
    // Outra reserva leva todo o resto do L-LONGE (8,000 livres).
    f.repository.seedReservation(scope, { locationId: MAIN, productId: P, lotId: f.lotOf('L-LONGE'), qtyMilli: 8_000, ownerKind: 'manual', ownerId: 'outra', ownerLineId: '1' });
    const refused = await errorOf(f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('3'))));
    // Só o lote vencido ainda tem o que faltaria: o FEFO diz que o que sobra está vencido (a mesma regra do razão).
    expect(refused).toMatchObject({ code: 'INVENTORY_LOT_EXPIRED', statusCode: 409 });
    expect(refused!.message).toMatch(/não foi reservado/u);
    expect(f.port.calls).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------
 * B6 — validade do lote com reserva ativa
 * ---------------------------------------------------------------------------------------------- */

describe('B6: alongar a validade de lote com reserva ativa é recusado (a validade só muda antes do 1º movimento)', () => {
  it('lote com reserva → PATCH da validade 409 INVENTORY_LOT_EXPIRY_LOCKED; reserva e validade intactas', async () => {
    const f = await lotFixture();
    const amanha = f.lotOf('L-AMANHA');
    await f.repository.transaction(() => f.adapter.reserveForOrder(undefined, order('1')));
    const reservation = f.port.rows[0]!;
    expect(reservation.lotId).toBe(amanha);
    const lots = new InMemoryLotRepository(f.repository);
    const service = new LotService<unknown>({ repository: lots, transaction: (_scope, work) => lots.transaction(work), auditTransaction: () => undefined, today: () => '2026-12-13' });
    const refused = await errorOf(service.update({ scope, actorId: 'gerente-o3c', audit: async () => undefined }, amanha, { expiresOn: '2027-12-31' }));
    expect(refused).toMatchObject({ code: 'INVENTORY_LOT_EXPIRY_LOCKED', statusCode: 409 });
    expect(f.repository.lotRows(scope).find((lot) => lot.id === amanha)!.expiresOn).toBe('2026-12-14');
    expect(f.repository.reservationRow(scope, reservation.id)).toMatchObject({ status: 'ativa', expiresAt: reservation.expiresAt });
  });
});
