import type { CardMethod } from './card-terminal.port.js';

/**
 * F5-D4: transação de cartão do PDV (`public.pos_card_transactions`, migração 20261213000450). Uma linha por cobrança na
 * maquininha, gravada ANTES de falar com o provedor (nunca há cobrança sem registro) e resolvida depois:
 *
 *   pendente ──► aprovada ──► cancelada            (desfeita/estornada)
 *      │  │         └──► incerta (cancelamento sem resposta) ──► cancelada | aprovada
 *      │  └──► negada
 *      └──► incerta (sem resposta depois de enviar) ──► aprovada | negada | cancelada
 *
 * `incerta` e `pendente` bloqueiam nova cobrança no mesmo carrinho (índice único parcial no banco) até a consulta.
 * Dinheiro em centavos inteiros; nenhum dado de cartão além de bandeira, NSU, autorização, parcelas e 4 últimos dígitos.
 */
export type TefScope = { tenantId: string; companyId: string; businessUnitIds?: string[] };

export type CardTransactionStatus = 'pendente' | 'aprovada' | 'negada' | 'cancelada' | 'incerta';
export const CARD_TRANSACTION_STATUSES: readonly CardTransactionStatus[] = Object.freeze(['pendente', 'aprovada', 'negada', 'cancelada', 'incerta']);
export type PendingOperation = 'autorizacao' | 'cancelamento';

/** O que a API devolve (sem chave de idempotência, impressão do pedido nem referência interna do provedor). */
export interface CardTransaction {
  id: string;
  companyId: string;
  businessUnitId: string | null;
  terminalId: string;
  shiftId: string;
  cartRef: string;
  provider: string;
  method: CardMethod;
  installments: number;
  amountCents: number;
  status: CardTransactionStatus;
  pendingOperation: PendingOperation | null;
  brand: string | null;
  nsu: string | null;
  authorizationCode: string | null;
  cardLast4: string | null;
  declineReason: string | null;
  /** Taxa contratada (pos_settings.card_fee_ppm), calculada no SERVIDOR na aprovação. */
  feePpm: number | null;
  feeCents: number | null;
  saleId: string | null;
  confirmedAt: string | null;
  uncertainSince: string | null;
  nextCheckAt: string | null;
  checkAttempts: number;
  alertedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export type CardTransactionRow = CardTransaction & {
  tenantId: string;
  providerRef: string | null;
  idempotencyKey: string;
  requestFingerprint: string;
  cancelIdempotencyKey: string | null;
  /** CNPJ da credenciadora, para o grupo de pagamento da nota. */
  acquirerCnpj: string | null;
  cancelFingerprint: string | null;
  cancelReason: string | null;
  resolvedAt: string | null;
  version: number;
  updatedBy: string | null;
};

export type CardTransactionNewRow = Pick<CardTransactionRow,
  'id' | 'terminalId' | 'shiftId' | 'cartRef' | 'provider' | 'method' | 'installments' | 'amountCents' | 'idempotencyKey' | 'requestFingerprint'>
  & { nextCheckAt: string };

/** Colunas que a aplicação muda depois de criada (o GRANT UPDATE do banco é o mesmo conjunto). */
export type CardTransactionPatch = Partial<Pick<CardTransactionRow,
  'status' | 'pendingOperation' | 'providerRef' | 'brand' | 'nsu' | 'authorizationCode' | 'cardLast4' | 'acquirerCnpj' | 'declineReason' | 'feePpm' | 'feeCents'
  | 'saleId' | 'confirmedAt' | 'cancelIdempotencyKey' | 'cancelFingerprint' | 'cancelReason' | 'uncertainSince' | 'nextCheckAt' | 'checkAttempts'
  | 'alertedAt' | 'resolvedAt'>>;

/** Turno lido com `FOR SHARE` (sempre a última trava, ADR-0008 §2.3). */
export type TefShift = { id: string; terminalId: string | null; status: string; createdBy: string; businessUnitId: string | null };
export type TefTerminal = { id: string; code: string; active: boolean };

/** Resumo do turno para o fechamento (D2) e a tela (D7): aprovado no TEF por forma, e o que ainda está em aberto. */
export interface ShiftCardSummary {
  approved: Record<CardMethod, { count: number; amountCents: number; feeCents: number }>;
  /**
   * Em aberto. FIX-F5-O2: `desfazendo` = cobrança com desfazimento em curso (aprovada ou incerta com o cancelamento pedido):
   * NÃO conta como aprovada nem como pendente/incerta de autorização.
   */
  open: { pendente: number; incerta: number; desfazendo: number };
  /** Aprovadas sem venda ligada (cobrou e a venda não foi gravada): aparecem como divergência à parte. */
  approvedWithoutSale: number;
}

export type ListQuery = { shiftId?: string; status?: CardTransactionStatus; ownerId?: string | null; limit: number };

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type TefErrorCode =
  | 'POS_TEF_NOT_CONNECTED'
  | 'POS_TEF_INVALID'
  | 'POS_TEF_SHIFT_NOT_FOUND'
  | 'POS_TEF_TERMINAL_MISMATCH'
  | 'POS_TEF_TERMINAL_INACTIVE'
  | 'POS_SHIFT_CLOSING'
  | 'POS_SHIFT_CLOSED'
  | 'POS_TEF_TRANSACTION_NOT_FOUND'
  | 'POS_TEF_IDEMPOTENCY_CONFLICT'
  | 'POS_TEF_CART_HAS_OPEN_TRANSACTION'
  | 'POS_TEF_UNCERTAIN'
  | 'POS_TEF_NOT_CANCELLABLE'
  | 'POS_TEF_LINKED_TO_SALE'
  | 'POS_TEF_CANCEL_REFUSED'
  | 'POS_TEF_CONCURRENT_UPDATE';

const ERRORS: Record<TefErrorCode, { status: number; message: string }> = {
  POS_TEF_NOT_CONNECTED: {
    status: 409,
    message: 'Configure a maquininha: nenhum provedor de TEF está ligado neste ambiente (pronto, aguardando credencial). Até lá, registre o cartão pelo relatório da maquininha.',
  },
  POS_TEF_INVALID: { status: 422, message: 'Dados da cobrança fora do formato. Confira valor, forma e parcelas e tente de novo.' },
  POS_TEF_SHIFT_NOT_FOUND: { status: 404, message: 'Turno não encontrado nesta empresa. Abra um turno no caixa antes de cobrar no cartão.' },
  POS_TEF_TERMINAL_MISMATCH: { status: 422, message: 'O turno informado é de outro terminal. Cobre no terminal em que o turno foi aberto.' },
  POS_TEF_TERMINAL_INACTIVE: { status: 409, message: 'Este terminal está desativado. Peça a quem configura o caixa para reativar o terminal.' },
  POS_SHIFT_CLOSING: { status: 409, message: 'O caixa está em fechamento. Cancele o fechamento para cobrar no cartão.' },
  POS_SHIFT_CLOSED: { status: 409, message: 'O turno já foi fechado. Abra um turno novo para cobrar no cartão.' },
  POS_TEF_TRANSACTION_NOT_FOUND: { status: 404, message: 'Cobrança no cartão não encontrada nesta empresa. Confira a lista de cobranças do turno.' },
  POS_TEF_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados (outro valor, forma ou carrinho). Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
  POS_TEF_CART_HAS_OPEN_TRANSACTION: {
    status: 409,
    message: 'Há uma cobrança no cartão em andamento ou incerta neste carrinho. Consulte essa cobrança na maquininha antes de cobrar de novo.',
  },
  POS_TEF_UNCERTAIN: {
    status: 409,
    message: 'O resultado desta cobrança ainda está incerto. Use "Consultar" para saber se foi cobrada antes de qualquer nova tentativa.',
  },
  POS_TEF_NOT_CANCELLABLE: { status: 409, message: 'Esta cobrança não pode ser desfeita no estado atual (recusada, já desfeita ou sem resposta da maquininha).' },
  POS_TEF_LINKED_TO_SALE: { status: 409, message: 'Esta cobrança faz parte de uma venda gravada. Para devolver o valor, cancele a venda.' },
  POS_TEF_CANCEL_REFUSED: { status: 422, message: 'A maquininha recusou desfazer a cobrança. Confira o motivo e, se preciso, faça o estorno pela maquininha.' },
  POS_TEF_CONCURRENT_UPDATE: { status: 409, message: 'Esta cobrança foi atualizada ao mesmo tempo por outra ação. Atualize a tela e confira o estado.' },
};

export class TefError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: TefErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'TefError';
    this.statusCode = ERRORS[code].status;
  }
}

export const TEF_ERROR_CODES = Object.keys(ERRORS) as TefErrorCode[];

export function tefErrorStatus(code: TefErrorCode): number {
  return ERRORS[code].status;
}
