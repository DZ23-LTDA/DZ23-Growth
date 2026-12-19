/**
 * F5-C5: erros da devolução de compra — `{ code, message }` estáveis, mensagem em português com a próxima ação. O
 * `errorHandler` usa `statusCode`, `code`, `message` e `details`. Falta de estoque (mercadoria que já saiu) é do razão:
 * 409 INVENTORY_INSUFFICIENT_STOCK com o disponível.
 */
export type PurchaseReturnErrorCode =
  | 'PURCHASE_RETURN_NOT_FOUND'
  | 'PURCHASE_RETURN_RECEIPT_NOT_FOUND'
  | 'PURCHASE_RETURN_INVALID'
  | 'PURCHASE_RETURN_LINE_INVALID'
  | 'PURCHASE_RETURN_EXCEEDS_RECEIVED'
  | 'PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED'
  | 'PURCHASE_RETURN_PREVIEW_STALE'
  | 'PURCHASE_RETURN_IDEMPOTENCY_CONFLICT'
  | 'PURCHASE_RETURN_CONCURRENT_UPDATE'
  | 'PURCHASE_RETURN_CREDIT_CATEGORY_MISSING';

export const PURCHASE_RETURN_ERRORS: Readonly<Record<PurchaseReturnErrorCode, { status: number; message: string }>> = {
  PURCHASE_RETURN_NOT_FOUND: { status: 404, message: 'Devolução de compra não encontrada nesta empresa. Atualize a lista e tente de novo.' },
  PURCHASE_RETURN_RECEIPT_NOT_FOUND: { status: 404, message: 'Recebimento não encontrado nesta empresa. Atualize a lista de recebimentos e escolha de novo.' },
  PURCHASE_RETURN_INVALID: {
    status: 422,
    message: 'Devolução inválida: informe de 1 a 500 linhas do recebimento, cada uma uma vez, com quantidade em milésimos maior que zero, e a chave e a prévia certas.',
  },
  PURCHASE_RETURN_LINE_INVALID: {
    status: 422,
    message: 'Uma das linhas não é deste recebimento (ou ainda não entrou no estoque). Escolha as linhas do recebimento que você está devolvendo.',
  },
  PURCHASE_RETURN_EXCEEDS_RECEIVED: {
    status: 422,
    message: 'A quantidade devolvida passa do que entrou pela linha do recebimento (somando as devoluções anteriores). Reduza a quantidade.',
  },
  PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED: {
    status: 409,
    message: 'Só se devolve mercadoria de um recebimento confirmado. Recebimento em rascunho ou em conferência se corrige nos itens; cancelado não tem o que devolver.',
  },
  PURCHASE_RETURN_PREVIEW_STALE: {
    status: 409,
    message: 'O recebimento ou as devoluções dele mudaram depois da prévia que você viu. Abra a prévia de novo, confira e confirme.',
  },
  PURCHASE_RETURN_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Você já usou esta chave de envio com conteúdo diferente. Gere uma chave nova e envie de novo.',
  },
  PURCHASE_RETURN_CONCURRENT_UPDATE: {
    status: 409,
    message: 'O estoque ou a conta do recebimento mudaram ao mesmo tempo por outra operação. Atualize a tela, abra a prévia de novo e confirme.',
  },
  PURCHASE_RETURN_CREDIT_CATEGORY_MISSING: {
    status: 409,
    message: 'A empresa não tem categoria de receita ativa para lançar o crédito do fornecedor. Cadastre ou reative "Outras receitas" no financeiro e confirme de novo; nada foi gravado.',
  },
};

export class PurchaseReturnError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: PurchaseReturnErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? PURCHASE_RETURN_ERRORS[code].message);
    this.name = 'PurchaseReturnError';
    this.statusCode = PURCHASE_RETURN_ERRORS[code].status;
  }
}

export const PURCHASE_RETURN_ERROR_CODES = Object.keys(PURCHASE_RETURN_ERRORS) as PurchaseReturnErrorCode[];
