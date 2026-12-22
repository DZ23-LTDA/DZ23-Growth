/**
 * F5-B6 (ADR-0007 §2.2, §2.5 (5), §2.9 (f), §2.10): ficha técnica versionada e produção simples (migração 20261213000650).
 *
 * Ficha técnica (`inventory_bills_of_materials` + `inventory_bom_items`):
 * - Uma linha por VERSÃO; componentes com quantidade de 4 casas (fator ×10⁴) POR UNIDADE do acabado.
 * - `createVersion`: a nova vale a partir de `validFrom` (hoje ou depois) e a anterior termina na véspera. Componente igual
 *   ao produto → 422 BOM_SELF_REFERENCE; ciclo (A→B→A, direto ou indireto) → 422 BOM_CYCLE. Versão gravada é imutável.
 *
 * Ordem de produção (`production_orders` + `production_order_items`):
 * - Criação: a versão da ficha VIGENTE no dia de negócio; o consumo é calculado e retratado (multiplyQty, NBR 5891 em 3 casas,
 *   por componente e por operação; 0,000 = arredondou para zero — sem movimento, com trilha `inventory.component.rounded_to_zero`).
 * - Prévia: disponível agora e custo ESTIMADO (consumo ao custo médio + adicional) FORA do `previewHash`, que cobre ordem,
 *   versão, ficha, produto, depósito, quantidade, lote do acabado, linhas e o custo adicional INFORMADO (R-F5-04).
 * - Conclusão: T1 = a ordem `FOR UPDATE` → UMA chamada ao razão com os `production_consume` (FEFO nos com lote; lote vencido
 *   não sai) e o `production_output` (valor = Σ consumos da mesma origem + custo adicional, somado pelo razão; lote do
 *   acabado como lote novo quando o produto controla lote). Sem saldo de um componente → 409 e nada é gravado.
 * - Estorno (da concluída): T1 → UMA chamada ao razão com o estorno de cada movimento da produção (`adjustment` com
 *   `reversesMovementId`): o acabado sai pelo valor exato da entrada (limitado ao valor em estoque, com a diferença à parte)
 *   e cada componente volta pelo valor exato do consumo. Uma vez só (estado + índice único do razão).
 */
import type { InventoryActorContext, InventoryScope } from '../locations/location.types.js';

export type { InventoryActorContext, InventoryScope } from '../locations/location.types.js';

export const BOM_MAX_ITEMS = 100;
/** Maior fator de `numeric(14,4)` em ×10⁴ (9.999.999.999,9999). */
export const BOM_MAX_FACTOR4 = 99_999_999_999_999;
export const PRODUCTION_STATUSES = ['rascunho', 'concluida', 'cancelada', 'estornada'] as const;
export type ProductionStatus = (typeof PRODUCTION_STATUSES)[number];
/** Origem dos movimentos da produção no razão (`origin_kind`). */
export const PRODUCTION_ORIGIN_KIND = 'producao';

export interface BomItem {
  id: string;
  lineNo: number;
  productId: string;
  /** Quantidade por unidade do acabado ×10⁴ (0,2500 = 2500). */
  factor4: number;
}

export interface BillOfMaterials {
  id: string;
  productId: string;
  version: number;
  /** AAAA-MM-DD. */
  validFrom: string;
  /** Último dia de vigência (nulo = aberta). `validFrom − 1` = período vazio (substituída no mesmo dia). */
  validTo: string | null;
  notes: string | null;
  items: BomItem[];
  createdAt: string;
  createdBy: string;
}

export interface BomComponentInput {
  productId: string;
  factor4: number;
}

export interface ProductionOutputLot {
  code: string;
  expiresOn: string | null;
  manufacturedOn: string | null;
}

export interface ProductionOrderItem {
  id: string;
  lineNo: number;
  productId: string;
  factor4: number;
  /** Consumo calculado na criação (0 = arredondou para zero). */
  qtyMilli: number;
  roundedToZero: boolean;
}

export interface ProductionOrder {
  id: string;
  productId: string;
  bomId: string;
  locationId: string;
  qtyMilli: number;
  outputLot: ProductionOutputLot | null;
  status: ProductionStatus;
  version: number;
  reason: string | null;
  items: ProductionOrderItem[];
  createdAt: string;
  createdBy: string;
  completedAt: string | null;
  completedBy: string | null;
  /** Custo adicional informado na conclusão (centavos ≥ 0). */
  extraCostCents: number | null;
  /** Σ dos consumos gravados pelo razão (custo médio). */
  consumedValueCents: number | null;
  /** Valor do acabado = consumido + adicional. */
  outputValueCents: number | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  reversedAt: string | null;
  reversedBy: string | null;
  reverseReason: string | null;
  /** Valor que saiu do acabado no estorno (limitado ao valor em estoque). */
  reversedOutputValueCents: number | null;
  /** Valor que voltou aos componentes no estorno (= consumido). */
  reversedConsumedValueCents: number | null;
  /** Valor desejado do acabado − valor que saiu (fora do razão). */
  reverseCostDifferenceCents: number | null;
}

export interface ProductionCreateInput {
  productId: string;
  locationId: string;
  qtyMilli: number;
  outputLot?: { code: string; expiresOn?: string | null; manufacturedOn?: string | null } | null;
  reason?: string | null;
}

export interface ProductionPreviewLine {
  itemId: string;
  lineNo: number;
  productId: string;
  qtyMilli: number;
  roundedToZero: boolean;
  /** Disponível AGORA no depósito (em mãos − reservado − bloqueado; lotes vencidos fora). */
  availableQtyMilli: number;
  sufficient: boolean;
  /** Consumo estimado ao custo médio atual (null se a empresa não tem a quantidade). */
  estimatedValueCents: number | null;
}

export interface ProductionPreview {
  order: ProductionOrder;
  lines: ProductionPreviewLine[];
  extraCostCents: number;
  /** Σ dos estimados (fora do hash; a conclusão grava e devolve o real). */
  estimatedConsumedValueCents: number;
  estimatedOutputValueCents: number;
  sufficient: boolean;
  previewHash: string;
}

export interface ProductionMovement {
  id: string;
  kind: string;
  itemId: string | null;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  valueCents: number;
}

export interface ProductionCompleted {
  order: ProductionOrder;
  /** Movimentos gravados nesta chamada (vazio na repetição). */
  movements: ProductionMovement[];
  replayed: boolean;
}

export interface ProductionReversePreview {
  order: ProductionOrder;
  /** Os movimentos que o estorno desfaz, com o valor exato de cada um. */
  movements: ProductionMovement[];
  /** Disponível AGORA do acabado no depósito e lote em que entrou. */
  outputAvailableQtyMilli: number;
  sufficient: boolean;
  previewHash: string;
}

export interface ProductionReversed {
  order: ProductionOrder;
  movements: ProductionMovement[];
  replayed: boolean;
}

/* ------------------------------------------------------------------------------------------------
 * Erros próprios (os comuns do estoque são `InventoryLedgerError`, com o código da porta do razão).
 * ---------------------------------------------------------------------------------------------- */

export type InventoryProductionErrorCode =
  | 'BOM_INVALID'
  | 'BOM_SELF_REFERENCE'
  | 'BOM_CYCLE'
  | 'BOM_NOT_FOUND'
  | 'BOM_VERSION_CONFLICT'
  | 'BOM_IDEMPOTENCY_CONFLICT'
  | 'PRODUCTION_ORDER_INVALID'
  | 'PRODUCTION_ORDER_NOT_FOUND'
  | 'PRODUCTION_BOM_MISSING'
  | 'PRODUCTION_ORDER_STATE'
  | 'PRODUCTION_IDEMPOTENCY_CONFLICT';

const ERRORS: Record<InventoryProductionErrorCode, { status: number; message: string }> = {
  BOM_INVALID: {
    status: 422,
    message: 'Ficha técnica fora do formato. Informe o produto, a data de início (hoje ou depois) e de 1 a 100 componentes (produto e quantidade maior que zero, até 4 casas), sem repetir componente.',
  },
  BOM_SELF_REFERENCE: { status: 422, message: 'O componente não pode ser o próprio produto da ficha técnica. Tire esse componente e tente de novo.' },
  BOM_CYCLE: {
    status: 422,
    message: 'A ficha técnica formaria um ciclo: um componente usa (direto ou por outra ficha) o próprio produto. Revise os componentes.',
  },
  BOM_NOT_FOUND: { status: 404, message: 'Ficha técnica não encontrada nesta empresa. Confira a lista de fichas técnicas do estoque.' },
  BOM_VERSION_CONFLICT: {
    status: 409,
    message: 'Já existe versão da ficha técnica que começa depois desta data. Escolha uma data de início igual ou posterior à da última versão.',
  },
  BOM_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).' },
  PRODUCTION_ORDER_INVALID: {
    status: 422,
    message: 'Ordem de produção fora do formato. Informe o produto, o depósito, a quantidade em milésimos maior que zero e, se o produto controla lote, o lote do acabado.',
  },
  PRODUCTION_ORDER_NOT_FOUND: { status: 404, message: 'Ordem de produção não encontrada nesta empresa. Confira a lista de produções do estoque.' },
  PRODUCTION_BOM_MISSING: {
    status: 409,
    message: 'O produto não tem ficha técnica vigente hoje. Cadastre a ficha técnica (componentes e quantidades) antes de produzir.',
  },
  PRODUCTION_ORDER_STATE: {
    status: 409,
    message: 'A ordem de produção não está no estado certo para isto (rascunho para concluir ou cancelar; concluída para estornar). Atualize a tela.',
  },
  PRODUCTION_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).' },
};

export class InventoryProductionError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: InventoryProductionErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'InventoryProductionError';
    this.statusCode = ERRORS[code].status;
  }
}

export const INVENTORY_PRODUCTION_ERROR_CODES = Object.keys(ERRORS) as InventoryProductionErrorCode[];

export function inventoryProductionErrorStatus(code: InventoryProductionErrorCode): number {
  return ERRORS[code].status;
}

/** Quem age (a rota monta da sessão). */
export type ProductionActorContext = InventoryActorContext;
export type ProductionScope = InventoryScope;
