/**
 * F5-C2: erros do recebimento de compra — `{ code, message }` estáveis, mensagem em português com a próxima ação. O
 * `errorHandler` usa `statusCode`, `code`, `message` e `details`.
 */
export type PurchaseReceiptErrorCode =
  | 'PURCHASE_RECEIPT_NOT_FOUND'
  | 'PURCHASE_RECEIPT_INVALID'
  | 'PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT'
  | 'PURCHASE_RECEIPT_CONCURRENT_UPDATE'
  | 'PURCHASE_RECEIPT_STATUS_INVALID'
  | 'PURCHASE_RECEIPT_PREVIEW_STALE'
  | 'PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE'
  | 'PURCHASE_RECEIPT_ORDER_CHANGED'
  | 'PURCHASE_RECEIPT_SUPPLIER_MISMATCH'
  | 'PURCHASE_RECEIPT_SUPPLIER_INVALID'
  | 'PURCHASE_RECEIPT_LOCATION_INVALID'
  | 'PURCHASE_RECEIPT_PRODUCT_INVALID'
  | 'PURCHASE_RECEIPT_LINE_INVALID'
  | 'PURCHASE_RECEIPT_LOT_REQUIRED'
  | 'PURCHASE_RECEIPT_LOT_EXPIRY_REQUIRED'
  | 'PURCHASE_RECEIPT_LOT_NOT_TRACKED'
  | 'PURCHASE_RECEIPT_COST_INVALID'
  | 'PURCHASE_RECEIPT_EMPTY'
  | 'PURCHASE_DIVERGENCE_NOT_ACCEPTED'
  | 'PURCHASE_RECEIPT_DIVERGENCE_INVALID'
  | 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE'
  | 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED';

export const PURCHASE_RECEIPT_ERRORS: Readonly<Record<PurchaseReceiptErrorCode, { status: number; message: string }>> = {
  PURCHASE_RECEIPT_NOT_FOUND: { status: 404, message: 'Recebimento não encontrado nesta empresa. Atualize a lista e tente de novo.' },
  PURCHASE_RECEIPT_INVALID: { status: 422, message: 'Recebimento inválido: confira os itens, as quantidades e os valores e tente de novo.' },
  PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Você já usou esta chave de envio com conteúdo diferente. Gere uma chave nova e envie de novo.',
  },
  PURCHASE_RECEIPT_CONCURRENT_UPDATE: {
    status: 409,
    message: 'Outra pessoa alterou este recebimento enquanto você conferia. Atualize a tela, confira as mudanças e salve de novo.',
  },
  PURCHASE_RECEIPT_STATUS_INVALID: {
    status: 409,
    message: 'O recebimento não está na situação certa para esta ação. Recebimento confirmado não muda: para corrigir, faça a devolução de compra.',
  },
  PURCHASE_RECEIPT_PREVIEW_STALE: {
    status: 409,
    message: 'O recebimento mudou depois da prévia que você viu. Abra a prévia de novo, confira e confirme.',
  },
  PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE: {
    status: 409,
    message: 'O pedido de compra não está aprovado nem parcialmente recebido (pode estar em rascunho, recebido ou cancelado). Confira a situação do pedido.',
  },
  PURCHASE_RECEIPT_ORDER_CHANGED: {
    status: 409,
    message: 'O pedido recebeu outra entrada depois da sua conferência e este recebimento passaria do que foi pedido. Salve os itens de novo para refazer a conferência e confirme.',
  },
  PURCHASE_RECEIPT_SUPPLIER_MISMATCH: {
    status: 422,
    message: 'O fornecedor do recebimento é diferente do fornecedor do pedido. Escolha o fornecedor do pedido.',
  },
  PURCHASE_RECEIPT_SUPPLIER_INVALID: {
    status: 422,
    message: 'O fornecedor precisa ser uma pessoa ativa desta empresa com o papel de fornecedor. Marque o papel no cadastro ou escolha outro.',
  },
  PURCHASE_RECEIPT_LOCATION_INVALID: {
    status: 422,
    message: 'O depósito não existe nesta empresa, está desativado ou é de outra unidade. Escolha um depósito ativo que você alcança.',
  },
  PURCHASE_RECEIPT_PRODUCT_INVALID: {
    status: 422,
    message: 'Um dos itens não é um produto ativo do catálogo desta empresa (serviço e kit não entram no estoque pela compra). Escolha outro item.',
  },
  PURCHASE_RECEIPT_LINE_INVALID: {
    status: 422,
    message: 'Um dos itens não confere com o pedido (linha de outro pedido, outro produto, outra unidade de compra ou outro fator de conversão). Use os dados da linha do pedido.',
  },
  PURCHASE_RECEIPT_LOT_REQUIRED: { status: 422, message: 'Este produto controla lote: informe o código do lote recebido.' },
  PURCHASE_RECEIPT_LOT_EXPIRY_REQUIRED: { status: 422, message: 'Este produto controla validade: informe a validade do lote recebido.' },
  PURCHASE_RECEIPT_LOT_NOT_TRACKED: {
    status: 422,
    message: 'Este produto não controla lote: tire o lote do item ou ative o controle de lote no cadastro do produto.',
  },
  PURCHASE_RECEIPT_COST_INVALID: {
    status: 422,
    message: 'O custo do recebimento não fecha: desconto maior que o valor dos itens ou despesa sem item que possa recebê-la. Confira descontos e despesas.',
  },
  PURCHASE_RECEIPT_EMPTY: { status: 409, message: 'O recebimento ainda não tem itens conferidos. Informe os itens recebidos e salve antes de confirmar.' },
  PURCHASE_DIVERGENCE_NOT_ACCEPTED: {
    status: 409,
    message: 'A conferência tem divergência sem aceite. Quem tem permissão de aprovar compras precisa aceitar cada divergência antes de confirmar a entrada.',
  },
  PURCHASE_RECEIPT_DIVERGENCE_INVALID: {
    status: 422,
    message: 'Aceite inválido: só se aceitam as divergências que pedem aceite, deste recebimento e da conferência atual. Abra a prévia de novo.',
  },
  // FIX-O11A (REQ-F5-011, caminho inverso): a nota deste fornecedor já virou conta a pagar pela tela da F4; confirmar criaria a segunda conta.
  PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE: {
    status: 409,
    message: 'Este fornecedor tem nota recebida que já virou conta a pagar (pela tela de notas recebidas) e ainda não tem recebimento ligado: confirmar este recebimento criaria uma segunda conta para a mesma compra. Ligue este recebimento à nota (a mercadoria entra no estoque e a conta é a da nota) ou, se for outra compra, peça a quem aprova compras para registrar isso.',
  },
  // FIX-O13A (R2-M-01): a nota deste fornecedor já entrou no estoque pela entrada por XML; confirmar daria entrada e conta em dobro.
  PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED: {
    status: 409,
    message: 'Este fornecedor tem nota recebida que já entrou no estoque pela entrada por XML (com a conta a pagar da nota): confirmar este recebimento daria entrada e conta em dobro para a mesma compra. Se a mercadoria é a da nota, cancele este recebimento; se for outra compra, peça a quem aprova compras para registrar isso e confirme de novo.',
  },
};

export class PurchaseReceiptError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: PurchaseReceiptErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? PURCHASE_RECEIPT_ERRORS[code].message);
    this.name = 'PurchaseReceiptError';
    this.statusCode = PURCHASE_RECEIPT_ERRORS[code].status;
  }
}

export const PURCHASE_RECEIPT_ERROR_CODES = Object.keys(PURCHASE_RECEIPT_ERRORS) as PurchaseReceiptErrorCode[];
