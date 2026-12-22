/**
 * F5-B5 (plano: Tarefa B5; ADR-0007 §2.6 (2), §2.9 T1, §2.10; R-F5-04, R-F5-08): inventário com contagem cega e ajuste
 * aprovado (`inventory_counts` + `inventory_count_items`, migração 20261213000600).
 *
 * - Abrir (`inventory.edit`): grava o RETRATO do saldo de cada depósito × lote do depósito (ou só dos produtos escolhidos) e a
 *   MARCA do razão naquele instante (`pg_current_snapshot()` no Postgres). Um inventário ativo por depósito.
 * - Contar (`inventory.edit`): quem conta não recebe o saldo esperado nem custo (contagem cega). Cada linha guarda quem contou,
 *   quando e a marca do razão no instante da contagem. A segunda pessoa no mesmo item recebe 409 (recontagem é explícita,
 *   `recountOf`, e vira linha nova que aponta a anterior — nada de "a última escrita vence").
 * - Revisar (`inventory.approve`): diferença = contado − (snapshot ± movimentos do razão entre o snapshot e o instante em que o
 *   ITEM foi contado) — venda durante a contagem não vira falta. Valor ESTIMADO ao custo médio atual fora do `previewHash`.
 * - Aprovar (`inventory.approve`, T1 = o inventário): os ajustes `count_adjustment` saem pelo `post` do razão numa transação;
 *   o valor REAL é do razão (falta pelo médio; sobra pelo médio atual ou, com saldo zero, pelo último médio). Idempotente.
 *   Aprovador ≠ quem contou quando a empresa tem mais de um usuário com `inventory.approve` (senão, fica registrado).
 */
import type { InventoryActorContext, InventoryScope } from '../locations/location.types.js';

export type { InventoryActorContext, InventoryScope } from '../locations/location.types.js';

export const COUNT_STATUSES = ['aberta', 'contando', 'em_revisao', 'aprovada', 'cancelada'] as const;
export type CountStatus = (typeof COUNT_STATUSES)[number];
export const COUNT_ACTIVE_STATUSES: readonly CountStatus[] = ['aberta', 'contando', 'em_revisao'];

/** Linhas de um inventário (retrato + achadas na contagem). Acima disso, recorte por produtos. */
export const COUNT_MAX_LINES = 5_000;
/** Itens por envio de contagem. */
export const COUNT_MAX_RECORD_ITEMS = 500;
/** Produtos no recorte da abertura. */
export const COUNT_MAX_PRODUCTS = 500;

export interface CountNewLot {
  /** Maiúsculas (normalizado como o razão faz). */
  code: string;
  expiresOn: string | null;
  manufacturedOn: string | null;
}

/** A linha como o serviço devolve: a contagem VIGENTE (a última da cadeia de recontagens). */
export interface CountLine {
  /** Id da contagem vigente (a última linha da cadeia). É o `recountOf` de uma recontagem. */
  lineId: string;
  /** Id da primeira linha da cadeia (o retrato, ou a linha achada na contagem). */
  baseLineId: string;
  productId: string;
  lotId: string | null;
  newLot: CountNewLot | null;
  /** Saldo do depósito × lote no instante da abertura (0 para linha achada na contagem). */
  snapshotQtyMilli: number;
  counted: boolean;
  countedQtyMilli: number | null;
  countedBy: string | null;
  countedAt: string | null;
  recountOf: string | null;
  /** Quantas recontagens a linha teve. */
  recounts: number;
}

export interface InventoryCount {
  id: string;
  locationId: string;
  status: CountStatus;
  blind: boolean;
  version: number;
  /** Recorte por produtos (ordenados); `null` = o depósito inteiro. */
  productIds: string[] | null;
  reason: string | null;
  openedAt: string;
  createdBy: string;
  closedAt: string | null;
  closedBy: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  selfApproved: boolean | null;
  /** Valores REAIS que o razão gravou (só depois de aprovado). */
  approvedShortageCents: number | null;
  approvedSurplusCents: number | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  lines: CountLine[];
}

export interface CountOpenInput {
  locationId: string;
  productIds?: string[] | null;
  blind: boolean;
  reason?: string | null;
}

export interface CountRecordItem {
  productId: string;
  lotId?: string | null;
  newLot?: { code: string; expiresOn?: string | null; manufacturedOn?: string | null } | null;
  /** Quantidade contada em milésimos inteiros (0 = não achou nada). */
  qtyMilli: number;
  /** Recontagem explícita: o `lineId` da contagem vigente que esta substitui. */
  recountOf?: string | null;
}

export interface CountReviewLine {
  lineId: string;
  productId: string;
  lotId: string | null;
  newLot: CountNewLot | null;
  counted: boolean;
  snapshotQtyMilli: number;
  /** Σ do razão no depósito × lote entre o snapshot e o instante da contagem do item (com sinal); `null` se não contado. */
  movementsDuringCountMilli: number | null;
  /** Saldo esperado no instante da contagem do item = snapshot + movimentos (sem contagem: o snapshot). */
  expectedQtyMilli: number;
  countedQtyMilli: number | null;
  countedBy: string | null;
  countedAt: string | null;
  /** Contado − esperado (com sinal); `null` se não contado. */
  differenceMilli: number | null;
  direction: 'in' | 'out' | null;
  /** Valor ESTIMADO ao custo médio atual (fora do previewHash); `null` sem ajuste ou sem saldo para a falta. */
  estimatedValueCents: number | null;
  /** Sobra de produto que nunca teve posição: entra por 0 e marca custo desconhecido. */
  costUnknown: boolean;
  /**
   * FIX-O10C (1B-M-02): na linha de FALTA, o que está preso no depósito × lote AGORA (fora do previewHash: muda sem mudar a
   * contagem). `releasesBlockedQtyMilli`: quanto do bloqueado a aprovação libera e lança junto (ADR-0007 §2.8: descartar
   * bloqueado = liberar e lançar na mesma operação); `shortageOnReservedQtyMilli` > 0: a falta passa do disponível +
   * bloqueado e cai em reserva de venda/OS — a aprovação recusa (409 INVENTORY_COUNT_SHORTAGE_RESERVED) até o dono da
   * reserva liberá-la. `null` nas linhas sem falta.
   */
  holds: CountLineHolds | null;
}

export interface CountLineHolds {
  availableQtyMilli: number;
  reservedQtyMilli: number;
  blockedQtyMilli: number;
  releasesBlockedQtyMilli: number;
  shortageOnReservedQtyMilli: number;
}

export interface CountReview {
  count: InventoryCount;
  lines: CountReviewLine[];
  uncountedLines: number;
  estimatedShortageCents: number;
  estimatedSurplusCents: number;
  previewHash: string;
  /** FIX-O10C (1B-M-02): linhas cuja falta cai em reserva (a aprovação recusa até liberar). Vazio = aprova. */
  reservedShortageLineIds: string[];
}

export interface CountApprovedMovement {
  id: string;
  kind: 'count_adjustment';
  direction: 'in' | 'out';
  lineId: string;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  valueCents: number;
}

export interface CountApprovedLine extends CountReviewLine {
  /** Valor REAL gravado pelo razão (0 sem ajuste). */
  valueCents: number;
}

export interface CountApproved {
  count: InventoryCount;
  lines: CountApprovedLine[];
  movements: CountApprovedMovement[];
  shortageCents: number;
  surplusCents: number;
  replayed: boolean;
}

export interface CountApproveInput {
  previewHash: string;
  idempotencyKey: string;
  /** Quantos usuários da empresa têm `inventory.approve` (lido FORA da transação pela rota). */
  approverCount: number;
}

/** O contrato do plano (B5), com o resultado enriquecido (`replayed`, linhas, movimentos). */
export interface CountService {
  /** FIX-F5-O4 (B2): o recorte de depósitos (`access.visible`) é obrigatório em toda operação. */
  open(ctx: InventoryActorContext, input: CountOpenInput, idempotencyKey: string, access: { visible: (locationId: string) => boolean }): Promise<{ count: InventoryCount; replayed: boolean }>;
  recordCount(ctx: InventoryActorContext, countId: string, items: CountRecordItem[], access: { visible: (locationId: string) => boolean }): Promise<{ count: InventoryCount; replayed: boolean }>;
  review(scope: InventoryScope, countId: string, access: { visible: (locationId: string) => boolean }): Promise<CountReview>;
  approve(ctx: InventoryActorContext, countId: string, input: CountApproveInput, access: { visible: (locationId: string) => boolean }): Promise<CountApproved>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros próprios (os comuns do estoque são `InventoryLedgerError`, com o código da porta do razão).
 * ---------------------------------------------------------------------------------------------- */

export type InventoryCountErrorCode =
  | 'INVENTORY_COUNT_INVALID'
  | 'INVENTORY_COUNT_NOT_FOUND'
  | 'INVENTORY_COUNT_STATE'
  | 'INVENTORY_COUNT_LOCATION_BUSY'
  | 'INVENTORY_COUNT_IDEMPOTENCY_CONFLICT'
  | 'INVENTORY_COUNT_LINE_ALREADY_COUNTED'
  | 'INVENTORY_COUNT_RECOUNT_STALE'
  | 'INVENTORY_COUNT_ITEM_OUT_OF_SCOPE'
  | 'INVENTORY_COUNT_LOT_EXISTS'
  | 'INVENTORY_COUNT_EMPTY'
  | 'INVENTORY_COUNT_TOO_LARGE'
  | 'INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN'
  | 'INVENTORY_COUNT_SHORTAGE_RESERVED';

const ERRORS: Record<InventoryCountErrorCode, { status: number; message: string }> = {
  INVENTORY_COUNT_INVALID: {
    status: 422,
    message: 'Inventário fora do formato. Confira o depósito, os produtos e as quantidades (milésimos inteiros, zero ou mais), sem repetir o mesmo item no mesmo envio.',
  },
  INVENTORY_COUNT_NOT_FOUND: { status: 404, message: 'Inventário não encontrado nesta empresa. Confira a lista de inventários do estoque.' },
  INVENTORY_COUNT_STATE: {
    status: 409,
    message: 'O inventário está em outra etapa para esta ação. Atualize a tela: a contagem é feita até a aprovação, a revisão e a aprovação só depois de encerrada a contagem.',
  },
  INVENTORY_COUNT_LOCATION_BUSY: {
    status: 409,
    message: 'Este depósito já tem um inventário em andamento. Termine (aprove) ou cancele o inventário aberto antes de abrir outro.',
  },
  INVENTORY_COUNT_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
  INVENTORY_COUNT_LINE_ALREADY_COUNTED: {
    status: 409,
    message: 'Este item já foi contado por outra pessoa (ou com outro número). Para contar de novo, registre uma recontagem do item.',
  },
  INVENTORY_COUNT_RECOUNT_STALE: {
    status: 409,
    message: 'A recontagem aponta uma contagem que já foi substituída. Atualize a tela e reconte a partir da contagem vigente do item.',
  },
  INVENTORY_COUNT_ITEM_OUT_OF_SCOPE: { status: 422, message: 'Este produto não faz parte deste inventário. Abra um inventário que inclua o produto.' },
  INVENTORY_COUNT_LOT_EXISTS: { status: 409, message: 'Já existe um lote com este código para o produto. Escolha o lote existente em vez de cadastrar um novo.' },
  INVENTORY_COUNT_EMPTY: { status: 409, message: 'Nenhum item foi contado ainda. Conte ao menos um item antes de encerrar a contagem.' },
  INVENTORY_COUNT_TOO_LARGE: {
    status: 422,
    message: 'O depósito tem itens demais para um inventário só (até 5.000 linhas). Abra o inventário por partes, escolhendo os produtos.',
  },
  INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN: {
    status: 403,
    message: 'Quem contou itens deste inventário não pode aprovar o ajuste: a empresa tem outra pessoa que aprova inventário. Peça a ela.',
  },
  INVENTORY_COUNT_SHORTAGE_RESERVED: {
    status: 409,
    message: 'A falta contada passa do que está livre no depósito e cai em mercadoria reservada para venda ou ordem de serviço. Nada foi ajustado. Peça para liberar a reserva (ou ajustar a venda/OS) e aprove de novo.',
  },
};

export class InventoryCountError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: InventoryCountErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'InventoryCountError';
    this.statusCode = ERRORS[code].status;
  }
}

export const INVENTORY_COUNT_ERROR_CODES = Object.keys(ERRORS) as InventoryCountErrorCode[];

export function inventoryCountErrorStatus(code: InventoryCountErrorCode): number {
  return ERRORS[code].status;
}
