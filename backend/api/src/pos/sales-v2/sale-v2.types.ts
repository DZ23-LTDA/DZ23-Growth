import type { PartyReach } from '../../parties/party-reach.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PosPaymentMethod } from '../pos.types.js';

/**
 * F5-D3 (ADR-0008 §2.3, §2.6, §2.8, §5; plano da F5, tarefa D3): venda do PDV v2 — centavos inteiros, milésimos inteiros,
 * chave idempotente DERIVADA (`pos-v2:<deviceId>:<clientSaleId>`, igual online e offline) e impressão digital do conteúdo.
 */
export type SaleV2Scope = { tenantId: string; companyId: string; businessUnitIds?: string[] };

export const POS_PAYMENT_METHODS = ['dinheiro', 'pix', 'debito', 'credito', 'vale', 'voucher', 'fiado', 'crediario', 'link'] as const satisfies readonly PosPaymentMethod[];
export const CARD_METHODS: ReadonlySet<PosPaymentMethod> = new Set<PosPaymentMethod>(['debito', 'credito']);

export interface PosSaleV2ItemInput {
  productId: string;
  qtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
  lotId?: string | undefined;
}

export interface PosSaleV2PaymentInput {
  method: PosPaymentMethod;
  amountCents: number;
  installments?: number | undefined;
  tefTransactionId?: string | undefined;
}

export interface PosSaleV2Input {
  deviceId: string;
  clientSaleId: string;
  terminalId: string;
  shiftId: string;
  clientId?: string | undefined;
  vendor?: string | undefined;
  items: PosSaleV2ItemInput[];
  discountCents: number;
  payments: PosSaleV2PaymentInput[];
  changeCents: number;
  observations?: string | undefined;
  /** Envelope offline (D6): fora da impressão digital. */
  offline?: { soldAt: string } | undefined;
}

export interface PosSaleV2Line {
  productId: string;
  name: string;
  qtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
  /** Linha = divideRoundHalfEven(qtd × preço, 1000) − desconto da linha. */
  totalCents: number;
  lotId: string | null;
  priceDivergenceCents: number | null;
  stockPending: boolean;
}

export interface PosSaleV2Payment {
  method: PosPaymentMethod;
  amountCents: number;
  installments: number | null;
}

export type PosSaleV2Status = 'concluida' | 'cancelada';

export interface PosSaleV2 {
  id: string;
  terminalId: string | null;
  shiftId: string;
  businessUnitId: string | null;
  /** Dono da venda = quem abriu o turno (ADR-0008 H13). */
  ownerId: string | null;
  clientId: string | null;
  vendor: string | null;
  observations: string | null;
  items: PosSaleV2Line[];
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  changeCents: number;
  payments: PosSaleV2Payment[];
  status: PosSaleV2Status;
  createdAt: string;
  /** Dia da venda gravado no banco (AAAA-MM-DD, no fuso que a empresa tinha). */
  businessDate?: string;
  /** R-F6-57: a hora em que a venda sem internet foi feita (`createdAt` é a hora em que ela chegou); `null` = venda com internet. */
  soldOfflineAt?: string | null;
  createdBy: string | null;
  cancelReason: string | null;
  canceledAt: string | null;
  canceledBy: string | null;
  /** NFC-e (F4): a venda pode emitir pelo botão da F4 (a D3 não muda a F4). */
  fiscal: { canIssue: boolean; reason?: string };
}

export interface PosSaleV2Preview {
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  lines: Array<{ productId: string; totalCents: number; available: boolean }>;
}

export interface PosSaleV2CancelPreview {
  sale: PosSaleV2;
  /** Dinheiro que volta ao cliente (sai da gaveta do turno ATUAL do terminal). */
  refundCashCents: number;
  /** Cobranças no cartão que serão desfeitas na maquininha depois do cancelamento. */
  cardTransactionIds: string[];
  previewHash: string;
}

export type SaleV2AuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

/**
 * Quem age. `ownerOnly`: só vendas dos turnos que a pessoa abriu ("só os seus", conferido SOB a trava do turno / da venda).
 * `foreignShift`: API nova → 404 igual ao inexistente; rotas antigas → 403 ACCESS_OWN_ONLY (contrato publicado do FIX-F5-O0).
 */
export interface SaleV2ActorContext {
  scope: SaleV2Scope;
  actorId: string;
  ownerOnly: boolean;
  foreignShift: 'not_found' | 'forbidden';
  /** SEG-13: `sales.approve`: pode dar desconto acima do limite da empresa. Ausente → não pode. */
  canApproveDiscount?: boolean;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: chamada interna, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach;
  /** SEG-13: `sales.approve` da empresa inteira: decide a venda sem internet de outra pessoa. Ausente → não pode. */
  canApproveCompanySales?: boolean;
  /** SEG-13: dono da empresa: a venda sem internet do próprio turno não espera outra pessoa conferir. Ausente → não é. */
  isOwner?: boolean;
  /**
   * FIX-F5-O4 (B2): OBRIGATÓRIO. A trilha da venda na MESMA transação; `null` só quando quem chama grava a sua própria trilha
   * (a rota antiga do PDV: registro do caixa `pos-audit`). Ausente → a venda é recusada antes de gravar (falha fechada).
   */
  audit: SaleV2AuditWriter | null;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type SaleV2ErrorCode =
  | 'POS_SALE_INVALID'
  | 'POS_PAYMENTS_MISMATCH'
  | 'POS_CHANGE_INVALID'
  | 'POS_DISCOUNT_INVALID'
  | 'POS_DISCOUNT_APPROVAL_REQUIRED'
  | 'POS_TEF_TRANSACTION_REQUIRED'
  | 'POS_PUBLIC_BUYER'
  | 'POS_IDEMPOTENCY_CONFLICT'
  | 'POS_FINALIZE_IN_PROGRESS'
  | 'POS_PRODUCT_NOT_FOUND'
  | 'POS_PRODUCT_PRICE_MISMATCH'
  | 'POS_KIT_COMPONENTS_REQUIRED'
  | 'POS_TERMINAL_NOT_FOUND'
  | 'POS_TERMINAL_INACTIVE'
  | 'POS_SHIFT_NOT_FOUND'
  | 'POS_SHIFT_TERMINAL_MISMATCH'
  | 'POS_SHIFT_CLOSING'
  | 'POS_SHIFT_CLOSED'
  | 'POS_SALE_NOT_FOUND'
  | 'POS_SALE_PREVIEW_STALE'
  | 'POS_SALE_CANCEL_REASON_REQUIRED'
  | 'POS_SALE_CONCURRENT_UPDATE'
  | 'POS_SALE_WRITE_FAILED';

const ERRORS: Record<SaleV2ErrorCode, { status: number; message: string }> = {
  POS_SALE_INVALID: { status: 422, message: 'Dados da venda fora do formato. Confira os itens, os valores e tente de novo.' },
  POS_PAYMENTS_MISMATCH: { status: 422, message: 'A soma dos pagamentos menos o troco tem de ser igual ao total da venda. Confira os valores das formas de pagamento.' },
  POS_CHANGE_INVALID: { status: 422, message: 'O troco só sai do dinheiro e não pode passar do dinheiro entregue. Confira o troco e o valor em dinheiro.' },
  POS_DISCOUNT_APPROVAL_REQUIRED: { status: 403, message: 'O desconto passa do limite que você pode dar. Peça a quem aprova descontos ou reduza o desconto.' },
  POS_DISCOUNT_INVALID: { status: 422, message: 'O desconto é maior que o valor da venda (ou da linha). Reduza o desconto e tente de novo.' },
  POS_TEF_TRANSACTION_REQUIRED: {
    status: 422,
    message: 'O pagamento em cartão precisa de uma cobrança aprovada na maquininha, deste turno, com a mesma forma, parcelas e valor. Cobre na maquininha e tente de novo.',
  },
  POS_PUBLIC_BUYER: { status: 422, message: 'Com a cobrança de CBS e IBS, o DZ23 ainda não vende para órgão público. Confira o tipo de comprador no cadastro do cliente.' },
  POS_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Esta venda já foi enviada com outro conteúdo. Confira a venda gravada; para uma venda nova, comece outro carrinho.' },
  POS_FINALIZE_IN_PROGRESS: { status: 409, message: 'Esta venda já está sendo gravada. Aguarde alguns segundos e confira a lista de vendas.' },
  POS_PRODUCT_NOT_FOUND: { status: 422, message: 'Produto não encontrado no catálogo ou inativo. Atualize a lista de produtos do caixa e tente de novo.' },
  POS_PRODUCT_PRICE_MISMATCH: { status: 409, message: 'O preço de um produto mudou no catálogo. Atualize o carrinho e confira o valor.' },
  POS_KIT_COMPONENTS_REQUIRED: { status: 409, message: 'Um kit da venda está sem componentes. Cadastre os componentes do kit no catálogo antes de vender.' },
  POS_TERMINAL_NOT_FOUND: { status: 404, message: 'Terminal de caixa não encontrado nesta empresa. Confira a lista em Caixa → Terminais.' },
  POS_TERMINAL_INACTIVE: { status: 409, message: 'Este terminal está desativado. Escolha outro caixa ou peça a um gerente para reativá-lo.' },
  POS_SHIFT_NOT_FOUND: { status: 404, message: 'Turno de caixa não encontrado nesta empresa. Confira o caixa escolhido e atualize a tela.' },
  POS_SHIFT_TERMINAL_MISMATCH: { status: 409, message: 'O turno informado é de outro terminal. Atualize a tela do caixa e tente de novo.' },
  POS_SHIFT_CLOSING: { status: 409, message: 'O caixa está em fechamento. Cancele o fechamento para vender.' },
  POS_SHIFT_CLOSED: { status: 409, message: 'O turno já foi fechado. Abra um turno para vender.' },
  POS_SALE_NOT_FOUND: { status: 404, message: 'Venda do caixa não encontrada nesta empresa. Atualize a lista de vendas.' },
  POS_SALE_PREVIEW_STALE: { status: 409, message: 'A venda mudou depois da prévia do cancelamento. Abra a prévia de novo e confirme.' },
  POS_SALE_CANCEL_REASON_REQUIRED: { status: 422, message: 'Informe o motivo do cancelamento, de 10 a 500 caracteres.' },
  POS_SALE_CONCURRENT_UPDATE: { status: 409, message: 'O caixa ou o estoque mudou ao mesmo tempo por outra operação. Atualize a tela e tente de novo.' },
  // FIX-F5-O4 (B2): a leitura de volta falha DENTRO da transação, que é desfeita — a venda NÃO foi gravada.
  POS_SALE_WRITE_FAILED: { status: 500, message: 'A venda NÃO foi gravada: não foi possível conferi-la depois de gravar e tudo foi desfeito. Tente de novo; se repetir, acione o suporte.' },
};

export class SaleV2Error extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: SaleV2ErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'SaleV2Error';
    this.statusCode = ERRORS[code].status;
  }
}

export const SALE_V2_ERROR_CODES = Object.keys(ERRORS) as SaleV2ErrorCode[];

export function saleV2ErrorStatus(code: SaleV2ErrorCode): number {
  return ERRORS[code].status;
}
