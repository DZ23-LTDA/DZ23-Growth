/**
 * F5-C4: erros da conta a pagar do recebimento e do vínculo nota × recebimento — `{ code, message }` estáveis, mensagem em
 * português com a próxima ação. O `errorHandler` usa `statusCode`, `code`, `message` e `details`.
 */
export type PurchasePayableErrorCode =
  | 'PURCHASE_PAYABLE_INVALID'
  | 'PURCHASE_PAYABLE_NOTE_NOT_FOUND'
  | 'PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED'
  | 'PURCHASE_PAYABLE_RECEIPT_ALREADY_LINKED'
  | 'PURCHASE_PAYABLE_DUPLICATE'
  | 'PURCHASE_PAYABLE_CATEGORY_MISSING'
  | 'PURCHASE_PAYABLE_NOTE_TOTAL_UNAVAILABLE'
  | 'PURCHASE_PAYABLE_IDEMPOTENCY_CONFLICT'
  | 'PURCHASE_PAYABLE_CONCURRENT_UPDATE';

export const PURCHASE_PAYABLE_ERRORS: Readonly<Record<PurchasePayableErrorCode, { status: number; message: string }>> = {
  PURCHASE_PAYABLE_INVALID: { status: 422, message: 'Pedido inválido: confira a nota recebida, a chave de envio e os produtos e tente de novo.' },
  PURCHASE_PAYABLE_NOTE_NOT_FOUND: { status: 404, message: 'Nota recebida não encontrada nesta empresa. Confira a lista de notas recebidas.' },
  PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED: {
    status: 409,
    message: 'Só um recebimento confirmado se liga à nota recebida. Confirme a entrada no estoque antes de ligar a nota.',
  },
  PURCHASE_PAYABLE_RECEIPT_ALREADY_LINKED: {
    status: 409,
    message: 'Este recebimento já tem uma nota recebida ligada (ou nasceu da entrada por XML). Uma nota por recebimento: abra o recebimento para ver a nota.',
  },
  PURCHASE_PAYABLE_DUPLICATE: {
    status: 409,
    message: 'A nota já virou conta a pagar e o recebimento tem OUTRA conta. Uma conta por compra: cancele uma das duas contas no Financeiro e ligue de novo.',
  },
  PURCHASE_PAYABLE_CATEGORY_MISSING: {
    status: 409,
    message: 'Não há categoria de despesa ativa para a conta a pagar da compra. Reative "Fornecedores e insumos" (ou outra categoria do grupo Custos) em Financeiro → Categorias e confirme de novo.',
  },
  // FIX-CUSTO-2027: nota de 2027 em diante sem o valor devido lido do XML — o valor da lista não tem CBS nem IBS e a conta ficaria menor.
  PURCHASE_PAYABLE_NOTE_TOTAL_UNAVAILABLE: {
    status: 409,
    message: 'Esta nota já cobra CBS e IBS por fora, e o valor com eles ainda não foi lido do XML. Sem ele a conta a pagar ficaria menor que a cobrança. Baixe o XML completo em Notas fiscais › Recebidas e tente de novo.',
  },
  PURCHASE_PAYABLE_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Você já usou esta chave de envio com conteúdo diferente. Gere uma chave nova e envie de novo.',
  },
  PURCHASE_PAYABLE_CONCURRENT_UPDATE: {
    status: 409,
    message: 'A nota ou o recebimento mudou enquanto você confirmava (outra conta foi ligada ao mesmo tempo). Atualize a tela, confira e tente de novo.',
  },
};

export class PurchasePayableError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: PurchasePayableErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? PURCHASE_PAYABLE_ERRORS[code].message);
    this.name = 'PurchasePayableError';
    this.statusCode = PURCHASE_PAYABLE_ERRORS[code].status;
  }
}

export const PURCHASE_PAYABLE_ERROR_CODES = Object.keys(PURCHASE_PAYABLE_ERRORS) as PurchasePayableErrorCode[];
