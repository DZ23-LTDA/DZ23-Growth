/**
 * F5-B4 (ADR-0007 §2.8, §2.9 (c2)): o serviço de reservas — implementa `ReservationPort<Tx>` sobre um
 * `InventoryHoldRepository<Tx>` (Postgres ou memória). Roda na transação de quem chama (nunca abre conexão).
 *
 *   reserve / reserveMany (dono = venda | ordem_servico | manual):
 *     0. confere os pedidos e lê catálogo, depósitos e lotes (sem trava);
 *     1. T2 — trava as reservas ATIVAS das linhas do dono (`FOR UPDATE`, por id). A mesma linha com a MESMA reserva
 *        (produto, depósito, lote, quantidade) → devolve a gravada (`replayed`); com outra → 409 INVENTORY_RESERVATION_CONFLICT;
 *     2. depósitos `FOR SHARE` (corrida com a desativação; inativo → 409 INVENTORY_LOCATION_INACTIVE);
 *     3. T3 só COMPARTILHADA (`FOR KEY SHARE` na linha da empresa: a FK da reserva toma essa trava na inserção, e ela
 *        tem de vir antes de T5 — senão fecha ciclo com o `post`, que trava a empresa `FOR UPDATE` e espera T5; impasse
 *        provado no Postgres) → T5 — trava as linhas do depósito × lote (ordem `(location_id, product_id, lot_id NULLS
 *        FIRST)`); sem T4 e sem mudar a empresa;
 *     4. reconfere (sem trava) se outra transação gravou a reserva da mesma linha enquanto esperava T5 → repetição;
 *     5. disponível = em mãos − reservado − bloqueado ≥ pedido, senão 409 INVENTORY_INSUFFICIENT_STOCK com o disponível;
 *     6. grava a reserva e soma o reservado (o CHECK do banco é a rede: reservado + bloqueado ≤ em mãos).
 *   release (dono, todas as linhas ou uma): T2 → T5; marca `liberada` e baixa o reservado. Repetir devolve 0 (nunca em dobro).
 *   releaseById (rota): só reserva `manual`; repetição da liberada → a mesma (sem baixar de novo).
 *   expireOne (rotina `reservas-expiradas`): T2 da reserva → T5; só se ativa E vencida no relógio injetado; uma vez só.
 * CONSUMIR não é daqui: é o `post` do razão com `consumeReservation` (T2 → T3 → T4 → T5 na mesma chamada).
 */
import { hkdfSync } from 'node:crypto';

import { DEFAULT_BUSINESS_TIME_ZONE, businessToday } from '../../../../shared/src/business-date.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { InventoryLedgerError, businessEndOfDay } from '../ledger/index.js';
import { balanceKeyOf, insufficientHold, positiveQtyMilli, resolveHoldTargets, UUID_PATTERN } from './hold-target.js';
import { InventoryHoldError, RESERVATION_OWNER_KINDS } from './reservation.types.js';

import type { HoldBalanceRow, InventoryHoldRepository, ReservationRow } from './reservation.repository.js';
import type {
  HoldOptions, InventoryReservation, InventoryScope, ReservationOwner, ReservationOwnerFilter, ReservationOwnerKind, ReservationPort, ReserveInput, ReserveResult,
} from './reservation.types.js';

export interface ReservationServiceDeps {
  /** Relógio (validade, liberação, expiração). Padrão: agora. */
  now?: () => Date;
  /** Dia fixo (AAAA-MM-DD) para lote vencido, para teste. Sem ele: o dia de `now` no fuso da EMPRESA, lido na transação recebida. */
  today?: () => string;
}

/** Ator da rotina de expiração (trilha). */
export const RESERVATION_EXPIRY_ACTOR = 'sistema:reservas-expiradas';

const OWNER_KINDS = new Set<string>(RESERVATION_OWNER_KINDS);
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const ownerKeyOf = (owner: { kind: string; id: string; lineId: string }) => `${owner.kind}|${owner.id}|${owner.lineId}`;

const invalid = (message: string, details?: Record<string, unknown>) => new InventoryHoldError('INVENTORY_RESERVATION_INVALID', message, details);

type NormalizedReserve = {
  index: number;
  owner: ReservationOwner;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  expiresAt: string | null;
  reason: string | null;
};

/** Texto do dono (documento e linha), APARADO (FIX-F5-O3, B3): espaço em volta não cria outro dono nem outra linha. */
function normalizeOwnerText(value: unknown, label: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '' || text.length > 200) throw invalid(`${label}: de 1 a 200 caracteres.`);
  return text;
}

/** Converte a reserva gravada para a forma da API. */
export function toInventoryReservation(row: ReservationRow): InventoryReservation {
  return {
    id: row.id, owner: { kind: row.ownerKind, id: row.ownerId, lineId: row.ownerLineId }, productId: row.productId, locationId: row.locationId, lotId: row.lotId,
    qtyMilli: row.qtyMilli, status: row.status, expiresAt: row.expiresAt, reason: row.reason, createdAt: row.createdAt, createdBy: row.createdBy,
    consumedAt: row.consumedAt, releasedAt: row.releasedAt,
  };
}

/** Identidade da repetição: produto, depósito, lote e quantidade (validade e motivo ficam fora). */
const sameReservation = (row: ReservationRow, input: NormalizedReserve) => row.productId === input.productId && row.locationId === input.locationId
  && row.lotId === input.lotId && row.qtyMilli === input.qtyMilli;

/** Chave de dono da reserva MANUAL da rota: a mesma chave do pedido do mesmo ator vira o mesmo dono. */
export function manualReservationOwner(actorId: string, idempotencyKey: string): ReservationOwner {
  // Derivação HKDF-SHA256 (não é hash de senha; CodeQL js/insufficient-password-hash): só um rótulo estável do ator.
  const actor = Buffer.from(hkdfSync('sha256', actorId, 'dz23:reserva-manual:v1', '', 8)).toString('hex');
  return { kind: 'manual', id: `manual-v2:${actor}:${idempotencyKey}`, lineId: '1' };
}

export class InventoryReservationService<Tx> implements ReservationPort<Tx> {
  private readonly now: () => Date;

  constructor(private readonly repository: InventoryHoldRepository<Tx>, private readonly deps: ReservationServiceDeps = {}) {
    this.now = deps.now ?? (() => new Date());
  }

  async reserve(tx: Tx, scope: InventoryScope, actorId: string, input: ReserveInput, options: HoldOptions<Tx> = {}): Promise<ReserveResult> {
    const [result] = await this.reserveMany(tx, scope, actorId, [input], options);
    return result!;
  }

  async reserveMany(tx: Tx, scope: InventoryScope, actorId: string, inputs: readonly ReserveInput[], options: HoldOptions<Tx> = {}): Promise<ReserveResult[]> {
    try {
      return await this.reserveInside(tx, scope, actorId, inputs, options);
    } catch (error) {
      throw this.repository.translateError(error);
    }
  }

  async release(tx: Tx, scope: InventoryScope, actorId: string, owner: ReservationOwnerFilter, reason: string, options: HoldOptions<Tx> = {}): Promise<number> {
    try {
      assertActor(actorId);
      if (!owner || !OWNER_KINDS.has(owner.kind)) throw invalid('dono: use venda, ordem_servico ou manual.');
      const selector = {
        kind: owner.kind, id: normalizeOwnerText(owner.id, 'documento do dono'),
        ...(owner.lineId === undefined ? {} : { lineId: normalizeOwnerText(owner.lineId, 'linha do dono') }),
      };
      const text = normalizeReason(reason);
      // T2: as reservas ativas do dono, por id.
      const rows = await this.repository.lockOwnerReservations(tx, scope, [selector]);
      if (rows.length === 0) return 0;
      await this.closeAll(tx, scope, actorId, rows, 'liberada', text, options);
      return rows.length;
    } catch (error) {
      throw this.repository.translateError(error);
    }
  }

  /**
   * Liberação pela rota (reserva MANUAL): T2 da reserva → T5. Já liberada → a mesma, `released: false` (nada baixa de novo);
   * consumida ou expirada → 409; de venda/OS → 409 (o documento libera). `visible` decide a unidade (404 igual ao inexistente).
   */
  async releaseById(tx: Tx, scope: InventoryScope, actorId: string, id: string, reason: string, visible: (locationId: string) => boolean,
    options: HoldOptions<Tx> = {}): Promise<{ reservation: InventoryReservation; released: boolean }> {
    try {
      assertActor(actorId);
      const text = normalizeReason(reason);
      const row = UUID_PATTERN.test(id) ? await this.repository.lockReservation(tx, scope, id.toLowerCase()) : null;
      if (!row || !visible(row.locationId)) throw new InventoryLedgerError('INVENTORY_RESERVATION_NOT_FOUND', 'Reserva não encontrada nesta empresa. Atualize a lista de reservas.');
      if (row.ownerKind !== 'manual') throw new InventoryHoldError('INVENTORY_RESERVATION_OWNED_BY_DOCUMENT', undefined, { reservationId: row.id, ownerKind: row.ownerKind });
      if (row.status === 'liberada') return { reservation: toInventoryReservation(row), released: false };
      if (row.status !== 'ativa') throw new InventoryHoldError('INVENTORY_RESERVATION_CLOSED', undefined, { reservationId: row.id, status: row.status });
      const [closed] = await this.closeAll(tx, scope, actorId, [row], 'liberada', text, options);
      return { reservation: toInventoryReservation(closed!), released: true };
    } catch (error) {
      throw this.repository.translateError(error);
    }
  }

  /**
   * Expira UMA reserva (rotina): T2 da reserva → T5. Só se ainda ativa e vencida em `at`; senão nada (false) — a
   * rotina repetida, ou a reserva consumida/liberada no meio, não baixa o reservado de novo.
   */
  async expireOne(tx: Tx, scope: InventoryScope, actorId: string, id: string, at: Date, options: HoldOptions<Tx> = {}): Promise<boolean> {
    try {
      const row = await this.repository.lockReservation(tx, scope, id.toLowerCase());
      if (!row || row.status !== 'ativa' || row.expiresAt === null || Date.parse(row.expiresAt) >= at.getTime()) return false;
      await this.closeAll(tx, scope, actorId, [row], 'expirada', 'Reserva expirada (validade vencida).', options, at);
      return true;
    } catch (error) {
      throw this.repository.translateError(error);
    }
  }

  /** Reserva manual da rota: a mais recente da chave (qualquer situação) — repetição depois de liberada devolve a mesma. */
  async findManual(tx: Tx, scope: InventoryScope, owner: ReservationOwner): Promise<InventoryReservation | null> {
    try {
      const row = await this.repository.findLatestOwnerReservation(tx, scope, owner);
      return row ? toInventoryReservation(row) : null;
    } catch (error) {
      // FIX-F5-O3 (B3): como as outras leituras e escritas, o erro do banco vira o código do domínio.
      throw this.repository.translateError(error);
    }
  }

  private async reserveInside(tx: Tx, scope: InventoryScope, actorId: string, inputs: readonly ReserveInput[], options: HoldOptions<Tx>): Promise<ReserveResult[]> {
    assertActor(actorId);
    if (!Array.isArray(inputs) || inputs.length === 0) return [];
    if (inputs.length > 500) throw invalid('no máximo 500 linhas por chamada.');
    const nowMs = this.now().getTime();
    const items = inputs.map((input, index) => normalizeReserve(input, index, nowMs));
    const seen = new Set<string>();
    for (const item of items) {
      const key = ownerKeyOf(item.owner);
      if (seen.has(key)) throw invalid(`a linha ${item.owner.lineId} do dono aparece duas vezes nesta chamada.`, { requestIndex: item.index });
      seen.add(key);
    }

    /* ---- 0. leituras (sem trava) ---- */
    // FUSO-EMPRESA: o dia só decide em reserva por lote (sem lote, o fuso nem é lido).
    const timeZone = items.some((item) => item.lotId !== null) ? await businessTimeZoneOf(this.repository, tx, scope) : DEFAULT_BUSINESS_TIME_ZONE;
    const targets = await resolveHoldTargets(this.repository, tx, scope, items, { refuseExpiredOn: this.deps.today?.() ?? businessToday(this.now(), timeZone) });
    // FIX-F5-O3b (R1): reserva por lote expira no fim do dia (da empresa) da validade do lote — o menor entre o prazo pedido e a validade.
    // Assim a rotina `reservas-expiradas` libera o lote vencido antes do faturamento (a venda cai no FEFO de outro lote).
    for (const item of items) {
      const lotExpiresOn = targets[item.index]!.lot?.expiresOn ?? null;
      const lotEnd = lotExpiresOn === null ? null : businessEndOfDay(lotExpiresOn, timeZone);
      if (lotEnd !== null && (item.expiresAt === null || Date.parse(lotEnd) < Date.parse(item.expiresAt))) item.expiresAt = lotEnd;
    }

    /* ---- T2: reservas ativas das linhas do dono ---- */
    const results = new Map<number, ReserveResult>();
    const replayOrConflict = (item: NormalizedReserve, row: ReservationRow) => {
      if (!sameReservation(row, item)) {
        throw new InventoryHoldError('INVENTORY_RESERVATION_CONFLICT', undefined, { reservationId: row.id, owner: item.owner, requestIndex: item.index });
      }
      results.set(item.index, { reservationId: row.id, replayed: true });
    };
    const locked = new Map((await this.repository.lockOwnerReservations(tx, scope, items.map((item) => item.owner))).map((row) => [ownerKeyOf({ kind: row.ownerKind, id: row.ownerId, lineId: row.ownerLineId }), row]));
    for (const item of items) {
      const row = locked.get(ownerKeyOf(item.owner));
      if (row) replayOrConflict(item, row);
    }
    let pending = items.filter((item) => !results.has(item.index));
    if (pending.length > 0) {
      /* ---- depósitos FOR SHARE (inativo não reserva) ---- */
      const locations = await this.repository.lockLocations(tx, scope, pending.map((item) => item.locationId));
      for (const item of pending) {
        const location = locations.get(item.locationId);
        if (!location) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND', undefined, { locationId: item.locationId });
        if (!location.active) {
          throw new InventoryLedgerError('INVENTORY_LOCATION_INACTIVE', `O depósito ${location.code} está desativado e não reserva estoque. Ative o depósito ou escolha outro.`,
            { locationId: item.locationId });
        }
      }
      /* ---- T3 compartilhada (a FK da reserva para a empresa toma esta trava na inserção: aqui, ANTES de T5) ---- */
      await this.repository.shareCompanyStock(tx, scope, pending.map((item) => item.productId));
      /* ---- T5: linhas do depósito × lote (sem T4) ---- */
      const balances =new Map((await this.repository.lockBalances(tx, scope, actorId, pending)).map((row) => [balanceKeyOf(row), row]));
      /* ---- reconferência: outra transação gravou a mesma linha do dono enquanto esta esperava T5 ---- */
      const late = new Map((await this.repository.findActiveOwnerReservations(tx, scope, pending.map((item) => item.owner)))
        .map((row) => [ownerKeyOf({ kind: row.ownerKind, id: row.ownerId, lineId: row.ownerLineId }), row]));
      for (const item of pending) {
        const row = late.get(ownerKeyOf(item.owner));
        if (row) replayOrConflict(item, row);
      }
      pending = pending.filter((item) => !results.has(item.index));
      /* ---- aplica na ordem pedida ---- */
      for (const item of pending) {
        const target = targets[item.index]!;
        const balance = balances.get(balanceKeyOf(item));
        const available = balance ? balance.onHandMilli - balance.reservedMilli - balance.blockedMilli : 0;
        if (!balance || available < item.qtyMilli) throw insufficientHold('reservar', target, Math.max(0, available), item.qtyMilli);
        const id = await this.repository.insertReservation(tx, scope, actorId, {
          locationId: item.locationId, productId: item.productId, lotId: item.lotId, qtyMilli: item.qtyMilli, ownerKind: item.owner.kind, ownerId: item.owner.id,
          ownerLineId: item.owner.lineId, expiresAt: item.expiresAt, reason: item.reason,
        });
        balance.reservedMilli += item.qtyMilli;
        await this.repository.setBalanceHolds(tx, scope, actorId, balance.id, balance.reservedMilli, balance.blockedMilli);
        results.set(item.index, { reservationId: id, replayed: false });
        if (options.audit) {
          await options.audit({
            action: 'inventory.reservation.create', resource: 'inventory_reservations', recordId: id,
            summary: `Reserva de ${target.product.name} no depósito ${target.location.code} para ${describeOwner(item.owner.kind)}.`,
            after: {
              ownerKind: item.owner.kind, ownerId: item.owner.id, ownerLineId: item.owner.lineId, productId: item.productId, locationId: item.locationId, lotId: item.lotId,
              qtyMilli: item.qtyMilli, expiresAt: item.expiresAt, reservedAfterMilli: balance.reservedMilli,
            },
          }, tx);
        }
      }
    }
    return items.map((item) => results.get(item.index)!);
  }

  /** T5 das linhas das reservas (já travadas em T2) → fecha cada uma e baixa o reservado. */
  private async closeAll(tx: Tx, scope: InventoryScope, actorId: string, rows: readonly ReservationRow[], status: 'liberada' | 'expirada', reason: string,
    options: HoldOptions<Tx>, at: Date = this.now()): Promise<ReservationRow[]> {
    const balances = new Map<string, HoldBalanceRow>((await this.repository.lockBalances(tx, scope, actorId, rows)).map((row) => [balanceKeyOf(row), row]));
    const closed: ReservationRow[] = [];
    const when = at.toISOString();
    for (const row of rows) {
      const balance = balances.get(balanceKeyOf(row));
      if (!balance || balance.reservedMilli < row.qtyMilli) {
        throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', 'O reservado do depósito é menor que a reserva. Nada foi liberado; rode a conferência do estoque.',
          { reservationId: row.id });
      }
      if (!(await this.repository.closeReservation(tx, scope, actorId, row.id, status, when, reason))) {
        throw new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { reservationId: row.id });
      }
      balance.reservedMilli -= row.qtyMilli;
      await this.repository.setBalanceHolds(tx, scope, actorId, balance.id, balance.reservedMilli, balance.blockedMilli);
      closed.push({ ...row, status, releasedAt: when, reason });
      if (options.audit) {
        await options.audit({
          action: status === 'expirada' ? 'inventory.reservation.expired' : 'inventory.reservation.release', resource: 'inventory_reservations', recordId: row.id,
          summary: status === 'expirada' ? 'Reserva expirada: a quantidade voltou ao disponível.' : 'Reserva liberada: a quantidade voltou ao disponível.',
          before: { status: 'ativa' },
          after: {
            status, ownerKind: row.ownerKind, ownerId: row.ownerId, ownerLineId: row.ownerLineId, productId: row.productId, locationId: row.locationId, lotId: row.lotId,
            qtyMilli: row.qtyMilli, reason, reservedAfterMilli: balance.reservedMilli,
          },
        }, tx);
      }
    }
    return closed;
  }
}

function assertActor(actorId: string): void {
  if (typeof actorId !== 'string' || actorId.trim() === '' || actorId.length > 200) throw invalid('quem reserva: informe o usuário (1 a 200 caracteres).');
}

function normalizeReason(reason: unknown): string {
  if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 500) throw invalid('motivo: escreva de 1 a 500 caracteres.');
  return reason.trim();
}

function describeOwner(kind: ReservationOwnerKind): string {
  return kind === 'venda' ? 'a venda' : kind === 'ordem_servico' ? 'a ordem de serviço' : 'reserva manual';
}

function normalizeReserve(input: ReserveInput, index: number, nowMs: number): NormalizedReserve {
  if (!input || typeof input !== 'object') throw invalid(`pedido ${index + 1}: envie um objeto com a reserva.`, { requestIndex: index });
  const owner = input.owner;
  if (!owner || !OWNER_KINDS.has(owner.kind)) throw invalid(`pedido ${index + 1}: dono — use venda, ordem_servico ou manual.`, { requestIndex: index });
  if (!UUID_PATTERN.test(input.productId ?? '')) throw invalid(`pedido ${index + 1}: produto — use o id (UUID) do item ou da variação.`, { requestIndex: index });
  if (!UUID_PATTERN.test(input.locationId ?? '')) throw invalid(`pedido ${index + 1}: depósito — use o id (UUID) do depósito.`, { requestIndex: index });
  if (input.lotId !== null && (typeof input.lotId !== 'string' || !UUID_PATTERN.test(input.lotId))) {
    throw invalid(`pedido ${index + 1}: lote — use o id (UUID) do lote ou null.`, { requestIndex: index });
  }
  const qtyMilli = positiveQtyMilli(input.qtyMilli);
  let expiresAt: string | null = null;
  if (input.expiresAt !== null && input.expiresAt !== undefined) {
    if (typeof input.expiresAt !== 'string' || !ISO_WITH_ZONE.test(input.expiresAt) || Number.isNaN(Date.parse(input.expiresAt))) {
      throw new InventoryHoldError('INVENTORY_RESERVATION_EXPIRY_INVALID', undefined, { requestIndex: index });
    }
    if (Date.parse(input.expiresAt) <= nowMs) throw new InventoryHoldError('INVENTORY_RESERVATION_EXPIRY_INVALID', undefined, { requestIndex: index });
    expiresAt = new Date(Date.parse(input.expiresAt)).toISOString();
  }
  if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > 500)) throw invalid(`pedido ${index + 1}: motivo — até 500 caracteres.`, { requestIndex: index });
  return {
    index,
    owner: { kind: owner.kind, id: normalizeOwnerText(owner.id, 'documento do dono'), lineId: normalizeOwnerText(owner.lineId, 'linha do dono') },
    productId: input.productId.toLowerCase(),
    locationId: input.locationId.toLowerCase(),
    lotId: input.lotId?.toLowerCase() ?? null,
    qtyMilli,
    expiresAt,
    reason: input.reason?.trim() ? input.reason.trim() : null,
  };
}
