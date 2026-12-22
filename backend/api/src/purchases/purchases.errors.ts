/**
 * F5-C1: erros do domínio de compras — `{ code, message }` estáveis para a API, com mensagem em português e a próxima
 * ação. O `errorHandler` usa `statusCode`, `code`, `message` e `details`.
 */
export type PurchaseErrorCode =
  | 'PURCHASE_ORDER_NOT_FOUND'
  | 'PURCHASE_ORDER_INVALID'
  | 'PURCHASE_ORDER_PATCH_EMPTY'
  | 'PURCHASE_ORDER_IDEMPOTENCY_CONFLICT'
  | 'PURCHASE_ORDER_CONCURRENT_UPDATE'
  | 'PURCHASE_ORDER_NOT_EDITABLE'
  | 'PURCHASE_ORDER_STATUS_INVALID'
  | 'PURCHASE_ORDER_PARTIALLY_RECEIVED'
  | 'PURCHASE_ORDER_PREVIEW_STALE'
  | 'PURCHASE_SELF_APPROVAL_FORBIDDEN'
  | 'PURCHASE_SUPPLIER_INVALID'
  | 'PURCHASE_PRODUCT_INVALID'
  | 'PURCHASE_LOCATION_INVALID'
  | 'PURCHASE_TERMS_INVALID'
  | 'PURCHASE_QUOTATION_NOT_FOUND'
  | 'PURCHASE_QUOTATION_INVALID'
  | 'PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT'
  | 'PURCHASE_QUOTATION_CLOSED'
  | 'PURCHASE_QUOTATION_SUPPLIER_NOT_INVITED'
  | 'PURCHASE_QUOTATION_CHOICE_INVALID'
  | 'PURCHASE_QUOTATION_ALREADY_CHOSEN'
  | 'PURCHASE_APPROVAL_RULE_INVALID'
  | 'PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE'
  | 'PURCHASE_CONCURRENT_UPDATE';

export const PURCHASE_ERRORS: Readonly<Record<PurchaseErrorCode, { status: number; message: string }>> = {
  PURCHASE_ORDER_NOT_FOUND: { status: 404, message: 'Pedido de compra não encontrado nesta empresa. Atualize a lista e tente de novo.' },
  PURCHASE_ORDER_INVALID: { status: 422, message: 'Pedido de compra inválido: confira itens, quantidades, preços e valores e tente de novo.' },
  PURCHASE_ORDER_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie ao menos um campo do pedido.' },
  PURCHASE_ORDER_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Você já usou esta chave de envio para outro pedido com conteúdo diferente. Gere uma chave nova e envie de novo.',
  },
  PURCHASE_ORDER_CONCURRENT_UPDATE: {
    status: 409,
    message: 'Outra pessoa alterou este pedido enquanto você editava. Atualize a tela, confira as mudanças e salve de novo.',
  },
  PURCHASE_ORDER_NOT_EDITABLE: { status: 409, message: 'Só o pedido em rascunho pode ser alterado. Se ele foi recusado, ele volta para rascunho.' },
  PURCHASE_ORDER_STATUS_INVALID: { status: 409, message: 'O pedido não está na situação certa para esta ação. Atualize a tela e confira a situação.' },
  PURCHASE_ORDER_PARTIALLY_RECEIVED: {
    status: 409,
    message: 'Este pedido já teve parte recebida e não pode ser cancelado. Para o que não vier, faça a devolução ou encerre pelo recebimento.',
  },
  PURCHASE_ORDER_PREVIEW_STALE: {
    status: 409,
    message: 'O pedido mudou depois da prévia que você viu. Abra a prévia de novo, confira e aprove.',
  },
  PURCHASE_SELF_APPROVAL_FORBIDDEN: {
    status: 403,
    message: 'Pela alçada da empresa, quem criou o pedido não pode aprovar este valor. Peça a aprovação a outra pessoa com permissão.',
  },
  PURCHASE_SUPPLIER_INVALID: {
    status: 422,
    message: 'O fornecedor precisa ser uma pessoa ativa desta empresa com o papel de fornecedor. Marque o papel no cadastro ou escolha outro.',
  },
  PURCHASE_PRODUCT_INVALID: {
    status: 422,
    message: 'Um dos itens não é um produto ativo do catálogo desta empresa (serviço e kit não entram no pedido de compra). Escolha outro item.',
  },
  PURCHASE_LOCATION_INVALID: {
    status: 422,
    message: 'O depósito não existe nesta empresa, está desativado ou é de outra unidade. Escolha um depósito ativo da unidade do pedido.',
  },
  PURCHASE_TERMS_INVALID: {
    status: 422,
    message: 'Condição de pagamento inválida: cada parcela tem dias de 0 a 3650 e a soma das fatias precisa dar 100% (1.000.000 ppm).',
  },
  PURCHASE_QUOTATION_NOT_FOUND: { status: 404, message: 'Cotação não encontrada nesta empresa. Atualize a lista e tente de novo.' },
  PURCHASE_QUOTATION_INVALID: { status: 422, message: 'Cotação inválida: confira os itens, os fornecedores e o prazo e tente de novo.' },
  PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Você já usou esta chave de envio com conteúdo diferente (outra cotação ou outra escolha). Gere uma chave nova e envie de novo.',
  },
  PURCHASE_QUOTATION_CLOSED: { status: 409, message: 'Esta cotação já foi concluída ou cancelada e não muda mais. Crie outra se precisar.' },
  PURCHASE_QUOTATION_SUPPLIER_NOT_INVITED: {
    status: 422,
    message: 'Este fornecedor não foi convidado para a cotação, ou a proposta tem item que não está nela. Confira o fornecedor e os itens.',
  },
  PURCHASE_QUOTATION_CHOICE_INVALID: {
    status: 422,
    message: 'Escolha inválida: cada item da cotação precisa de um fornecedor que tenha feito proposta para ele. Confira a escolha.',
  },
  PURCHASE_QUOTATION_ALREADY_CHOSEN: {
    status: 409,
    message: 'Esta cotação já foi concluída com outra escolha. Os pedidos gerados estão na lista de pedidos.',
  },
  PURCHASE_APPROVAL_RULE_INVALID: {
    status: 422,
    message: 'Alçada inválida: informe o valor mínimo em centavos (0 ou mais) e se quem aprova precisa ser outra pessoa.',
  },
  PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE: {
    status: 409,
    message: 'Outra pessoa alterou a alçada enquanto você editava. Atualize a tela, confira e salve de novo.',
  },
  PURCHASE_CONCURRENT_UPDATE: { status: 409, message: 'Outra operação mexeu nos mesmos dados ao mesmo tempo. Atualize a tela e tente de novo.' },
};

export class PurchaseError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: PurchaseErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? PURCHASE_ERRORS[code].message);
    this.name = 'PurchaseError';
    this.statusCode = PURCHASE_ERRORS[code].status;
  }
}

/** Código do Postgres de um erro do driver (direto ou em `cause`). */
export function databaseErrorCode(error: unknown): { code?: string; constraint?: string; message?: string } {
  if (!error || typeof error !== 'object') return {};
  const value = error as { code?: unknown; constraint?: unknown; message?: unknown; cause?: { code?: unknown; constraint?: unknown; message?: unknown } };
  const pick = (key: 'code' | 'constraint' | 'message'): string | undefined => {
    const own = value[key];
    if (typeof own === 'string') return own;
    const inner = value.cause?.[key];
    return typeof inner === 'string' ? inner : undefined;
  };
  const code = pick('code');
  const constraint = pick('constraint');
  const message = pick('message');
  return { ...(code ? { code } : {}), ...(constraint ? { constraint } : {}), ...(message ? { message } : {}) };
}

/** Impasse ou falha de serialização vira 409 (refazer), nunca 500 (ADR-0007 §2.9 (i)). */
export function isConcurrencyFailure(error: unknown): boolean {
  const { code } = databaseErrorCode(error);
  return code === '40P01' || code === '40001';
}
