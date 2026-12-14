/**
 * F5-B4 (ADR-0007 §2.8, §2.9 (c2)): reserva e bloqueio de estoque por depósito × lote.
 *
 * Disponível = em mãos − reservado − bloqueado (por depósito × lote; o banco garante `reservado + bloqueado ≤ em mãos`,
 * `inventory_location_balances_available_check`, F5-B1).
 *
 * - **Reserva** (`inventory_reservations`) tem dono — `venda` (pedido de venda, B8), `ordem_servico` (OS, E3) ou `manual`
 *   (rota) —, a linha do dono e validade opcional. CRIAR e LIBERAR/EXPIRAR são deste serviço: travam a reserva do dono
 *   (T2) e depois a linha do depósito × lote (T5), sem T4, sem mudar T3 e sem `post` antes na mesma transação (criar toma
 *   T3 só COMPARTILHADA, antes de T5: é a trava que a FK da reserva para a empresa tomaria). CONSUMIR é só pelo
 *   razão, dentro do `post`, com `StockMovementRequest.consumeReservation` (não existe `ReservationPort.consume`).
 * - **Bloqueio** (`inventory_blocks`, só-inserção) reduz o disponível com motivo; liberar é linha nova (uma vez só,
 *   `inventory.approve`). Saída nunca consome bloqueado.
 *
 * Quem grava `reserved`/`blocked` na linha do depósito × lote é este serviço; o "em mãos" é só do razão.
 */
import type { AuditEvent } from '../../audit-trail/index.js';
import type { InventoryScope } from '../locations/location.types.js';

export type { InventoryScope } from '../locations/location.types.js';

export const RESERVATION_OWNER_KINDS = ['venda', 'ordem_servico', 'manual'] as const;
export type ReservationOwnerKind = (typeof RESERVATION_OWNER_KINDS)[number];
export const RESERVATION_STATUSES = ['ativa', 'consumida', 'liberada', 'expirada'] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

/** Dono da reserva: o documento (venda, OS) e a linha dele. Na reserva manual, `id` é a chave do pedido. */
export interface ReservationOwner {
  kind: ReservationOwnerKind;
  id: string;
  lineId: string;
}

/** Para liberar: todas as linhas do documento (sem `lineId`) ou uma linha. */
export interface ReservationOwnerFilter {
  kind: ReservationOwnerKind | string;
  id: string;
  lineId?: string;
}

export interface ReserveInput {
  owner: ReservationOwner;
  productId: string;
  locationId: string;
  /** Produto com lote: obrigatório (o chamador escolhe o lote antes, fora da transação). Sem lote: null. */
  lotId: string | null;
  /** > 0, milésimos. */
  qtyMilli: number;
  /** ISO 8601 com fuso, no futuro; null = sem validade (só libera pelo dono). */
  expiresAt: string | null;
  /** Texto de exibição (fora da comparação de repetição). */
  reason?: string;
}

export interface ReserveResult {
  reservationId: string;
  /** A linha do dono já tinha a MESMA reserva ativa (produto, depósito, lote e quantidade): nada novo foi gravado. */
  replayed: boolean;
}

export interface InventoryReservation {
  id: string;
  owner: ReservationOwner;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  status: ReservationStatus;
  expiresAt: string | null;
  reason: string | null;
  createdAt: string;
  createdBy: string;
  consumedAt: string | null;
  releasedAt: string | null;
}

export interface BlockInput {
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  reason: string;
}

export interface InventoryBlock {
  id: string;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  reason: string;
  createdAt: string;
  createdBy: string;
  /** Liberação (linha nova, uma vez só). */
  release: { id: string; reason: string; releasedAt: string; releasedBy: string } | null;
}

/** Grava a trilha na MESMA transação (T7). */
export type HoldAuditWriter<Tx> = (event: AuditEvent, tx: Tx) => Promise<void>;

export interface HoldOptions<Tx> {
  /** Trilha na mesma transação. Sem ela, nada é gravado na trilha (o chamador grava a dele). */
  audit?: HoldAuditWriter<Tx>;
}

/**
 * A porta da reserva (ADR-0007 §2.8). Roda na transação do chamador (que já travou o documento dele, T1); nunca abre
 * conexão. Trava T2 (reservas do dono) → depósitos `FOR SHARE` → T3 compartilhada → T5 (depósito × lote), sem T4.
 *
 * Quem reserva e baixa na mesma transação reserva DEPOIS do `post`, ou usa só o `post` com `consumeReservation`.
 */
export interface ReservationPort<Tx> {
  reserve(tx: Tx, scope: InventoryScope, actorId: string, input: ReserveInput, options?: HoldOptions<Tx>): Promise<ReserveResult>;
  /** Várias linhas de uma vez: trava tudo na ordem (dono por id; depósito × lote por `(location_id, product_id, lot_id)`) e aplica na ordem pedida. */
  reserveMany(tx: Tx, scope: InventoryScope, actorId: string, inputs: readonly ReserveInput[], options?: HoldOptions<Tx>): Promise<ReserveResult[]>;
  /** Libera as reservas ATIVAS do dono (todas as linhas, ou a `lineId`). Devolve quantas liberou (0 na repetição). */
  release(tx: Tx, scope: InventoryScope, actorId: string, owner: ReservationOwnerFilter, reason: string, options?: HoldOptions<Tx>): Promise<number>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros próprios (os comuns do estoque — saldo insuficiente, depósito, produto, lote, concorrência, idempotência — são
 * `InventoryLedgerError`, com o mesmo código da porta do razão).
 * ---------------------------------------------------------------------------------------------- */

export type InventoryHoldErrorCode =
  | 'INVENTORY_RESERVATION_INVALID'
  | 'INVENTORY_RESERVATION_CONFLICT'
  | 'INVENTORY_RESERVATION_CLOSED'
  | 'INVENTORY_RESERVATION_OWNED_BY_DOCUMENT'
  | 'INVENTORY_RESERVATION_EXPIRY_INVALID'
  | 'INVENTORY_BLOCK_INVALID'
  | 'INVENTORY_BLOCK_NOT_FOUND'
  | 'INVENTORY_BLOCK_ALREADY_RELEASED';

const ERRORS: Record<InventoryHoldErrorCode, { status: number; message: string }> = {
  INVENTORY_RESERVATION_INVALID: {
    status: 422,
    message: 'Reserva fora do formato. Informe o dono (venda, ordem_servico ou manual), o documento, a linha, o produto, o depósito e a quantidade em milésimos maior que zero.',
  },
  INVENTORY_RESERVATION_CONFLICT: {
    status: 409,
    message: 'Esta linha do documento já tem uma reserva ativa com outro produto, depósito, lote ou quantidade. Libere a reserva atual antes de reservar de novo.',
  },
  INVENTORY_RESERVATION_CLOSED: {
    status: 409,
    message: 'Esta reserva já foi consumida pela saída ou expirou; nada foi liberado. Atualize a tela.',
  },
  INVENTORY_RESERVATION_OWNED_BY_DOCUMENT: {
    status: 409,
    message: 'Esta reserva é de uma venda ou ordem de serviço e é liberada pelo próprio documento. Cancele ou altere a venda ou a OS.',
  },
  INVENTORY_RESERVATION_EXPIRY_INVALID: {
    status: 422,
    message: 'Validade da reserva fora do formato ou no passado. Use data e hora com fuso (ISO 8601) depois de agora, ou deixe sem validade.',
  },
  INVENTORY_BLOCK_INVALID: {
    status: 422,
    message: 'Bloqueio fora do formato. Informe o produto, o depósito, a quantidade em milésimos maior que zero e o motivo (até 500 caracteres).',
  },
  INVENTORY_BLOCK_NOT_FOUND: { status: 404, message: 'Bloqueio não encontrado nesta empresa. Confira a lista de bloqueios do estoque.' },
  INVENTORY_BLOCK_ALREADY_RELEASED: { status: 409, message: 'Este bloqueio já foi liberado. Confira a lista de bloqueios do estoque.' },
};

export class InventoryHoldError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: InventoryHoldErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'InventoryHoldError';
    this.statusCode = ERRORS[code].status;
  }
}

export const INVENTORY_HOLD_ERROR_CODES = Object.keys(ERRORS) as InventoryHoldErrorCode[];

export function inventoryHoldErrorStatus(code: InventoryHoldErrorCode): number {
  return ERRORS[code].status;
}
