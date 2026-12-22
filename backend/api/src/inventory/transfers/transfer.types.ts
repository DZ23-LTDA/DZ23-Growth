/**
 * F5-B4 (ADR-0007 §2.9 (e), §2.10): transferência entre depósitos (`inventory_transfers` + `inventory_transfer_items`,
 * migração 20261213000550).
 *
 * - Nasce em rascunho (depósitos diferentes da mesma empresa, ativos, até 200 linhas, uma por produto × lote; lote nulo
 *   em produto com lote = FEFO na conclusão). Idempotente pela chave do pedido.
 * - Prévia: o que muda (linhas, disponível na origem agora) e o **valor estimado** ao custo médio atual — FORA do
 *   `previewHash`, que cobre só o que a pessoa decide (id, versão, depósitos, linhas: produto, lote, quantidade).
 * - Conclusão: T1 = a transferência `FOR UPDATE` (reconfere estado, versão e previewHash) → UMA chamada ao `post` do razão
 *   com `transfer_out` e `transfer_in` pareados por linha (`origin.lineId`; `effect_key` `transfer:<id>:<linha>:out|in`) —
 *   saída e entrada na MESMA transação; o `transfer_in` recebe o valor do par; lote e validade acompanham; o custo médio
 *   da empresa não muda. Sem saldo: 409 e nada é gravado (nem a saída). Idempotente pela chave da conclusão.
 * - Cancelar: só rascunho.
 */
import type { InventoryActorContext, InventoryScope } from '../locations/location.types.js';
import type { TransferCompleteAccess } from './transfer.service.js';

export type { InventoryActorContext, InventoryScope } from '../locations/location.types.js';

export const TRANSFER_STATUSES = ['rascunho', 'concluida', 'cancelada'] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export const TRANSFER_MAX_LINES = 200;

export interface TransferItem {
  id: string;
  lineNo: number;
  productId: string;
  /** Nulo em produto com lote = o FEFO escolhe na conclusão (e os lotes que saem entram no destino). */
  lotId: string | null;
  qtyMilli: number;
}

export interface Transfer {
  id: string;
  fromLocationId: string;
  toLocationId: string;
  status: TransferStatus;
  version: number;
  reason: string | null;
  items: TransferItem[];
  createdAt: string;
  createdBy: string;
  completedAt: string | null;
  completedBy: string | null;
  /** Valor REAL transferido (Σ saídas gravadas pelo razão = Σ entradas). Só depois de concluída. */
  completedValueCents: number | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
}

export interface TransferCreateInput {
  fromLocationId: string;
  toLocationId: string;
  reason?: string | null;
  items: Array<{ productId: string; lotId: string | null; qtyMilli: number }>;
}

export interface TransferPreviewLine {
  itemId: string;
  lineNo: number;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  /** Disponível AGORA na origem (em mãos − reservado − bloqueado; lote nulo = lotes não vencidos). */
  availableQtyMilli: number;
  sufficient: boolean;
  /** Valor estimado da linha ao custo médio atual da empresa (null se a empresa não tem a quantidade). */
  estimatedValueCents: number | null;
}

export interface TransferPreview {
  transfer: Transfer;
  lines: TransferPreviewLine[];
  /** Σ dos estimados das linhas (fora do hash; a conclusão grava e devolve o real). */
  estimatedValueCents: number;
  previewHash: string;
}

export interface TransferCompleted {
  transfer: Transfer;
  /** Movimentos gravados nesta chamada (vazio na repetição). */
  movements: Array<{ id: string; kind: 'transfer_out' | 'transfer_in'; itemId: string; productId: string; locationId: string; lotId: string | null; qtyMilli: number; valueCents: number }>;
  replayed: boolean;
}

/** O contrato do plano (B4), com o resultado enriquecido (`replayed`, movimentos). */
export interface TransferService {
  create(ctx: InventoryActorContext, input: TransferCreateInput, idempotencyKey: string): Promise<{ transfer: Transfer; replayed: boolean }>;
  preview(scope: InventoryScope, id: string): Promise<TransferPreview>;
  /** T-O14-01: a conclusão exige a conferência da contagem cega (`beforePost`), mesmo quando é `async () => undefined`. */
  complete(ctx: InventoryActorContext, id: string, input: { previewHash: string; idempotencyKey: string }, access: TransferCompleteAccess): Promise<TransferCompleted>;
  cancel(ctx: InventoryActorContext, id: string, reason: string): Promise<{ transfer: Transfer; replayed: boolean }>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros próprios (os comuns do estoque são `InventoryLedgerError`, com o código da porta do razão).
 * ---------------------------------------------------------------------------------------------- */

export type InventoryTransferErrorCode =
  | 'INVENTORY_TRANSFER_INVALID'
  | 'INVENTORY_TRANSFER_SAME_LOCATION'
  | 'INVENTORY_TRANSFER_NOT_FOUND'
  | 'INVENTORY_TRANSFER_STATE'
  | 'INVENTORY_TRANSFER_IDEMPOTENCY_CONFLICT';

const ERRORS: Record<InventoryTransferErrorCode, { status: number; message: string }> = {
  INVENTORY_TRANSFER_INVALID: {
    status: 422,
    message: 'Transferência fora do formato. Informe os depósitos de origem e destino e de 1 a 200 linhas (produto, lote ou nulo, quantidade em milésimos maior que zero), sem repetir produto e lote.',
  },
  INVENTORY_TRANSFER_SAME_LOCATION: { status: 422, message: 'A origem e o destino da transferência são o mesmo depósito. Escolha outro depósito de destino.' },
  INVENTORY_TRANSFER_NOT_FOUND: { status: 404, message: 'Transferência não encontrada nesta empresa. Confira a lista de transferências do estoque.' },
  INVENTORY_TRANSFER_STATE: {
    status: 409,
    message: 'A transferência não está mais em rascunho (já foi concluída ou cancelada). Atualize a tela; para desfazer uma concluída, faça a transferência inversa.',
  },
  INVENTORY_TRANSFER_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
};

export class InventoryTransferError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: InventoryTransferErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'InventoryTransferError';
    this.statusCode = ERRORS[code].status;
  }
}

export const INVENTORY_TRANSFER_ERROR_CODES = Object.keys(ERRORS) as InventoryTransferErrorCode[];

export function inventoryTransferErrorStatus(code: InventoryTransferErrorCode): number {
  return ERRORS[code].status;
}
