/**
 * F5-E3 (ADR-0007 §2.5, §2.8, §2.9): peças da ordem de serviço no estoque. Tudo roda na transação da OS, que JÁ travou a
 * OS (T1). Nenhuma função abre conexão; quem grava saldo e valor é o razão (`post`) e a porta de reservas (B4).
 *
 *   reconcile (OS em execução, ou peça incluída/alterada/removida durante ela): reserva cada peça pela porta da B4 com o
 *     dono `{ kind: 'ordem_servico', id: <OS>, lineId: <item>:<assinatura> }` — a assinatura muda quando produto, depósito ou
 *     quantidade mudam, então a peça alterada ganha reserva nova e a antiga é liberada. Produto com lote: uma reserva por
 *     lote, na ordem FEFO (lote não vencido, validade crescente; a porta da B4 confere de novo sob trava e a reserva vence no
 *     fim do dia da validade do lote). Ordem: a reserva obsoleta do MESMO produto e depósito de uma peça a reservar (só a
 *     quantidade mudou) é liberada ANTES, porque a porta não desconta a reserva antiga do próprio dono (FIX-O5 E-17; as travas
 *     T3 compartilhada e T5 são as mesmas, então a ordem da §2.9 não inverte); quando produto ou depósito mudam, reserva
 *     primeiro (T2 → T3 compartilhada → T5) e libera depois.
 *   consume (conclusão): UMA chamada ao `post` com `service_order_consume` por peça, consumindo as reservas dela dentro do
 *     `post` (`consumeReservation`); reserva de lote já vencido não é consumida (a baixa cai no FEFO, que não tira lote
 *     vencido); o que faltar sai por FEFO. Chave `os-consume:<OS>:<item>` (`:parte-n` quando reparte). As reservas que
 *     sobrarem são liberadas DEPOIS do `post`.
 *   reverseAll (cancelamento depois da conclusão): `service_order_reversal` com `reversesMovementId` de cada consumo, pelo
 *     valor exato (o razão desconta o que já voltou por devolução parcial), uma vez só.
 *   releaseAll (cancelamento antes da conclusão): libera todas as reservas da OS.
 *   returnPart (devolução parcial, OS concluída e não faturada): `service_order_reversal` com `returnsMovementId`, pelo valor
 *     proporcional que o razão calcula.
 */
import { createHash, randomUUID } from 'node:crypto';

import { businessToday } from '../../../../shared/src/business-date.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { InventoryLedgerError, isExpired, pickFefo } from '../../inventory/ledger/index.js';
import {
  consumeEffectKey, returnEffectKey, reversalEffectKey, scopeOf, SERVICE_ORDER_RESERVATION_OWNER, SERVICE_ORDER_STOCK_ORIGIN,
} from '../execution/execution.types.js';
import { ServiceOrderError } from '../service-order.errors.js';

import type { LedgerLocationRow, LedgerProductRow, PostedMovement, StockMovementRequest } from '../../inventory/ledger/index.js';
import type { LedgerReservationRow } from '../../inventory/ledger/stock-ledger.repository.js';
import type { HoldOptions, ReserveInput } from '../../inventory/reservations/reservation.types.js';
import type { ItemRow, OrderRow } from '../orders/order.repository.js';
import type { ServiceOrderContext } from '../service-order.types.js';
import type { ConsumedMovementRow, PartMovementRow, ServiceOrderExecutionDeps } from '../execution/execution.types.js';

const lower = (value: string) => value.toLowerCase();

/** Assinatura do conteúdo da peça (produto, depósito, quantidade) na linha do dono da reserva. */
export function pieceSignature(productId: string, locationId: string, qtyMilli: number): string {
  return createHash('sha256').update(`${lower(productId)}|${lower(locationId)}|${qtyMilli}`, 'utf8').digest('hex').slice(0, 12);
}

/** Linha do dono da reserva da peça: `<item>:<assinatura>` (sem lote) ou `<item>:<assinatura>:lote:<lote>`. */
export const pieceReservationLine = (itemId: string, signature: string, lotId?: string | null) =>
  lotId ? `${itemId}:${signature}:lote:${lotId}` : `${itemId}:${signature}`;

const belongsTo = (reservation: LedgerReservationRow, prefix: string) => reservation.ownerLineId === prefix || reservation.ownerLineId.startsWith(`${prefix}:lote:`);

type Piece = { item: ItemRow; product: LedgerProductRow; location: LedgerLocationRow; prefix: string };

export class ServiceOrderParts<Tx> {
  private readonly now: () => Date;

  constructor(private readonly deps: ServiceOrderExecutionDeps<Tx>) {
    this.now = deps.now ?? (() => new Date());
  }

  /** O dia de negócio da empresa (FUSO-EMPRESA), na transação da OS e sem trava. */
  private async todayOf(tx: Tx, ctx: ServiceOrderContext): Promise<string> {
    return this.deps.today?.() ?? businessToday(this.now(), await businessTimeZoneOf(this.deps.reads, tx, scopeOf(ctx)));
  }

  /** As peças da OS com produto e depósito conferidos (depósito fora do alcance da sessão = o mesmo erro do inexistente). */
  private async pieces(tx: Tx, ctx: ServiceOrderContext, order: OrderRow, items: readonly ItemRow[]): Promise<Piece[]> {
    const pieces = items.filter((item) => item.kind === 'peca');
    if (pieces.length === 0) return [];
    let fallback: LedgerLocationRow | null = null;
    const explicit = [...new Set(pieces.map((item) => item.locationId).filter((id): id is string => id !== null).map(lower))];
    const locations = explicit.length > 0 ? await this.deps.reads.locations(tx, scopeOf(ctx), explicit) : new Map<string, LedgerLocationRow>();
    const products = await this.deps.reads.products(tx, scopeOf(ctx), pieces.map((item) => lower(item.productId ?? '')));
    const result: Piece[] = [];
    for (const item of pieces) {
      const product = products.get(lower(item.productId ?? ''));
      if (!product) throw new ServiceOrderError('SERVICE_ORDER_PRODUCT_NOT_FOUND', { itemId: item.id });
      if (product.type !== 'produto') {
        throw new InventoryLedgerError('INVENTORY_PRODUCT_NOT_STOCKABLE',
          `A peça "${item.description}" não é um produto com estoque próprio (serviço ou kit). Use um produto do catálogo como peça.`, { itemId: item.id, productId: product.productId });
      }
      let location: LedgerLocationRow | undefined;
      if (item.locationId === null) {
        // Sem depósito escolhido: o padrão de venda da unidade da OS (sem unidade: o da empresa), ADR-0007 §2.7.
        fallback ??= await this.deps.stock.resolveDefaultSalesLocation(tx, scopeOf(ctx), ctx.actorId, order.businessUnitId);
        location = fallback;
      } else {
        location = locations.get(lower(item.locationId));
      }
      // Unidade da sessão: depósito de unidade fora do alcance responde como o inexistente (FIX-F5-O1: lista vazia = só sem unidade).
      if (!location || (ctx.unitIds !== null && location.businessUnitId !== null && !ctx.unitIds.includes(location.businessUnitId))) {
        throw new ServiceOrderError('SERVICE_ORDER_LOCATION_NOT_FOUND', { itemId: item.id });
      }
      // FIX-O10C (1B-B-01): o depósito escolhido na peça tem de ser da unidade da OS (ou da empresa, sem unidade). Depósito de
      // OUTRA unidade recusa — também para o dono e para quem alcança as duas unidades —, com o mesmo 422 do inexistente
      // (a peça baixaria o saldo de uma unidade para um serviço faturado em outra).
      if (item.locationId !== null && location.businessUnitId !== null && lower(location.businessUnitId) !== lower(order.businessUnitId ?? '')) {
        throw new ServiceOrderError('SERVICE_ORDER_LOCATION_NOT_FOUND', { itemId: item.id });
      }
      result.push({ item, product, location, prefix: pieceReservationLine(item.id, pieceSignature(product.productId, location.id, item.qtyMilli)) });
    }
    return result;
  }

  /** Reserva o que falta e libera o que não serve mais (peça removida ou alterada). */
  async reconcile(tx: Tx, ctx: ServiceOrderContext, order: OrderRow, items: readonly ItemRow[]): Promise<{ reserved: number; released: number }> {
    const pieces = await this.pieces(tx, ctx, order, items);
    const existing = await this.deps.reads.activeReservations(tx, scopeOf(ctx), order.id);
    const kept = new Set<string>();
    const missing: Piece[] = [];
    for (const piece of pieces) {
      const mine = existing.filter((reservation) => belongsTo(reservation, piece.prefix));
      if (mine.length > 0) for (const reservation of mine) kept.add(reservation.id);
      else missing.push(piece);
    }
    const obsolete = existing.filter((reservation) => !kept.has(reservation.id));
    // FIX-O5 E-17: a reserva obsoleta do MESMO produto e depósito de uma peça a reservar sai ANTES (a porta não desconta a
    // reserva antiga do próprio dono: sem isso, mudar a quantidade com o estoque todo reservado pela peça dava 409).
    const sameSpot = new Set(missing.map((piece) => `${lower(piece.product.productId)}|${lower(piece.location.id)}`));
    const releaseFirst = new Set(obsolete.filter((reservation) => sameSpot.has(`${lower(reservation.productId)}|${lower(reservation.locationId)}`))
      .map((reservation) => reservation.ownerLineId));
    let released = await this.releaseLines(tx, ctx, order, [...releaseFirst]);
    const inputs: ReserveInput[] = [];
    const taken = new Map<string, number>();
    const today = missing.some((piece) => piece.product.tracksLots) ? await this.todayOf(tx, ctx) : '';
    for (const piece of missing) {
      const owner = (lineId: string) => ({ kind: SERVICE_ORDER_RESERVATION_OWNER, id: order.id, lineId });
      const reason = `OS ${order.number}: peça reservada para a execução`;
      if (!piece.product.tracksLots) {
        inputs.push({ owner: owner(piece.prefix), productId: piece.product.productId, locationId: piece.location.id, lotId: null, qtyMilli: piece.item.qtyMilli, expiresAt: null, reason });
        continue;
      }
      for (const pick of await this.lotPicks(tx, ctx, order, piece, taken, today)) {
        taken.set(pick.lotId, (taken.get(pick.lotId) ?? 0) + pick.qtyMilli);
        inputs.push({ owner: owner(`${piece.prefix}:lote:${pick.lotId}`), productId: piece.product.productId,
          locationId: piece.location.id, lotId: pick.lotId, qtyMilli: pick.qtyMilli, expiresAt: null, reason });
      }
    }
    if (inputs.length > 0) {
      try {
        await this.deps.reservations.reserveMany(tx, scopeOf(ctx), ctx.actorId, inputs, this.trail(ctx));
      } catch (error) {
        if (error instanceof InventoryLedgerError && (error.code === 'INVENTORY_INSUFFICIENT_STOCK' || error.code === 'INVENTORY_LOT_EXPIRED')) {
          throw new InventoryLedgerError(error.code, `A peça da OS ${order.number} não foi reservada. ${error.message}`, { ...error.details });
        }
        throw error;
      }
    }
    // O resto (produto ou depósito mudou, peça removida) é liberado DEPOIS de reservar: sem saldo no destino novo, o 409
    // desfaz a transação e a reserva antiga continua.
    released += await this.releaseLines(tx, ctx, order, [...new Set(obsolete.map((reservation) => reservation.ownerLineId))].filter((lineId) => !releaseFirst.has(lineId)));
    return { reserved: inputs.length, released };
  }

  private async releaseLines(tx: Tx, ctx: ServiceOrderContext, order: OrderRow, lineIds: readonly string[]): Promise<number> {
    let released = 0;
    for (const lineId of lineIds) {
      released += await this.deps.reservations.release(tx, scopeOf(ctx), ctx.actorId, { kind: SERVICE_ORDER_RESERVATION_OWNER, id: order.id, lineId },
        `OS ${order.number}: peça removida ou alterada`, this.trail(ctx));
    }
    return released;
  }

  /** FEFO da reserva por lote (a mesma regra do razão: vencido não se reserva). Leitura sem trava; a porta confere sob T5. */
  private async lotPicks(tx: Tx, ctx: ServiceOrderContext, order: OrderRow, piece: Piece, taken: ReadonlyMap<string, number>, today: string) {
    const balances = await this.deps.reads.lotBalances(tx, scopeOf(ctx), piece.location.id, piece.product.productId);
    const candidates = balances.filter((row) => row.lotId !== null).map((row) => ({
      lotId: row.lotId!, lotCode: row.lotCode, expiresOn: row.lotExpiresOn,
      availableQtyMilli: row.onHandMilli - row.reservedMilli - row.blockedMilli - (taken.get(row.lotId!) ?? 0),
    }));
    try {
      return pickFefo(candidates, piece.item.qtyMilli, today, { allowExpired: false });
    } catch (error) {
      if (error instanceof InventoryLedgerError && (error.code === 'INVENTORY_INSUFFICIENT_STOCK' || error.code === 'INVENTORY_LOT_EXPIRED')) {
        throw new InventoryLedgerError(error.code, `A peça da OS ${order.number} não foi reservada: ${piece.product.name} no depósito ${piece.location.code}. ${error.message}`,
          { ...error.details, productId: piece.product.productId, locationId: piece.location.id, itemId: piece.item.id });
      }
      throw error;
    }
  }

  /** Conclusão: baixa as peças pelo custo médio numa chamada ao `post`, consumindo as reservas; libera as que sobraram. */
  async consume(tx: Tx, ctx: ServiceOrderContext, order: OrderRow, items: readonly ItemRow[]): Promise<PostedMovement[]> {
    const pieces = await this.pieces(tx, ctx, order, items);
    const existing = await this.deps.reads.activeReservations(tx, scopeOf(ctx), order.id);
    const expiredLots = await this.expiredLots(tx, ctx, existing);
    const used = new Set<string>();
    const requests: StockMovementRequest[] = [];
    for (const piece of pieces) {
      const base = { kind: 'service_order_consume' as const, productId: piece.product.productId, locationId: piece.location.id,
        origin: { kind: SERVICE_ORDER_STOCK_ORIGIN, id: order.id, lineId: piece.item.id }, reason: `OS ${order.number}: peça usada no serviço` };
      const mine = existing.filter((reservation) => belongsTo(reservation, piece.prefix) && !(reservation.lotId !== null && expiredLots.has(lower(reservation.lotId))));
      const parts: Array<{ reservation: LedgerReservationRow | null; qtyMilli: number }> = [];
      let remaining = piece.item.qtyMilli;
      for (const reservation of mine) {
        if (remaining <= 0) break;
        const take = Math.min(reservation.qtyMilli, remaining);
        parts.push({ reservation, qtyMilli: take });
        used.add(reservation.id);
        remaining -= take;
      }
      if (remaining > 0) parts.push({ reservation: null, qtyMilli: remaining });
      parts.forEach((part, index) => requests.push({
        ...base, lotId: part.reservation?.lotId ?? null, qtyMilli: part.qtyMilli,
        ...(part.reservation ? { consumeReservation: { kind: SERVICE_ORDER_RESERVATION_OWNER, id: order.id, lineId: part.reservation.ownerLineId } } : {}),
        effectKey: parts.length === 1 ? consumeEffectKey(order.id, piece.item.id) : `${consumeEffectKey(order.id, piece.item.id)}:parte-${index + 1}`,
      }));
    }
    const posted = requests.length === 0 ? [] : await this.post(tx, ctx, requests, `A OS ${order.number} não foi concluída.`);
    await this.link(tx, ctx, order, posted.map((movement) => ({ movement, itemId: requests[movement.requestIndex]!.origin.lineId!, kind: 'consumo' as const, reason: null })));
    // Reservas que a baixa não usou (peça alterada, lote vencido): liberadas DEPOIS do `post` (ADR-0007 §2.9 (c2)).
    for (const lineId of [...new Set(existing.filter((reservation) => !used.has(reservation.id)).map((reservation) => reservation.ownerLineId))]) {
      await this.deps.reservations.release(tx, scopeOf(ctx), ctx.actorId, { kind: SERVICE_ORDER_RESERVATION_OWNER, id: order.id, lineId }, `OS ${order.number}: reserva não usada na conclusão`, this.trail(ctx));
    }
    return posted;
  }

  /** Cancelamento antes da conclusão: libera todas as reservas da OS. */
  async releaseAll(tx: Tx, ctx: ServiceOrderContext, order: OrderRow): Promise<number> {
    return this.deps.reservations.release(tx, scopeOf(ctx), ctx.actorId, { kind: SERVICE_ORDER_RESERVATION_OWNER, id: order.id }, `OS ${order.number} cancelada`, this.trail(ctx));
  }

  /** Cancelamento depois da conclusão: estorno TOTAL de cada consumo pelo valor exato (descontado o já devolvido), uma vez. */
  async reverseAll(tx: Tx, ctx: ServiceOrderContext, order: OrderRow): Promise<PostedMovement[]> {
    const consumed = await this.deps.reads.consumedMovements(tx, scopeOf(ctx), order.id);
    if (consumed.length === 0) return [];
    const totals = await this.deps.reads.returnedTotals(tx, scopeOf(ctx), consumed.map((movement) => movement.id));
    const pending = consumed.flatMap((movement) => {
      const done = totals.get(movement.id);
      const remaining = movement.qtyMilli - (done?.qtyMilli ?? 0);
      return done?.reversed || remaining <= 0 ? [] : [{ movement, remaining }];
    });
    if (pending.length === 0) return [];
    const requests: StockMovementRequest[] = pending.map(({ movement, remaining }) => ({
      kind: 'service_order_reversal', productId: movement.productId, locationId: movement.locationId, lotId: movement.lotId, qtyMilli: remaining,
      reversesMovementId: movement.id, origin: { kind: SERVICE_ORDER_STOCK_ORIGIN, id: order.id, lineId: movement.itemId },
      effectKey: reversalEffectKey(order.id, movement.id), reason: `OS ${order.number} cancelada: estorno da peça`,
    }));
    const posted = await this.post(tx, ctx, requests, `A OS ${order.number} não foi cancelada.`);
    await this.link(tx, ctx, order, posted.map((movement) => ({ movement, itemId: requests[movement.requestIndex]!.origin.lineId!, kind: 'estorno' as const, reason: null })));
    return posted;
  }

  /** Devolução parcial de uma peça consumida (valor proporcional da saída, calculado pelo razão). */
  async returnPart(tx: Tx, ctx: ServiceOrderContext, order: OrderRow, input: { itemId: string; movementId?: string | undefined; qtyMilli: number; reason: string; requestHash: string }): Promise<PostedMovement> {
    const consumed = (await this.deps.reads.consumedMovements(tx, scopeOf(ctx), order.id)).filter((movement) => lower(movement.itemId) === lower(input.itemId));
    if (consumed.length === 0) throw new ServiceOrderError('SERVICE_ORDER_PART_NOT_CONSUMED', { itemId: input.itemId });
    let original: ConsumedMovementRow | undefined;
    if (input.movementId !== undefined) original = consumed.find((movement) => lower(movement.id) === lower(input.movementId!));
    else if (consumed.length === 1) original = consumed[0];
    else throw new ServiceOrderError('SERVICE_ORDER_PART_MOVEMENT_REQUIRED', { itemId: input.itemId, movementIds: consumed.map((movement) => movement.id) });
    if (!original) throw new ServiceOrderError('SERVICE_ORDER_PART_NOT_FOUND', { itemId: input.itemId });
    const request: StockMovementRequest = {
      kind: 'service_order_reversal', productId: original.productId, locationId: original.locationId, lotId: original.lotId, qtyMilli: input.qtyMilli,
      returnsMovementId: original.id, origin: { kind: SERVICE_ORDER_STOCK_ORIGIN, id: order.id, lineId: original.itemId },
      effectKey: returnEffectKey(order.id, input.requestHash), reason: `OS ${order.number}: devolução de peça — ${input.reason}`.slice(0, 500),
    };
    const [posted] = await this.post(tx, ctx, [request], 'A devolução da peça não foi feita.');
    await this.link(tx, ctx, order, [{ movement: posted!, itemId: original.itemId, kind: 'devolucao', reason: input.reason }]);
    return posted!;
  }

  /** Trilha da reserva na MESMA transação (inventory.reservation.*). */
  private trail(ctx: ServiceOrderContext): HoldOptions<Tx> {
    return { audit: async (event, auditTx) => ctx.audit(event, auditTx) };
  }

  private async post(tx: Tx, ctx: ServiceOrderContext, requests: StockMovementRequest[], prefix: string): Promise<PostedMovement[]> {
    try {
      return await this.deps.stock.post(tx, scopeOf(ctx), ctx.actorId, requests, { audit: async (event, auditTx) => ctx.audit(event, auditTx) });
    } catch (error) {
      if (error instanceof InventoryLedgerError && (error.code === 'INVENTORY_INSUFFICIENT_STOCK' || error.code === 'INVENTORY_LOT_EXPIRED')) {
        throw new InventoryLedgerError(error.code, `${prefix} ${error.message}`, error.details);
      }
      throw error;
    }
  }

  private async link(tx: Tx, ctx: ServiceOrderContext, order: OrderRow, rows: ReadonlyArray<{ movement: PostedMovement; itemId: string; kind: PartMovementRow['kind']; reason: string | null }>): Promise<void> {
    if (rows.length === 0) return;
    const at = this.now().toISOString();
    await this.deps.repository.insertPartMovements(tx, scopeOf(ctx), rows.map(({ movement, itemId, kind, reason }) => ({
      id: randomUUID(),
      orderId: order.id, itemId, movementId: movement.id, productId: movement.productId, kind, qtyMilli: movement.qtyMilli, valueCents: movement.valueCents,
      reason, createdAt: at, createdBy: ctx.actorId,
    })));
  }

  /** Lotes das reservas que já venceram na data de negócio (vence hoje ainda sai). */
  private async expiredLots(tx: Tx, ctx: ServiceOrderContext, reservations: readonly LedgerReservationRow[]): Promise<Set<string>> {
    const expired = new Set<string>();
    const pairs = new Map(reservations.filter((reservation) => reservation.lotId !== null).map((reservation) => [`${lower(reservation.locationId)}|${lower(reservation.productId)}`, reservation]));
    if (pairs.size === 0) return expired;
    const today = await this.todayOf(tx, ctx);
    for (const reservation of pairs.values()) {
      for (const row of await this.deps.reads.lotBalances(tx, scopeOf(ctx), reservation.locationId, reservation.productId)) {
        if (row.lotId !== null && isExpired(row.lotExpiresOn, today)) expired.add(lower(row.lotId));
      }
    }
    return expired;
  }
}
