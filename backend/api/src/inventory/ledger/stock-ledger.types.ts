/**
 * F5-B2 (ADR-0007 §2.1, §2.5, §2.7–§2.11; contrato `inventory-ledger:v1`): tipos do razão de estoque.
 *
 * O razão é a tabela `public.inventory_stock_movements` ampliada pela F5-B1. Um único serviço grava movimento e os três
 * saldos (empresa `inventory_item_stock`, unidade `inventory_stock_balances`, depósito × lote
 * `inventory_location_balances`) pela porta `StockLedgerPort.post`. Quantidade em milésimos inteiros (`*QtyMilli`,
 * `quantity.ts`), dinheiro em centavos inteiros (`*Cents`); toda conta de custo é de `inventory-math.ts`.
 *
 * Mapa coluna × pedido (a tradução fica só no repositório): `reverses_movement_id` ↔ `reversesMovementId` (estorno
 * TOTAL, uma vez só); `returned_movement_id` ↔ `returnsMovementId` (devolução PARCIAL, repetível).
 */
import type { StockPosition } from '../../../../shared/src/inventory-math.js';
import type { InventoryScope } from '../locations/location.types.js';

export type { InventoryScope } from '../locations/location.types.js';
export type { StockPosition } from '../../../../shared/src/inventory-math.js';

/** Os 17 tipos (= CHECK da F5-B1). */
export const STOCK_MOVEMENT_KINDS = [
  'purchase_receipt', 'purchase_return', 'sale_output', 'sale_reversal', 'pos_sale', 'pos_reversal', 'transfer_out', 'transfer_in',
  'count_adjustment', 'production_consume', 'production_output', 'service_order_consume', 'service_order_reversal', 'entry', 'output',
  'adjustment', 'opening_balance',
] as const;
export type StockMovementKind = (typeof STOCK_MOVEMENT_KINDS)[number];

/** Entram (+) com valor informado (compra, abertura, entrada manual) ou somado (produção). */
export const INBOUND_KINDS: ReadonlySet<StockMovementKind> = new Set(['purchase_receipt', 'production_output', 'opening_balance', 'entry']);
/** Saem (−) pelo custo médio. */
export const AVERAGE_OUTFLOW_KINDS: ReadonlySet<StockMovementKind> = new Set([
  'sale_output', 'pos_sale', 'service_order_consume', 'production_consume', 'transfer_out', 'output',
]);
/** Voltam (+) pelo valor de uma saída: tipo de volta → tipo da saída original. */
export const RETURN_OF: Readonly<Partial<Record<StockMovementKind, StockMovementKind>>> = {
  sale_reversal: 'sale_output',
  pos_reversal: 'pos_sale',
  service_order_reversal: 'service_order_consume',
};
/** Os dois sentidos (falta sai pelo médio; sobra entra pelo médio). */
export const TWO_WAY_KINDS: ReadonlySet<StockMovementKind> = new Set(['adjustment', 'count_adjustment']);
/** Saídas para venda/OS/produção/transferência: lote vencido não sai por FEFO (e não sai nem informado em venda/OS). */
export const SALE_LIKE_KINDS: ReadonlySet<StockMovementKind> = new Set(['sale_output', 'pos_sale', 'service_order_consume', 'production_consume', 'transfer_out']);
/** Lote vencido informado é recusado nestes tipos (ADR-0007 §2.8: venda e OS). */
export const EXPIRED_REFUSED_KINDS: ReadonlySet<StockMovementKind> = new Set(['sale_output', 'pos_sale', 'service_order_consume']);
/** Só estes tipos aceitam `valueCents` (no `production_output` é o CUSTO ADICIONAL). */
export const VALUE_ALLOWED_KINDS: ReadonlySet<StockMovementKind> = new Set(['purchase_receipt', 'opening_balance', 'entry', 'production_output']);
/** Estorno manual (`adjustment` com `reversesMovementId`) só destes tipos (ADR-0007 §2.5 (4)). */
export const MANUALLY_REVERSIBLE_KINDS: ReadonlySet<StockMovementKind> = new Set(['entry', 'output', 'adjustment']);
/**
 * F5-B6 (R-F5-17; ADR-0007 §2.5 (5): produção se estorna pelo DOCUMENTO de origem): o estorno da ordem de produção concluída é
 * `adjustment` com `reversesMovementId` de cada `production_consume`/`production_output` dela, e só com a MESMA origem (tipo e
 * id) da original. A rota genérica `POST /api/inventory/v2/movements/:id/reverse` (B2) continua recusando (ela confere a própria
 * lista).
 */
export const DOCUMENT_REVERSIBLE_KINDS: ReadonlySet<StockMovementKind> = new Set(['production_consume', 'production_output']);

export interface NewLotInput {
  code: string;
  /** AAAA-MM-DD. */
  expiresOn?: string;
  manufacturedOn?: string;
  supplierPartyId?: string;
}

export interface ConsumeReservationInput {
  kind: 'venda' | 'ordem_servico' | 'manual';
  id: string;
  lineId: string;
}

export interface StockMovementOrigin {
  kind: string;
  id: string;
  lineId?: string;
}

export interface StockMovementRequest {
  kind: StockMovementKind;
  productId: string;
  locationId: string;
  /** Saída sem lote de produto com lote → FEFO dentro do `post`. */
  lotId: string | null;
  /** Entrada com lote novo: criado/obtido em T2 (`lot-upsert.ts`); exclusivo com `lotId`. */
  newLot?: NewLotInput;
  /** > 0; o sentido vem do tipo (e de `direction` nos ajustes). */
  qtyMilli: number;
  /**
   * Só entradas com custo informado (compra, abertura, entrada manual) e, no `production_output`, o CUSTO ADICIONAL (≥ 0).
   * Proibido em saída, estorno, devolução, ajuste e `transfer_in` (o razão calcula / copia do par).
   */
  valueCents?: number;
  /**
   * F5-B2 (acréscimo à interface do plano): sentido do `adjustment`/`count_adjustment` sem `reversesMovementId`
   * (`out` = falta, sai pelo custo médio; `in` = sobra, entra pelo custo médio). Nos outros tipos o sentido vem do tipo e
   * este campo, se vier, precisa bater.
   */
  direction?: 'in' | 'out';
  /** Estorno TOTAL: valor exato da original menos o já devolvido (ADR-0007 §2.5 (1)). */
  reversesMovementId?: string;
  /** Devolução PARCIAL (venda, PDV, OS) ou devolução de compra (entrada original); nunca junto com `reversesMovementId`. */
  returnsMovementId?: string;
  /** Reserva do próprio dono: travada em T2, baixada em T5, antes da saída. */
  consumeReservation?: ConsumeReservationInput;
  /** `transfer_out`/`transfer_in` pareados pelo mesmo `origin.lineId`. */
  origin: StockMovementOrigin;
  /** Única por empresa no caminho novo; FEFO repartido → `<effectKey>#1…#k`. Sem `#`. */
  effectKey: string;
  /** Texto de exibição (fora do fingerprint). */
  reason: string;
  /**
   * Compatibilidade com o PDV antigo (coluna `sale_id`, FK para `pos_sales`): só em `pos_sale`/`pos_reversal`. Fora do
   * fingerprint (a venda já está na origem).
   */
  posSaleId?: string;
}

export interface PostedMovement {
  id: string;
  kind: StockMovementKind;
  productId: string;
  locationId: string;
  lotId: string | null;
  /** Sempre > 0 (o sinal vem do tipo). */
  qtyMilli: number;
  /** Valor do movimento, sempre ≥ 0 (o sinal gravado vem do sentido). */
  valueCents: number;
  /**
   * `purchase_return`: desejado − efetivo (ADR-0007 §2.5 (3)); também no estorno de `entry` (`adjustment` com
   * `reversesMovementId`, §2.5 (4), para a trilha). 0 nos demais. Não entra no razão. Na repetição (`replayed`) volta 0:
   * quem grava a diferença guarda a sua na primeira vez (C5 em `purchase_return_lines`).
   */
  costDifferenceCents: number;
  /**
   * Empresa depois DESTE movimento (gravado no razão). `locationOnHandMilli`: em mãos do depósito × lote depois deste
   * movimento; na repetição, o em mãos atual.
   */
  resulting: { companyQtyMilli: number; companyValueCents: number; locationOnHandMilli: number };
  replayed: boolean;
  /** Saída que cruzou o mínimo da empresa (primeira passagem). */
  lowStock: boolean;
  /** Índice do pedido (na ordem em que o chamador mandou) que gerou o movimento. */
  requestIndex: number;
  effectKey: string;
}

/** Componente de kit/ficha que arredondou para 0,000 (ADR-0007 §2.2): sem movimento, com trilha. */
export interface RoundedToZeroComponent {
  kitProductId: string;
  componentProductId: string;
  /** Quantidade vendida/produzida do kit em milésimos. */
  qtyMilli: number;
  /** Fator de 4 casas do componente (0,0004 = 4). */
  factor4: number;
  /** Quantidade exata em texto com 7 casas (milésimos × fator ÷ 10⁴), só para a trilha. */
  exactQuantity: string;
  origin: StockMovementOrigin;
}

export interface LedgerAuditEvent {
  action: string;
  resource: string;
  recordId: string;
  summary: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** Grava a trilha na MESMA transação (T7). */
export type LedgerAuditWriter<Tx> = (event: LedgerAuditEvent, tx: Tx) => Promise<void>;

export interface PostOptions<Tx> {
  /** Trilha (componente que arredondou para zero). Sem ela, a trilha não é gravada (caminho antigo do PDV, sem sessão). */
  audit?: LedgerAuditWriter<Tx>;
  roundedToZero?: readonly RoundedToZeroComponent[];
}

export interface StockLedgerPort<Tx> {
  /** Dentro da transação do chamador (venda, recebimento, OS), que já travou o documento (T1). Trava na ordem fixa; nunca abre conexão. */
  post(tx: Tx, scope: InventoryScope, actorId: string, requests: StockMovementRequest[], options?: PostOptions<Tx>): Promise<PostedMovement[]>;
  /** Disponível = em mãos − reservado − bloqueado. Chave `availabilityKey(productId, locationId, lotId)`; lote nulo = todos os lotes não vencidos. */
  available(tx: Tx, scope: InventoryScope, items: Array<{ productId: string; locationId: string; lotId: string | null }>): Promise<Map<string, number>>;
  /** Posição da empresa (quantidade e valor) sem trava. */
  position(tx: Tx, scope: InventoryScope, productId: string): Promise<StockPosition & { costUnknown: boolean }>;
}

export function availabilityKey(productId: string, locationId: string, lotId: string | null): string {
  return `${productId}|${locationId}|${lotId ?? ''}`;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type InventoryLedgerErrorCode =
  | 'INVENTORY_INSUFFICIENT_STOCK'
  | 'INVENTORY_IDEMPOTENCY_CONFLICT'
  | 'INVENTORY_CONCURRENT_UPDATE'
  | 'INVENTORY_LOT_EXPIRED'
  | 'INVENTORY_LOT_CONFLICT'
  | 'INVENTORY_LOT_REQUIRED'
  | 'INVENTORY_LOT_NOT_TRACKED'
  | 'INVENTORY_LOT_NOT_FOUND'
  | 'INVENTORY_LOT_EXPIRY_REQUIRED'
  | 'INVENTORY_MOVEMENT_NOT_FOUND'
  | 'INVENTORY_MOVEMENT_NOT_REVERSIBLE'
  | 'INVENTORY_MOVEMENT_ALREADY_REVERSED'
  | 'INVENTORY_MOVEMENT_FULLY_RETURNED'
  | 'INVENTORY_RETURN_EXCEEDS_ORIGINAL'
  | 'INVENTORY_TRANSFER_UNPAIRED'
  | 'INVENTORY_VALUE_NOT_ALLOWED'
  | 'INVENTORY_REQUEST_INVALID'
  | 'INVENTORY_QUANTITY_INVALID'
  | 'INVENTORY_QUANTITY_PRECISION'
  | 'INVENTORY_VALUE_INVALID'
  | 'INVENTORY_PRODUCT_NOT_FOUND'
  | 'INVENTORY_PRODUCT_NOT_STOCKABLE'
  | 'INVENTORY_LOCATION_NOT_FOUND'
  | 'INVENTORY_LOCATION_INACTIVE'
  | 'INVENTORY_DEFAULT_LOCATION_MISSING'
  | 'INVENTORY_RESERVATION_NOT_FOUND'
  | 'INVENTORY_RESERVATION_MISMATCH'
  | 'INVENTORY_LEDGER_INCONSISTENT'
  | 'INVENTORY_PREVIEW_STALE';

const ERRORS: Record<InventoryLedgerErrorCode, { status: number; message: string }> = {
  INVENTORY_INSUFFICIENT_STOCK: { status: 409, message: 'Estoque insuficiente para esta saída. Lance uma entrada, transfira de outro depósito ou reduza a quantidade.' },
  INVENTORY_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de efeito já foi usada com outros dados. Confira o pedido: para outra operação, use outra chave; para repetir, envie exatamente os mesmos dados.',
  },
  INVENTORY_CONCURRENT_UPDATE: { status: 409, message: 'O estoque mudou ao mesmo tempo por outra operação. Atualize a tela e tente de novo.' },
  INVENTORY_LOT_EXPIRED: { status: 409, message: 'O lote está vencido e não sai por venda, ordem de serviço ou produção. Escolha outro lote ou descarte o vencido por ajuste.' },
  INVENTORY_LOT_CONFLICT: { status: 409, message: 'Já existe um lote com este código e outra validade. Confira o código e a validade do lote.' },
  INVENTORY_LOT_REQUIRED: { status: 422, message: 'Este produto controla lote: informe o lote (existente ou novo) da entrada.' },
  INVENTORY_LOT_NOT_TRACKED: { status: 422, message: 'Este produto não controla lote: envie a entrada sem lote ou ative o controle de lote no cadastro do produto.' },
  INVENTORY_LOT_NOT_FOUND: { status: 422, message: 'Lote não encontrado para este produto nesta empresa. Confira o lote escolhido.' },
  INVENTORY_LOT_EXPIRY_REQUIRED: { status: 422, message: 'Este produto controla validade: informe a validade do lote novo.' },
  INVENTORY_MOVEMENT_NOT_FOUND: { status: 404, message: 'Movimento de estoque não encontrado nesta empresa. Confira o movimento no extrato do produto.' },
  INVENTORY_MOVEMENT_NOT_REVERSIBLE: {
    status: 409,
    message: 'Este movimento não se estorna por aqui. Abertura, transferência, contagem, produção e recebimento se corrigem pelo documento (transferência inversa, nova contagem, devolução de compra); estorno ou devolução não se estornam.',
  },
  INVENTORY_MOVEMENT_ALREADY_REVERSED: { status: 409, message: 'Este movimento já foi estornado. Confira o extrato do produto.' },
  INVENTORY_MOVEMENT_FULLY_RETURNED: { status: 409, message: 'Esta saída já voltou por inteiro pelas devoluções; não há o que estornar.' },
  INVENTORY_RETURN_EXCEEDS_ORIGINAL: { status: 409, message: 'A devolução passa da quantidade da operação original. Reduza a quantidade devolvida.' },
  INVENTORY_TRANSFER_UNPAIRED: { status: 422, message: 'A entrada da transferência precisa vir junto com a saída pareada (mesma origem e mesma linha), antes dela na lista.' },
  INVENTORY_VALUE_NOT_ALLOWED: {
    status: 422,
    message: 'Valor não se informa neste movimento: o razão calcula o valor de saída, estorno, devolução, ajuste e transferência. Envie o pedido sem valor.',
  },
  INVENTORY_REQUEST_INVALID: { status: 422, message: 'Pedido de movimento fora do formato. Confira tipo, produto, depósito, quantidade, origem e chave de efeito.' },
  INVENTORY_QUANTITY_INVALID: { status: 422, message: 'Quantidade fora do formato: use um número inteiro de milésimos maior que zero.' },
  INVENTORY_QUANTITY_PRECISION: { status: 422, message: 'Quantidade com mais de 3 casas decimais. Arredonde a quantidade na origem e tente de novo.' },
  INVENTORY_VALUE_INVALID: { status: 422, message: 'Valor fora do formato: use centavos inteiros maiores ou iguais a zero.' },
  INVENTORY_PRODUCT_NOT_FOUND: { status: 404, message: 'Produto não encontrado no catálogo desta empresa. Confira o produto escolhido.' },
  INVENTORY_PRODUCT_NOT_STOCKABLE: { status: 409, message: 'Serviço e kit não têm estoque próprio. O kit baixa os componentes; o serviço não movimenta estoque.' },
  INVENTORY_LOCATION_NOT_FOUND: { status: 404, message: 'Depósito não encontrado nesta empresa. Confira a lista em Estoque → Depósitos.' },
  INVENTORY_LOCATION_INACTIVE: { status: 409, message: 'O depósito está desativado e não recebe mercadoria. Ative o depósito ou escolha outro.' },
  INVENTORY_DEFAULT_LOCATION_MISSING: {
    status: 409,
    message: 'Esta unidade ainda não tem depósito padrão de venda. Marque um depósito da unidade como padrão de venda em Estoque → Depósitos.',
  },
  INVENTORY_RESERVATION_NOT_FOUND: { status: 404, message: 'Reserva ativa não encontrada para este documento. Atualize a tela: a reserva pode ter sido liberada ou expirado.' },
  INVENTORY_RESERVATION_MISMATCH: { status: 409, message: 'A reserva é de outro produto, depósito ou lote. Confira a reserva do documento.' },
  INVENTORY_LEDGER_INCONSISTENT: {
    status: 409,
    message: 'Os saldos de estoque deste produto não batem entre si. Nada foi gravado; rode a conferência do estoque e acione o suporte.',
  },
  INVENTORY_PREVIEW_STALE: { status: 409, message: 'O movimento mudou depois da prévia. Abra a prévia de novo e confirme com os dados atuais.' },
};

export class InventoryLedgerError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: InventoryLedgerErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'InventoryLedgerError';
    this.statusCode = ERRORS[code].status;
  }
}

export const INVENTORY_LEDGER_ERROR_CODES = Object.keys(ERRORS) as InventoryLedgerErrorCode[];

export function inventoryLedgerErrorStatus(code: InventoryLedgerErrorCode): number {
  return ERRORS[code].status;
}

export function isInventoryLedgerError(error: unknown): error is InventoryLedgerError {
  return error instanceof InventoryLedgerError;
}

/** Dono do escopo usado nas assinaturas: reexportado para quem só importa os tipos do razão. */
export type LedgerScope = InventoryScope;
