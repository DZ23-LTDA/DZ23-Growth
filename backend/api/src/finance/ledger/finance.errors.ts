import { FinanceError } from '../../../../shared/src/finance.js';
import { MoneyError } from '../../../../shared/src/money.js';
import { DeterministicIdError } from '../../../../shared/src/deterministic-id.js';

/**
 * F3-B3: erros do serviço de lançamentos (regras de negócio acima do repositório). As recusas do
 * repositório e do banco continuam como `FinanceLedgerError` (B2) e as dos cadastros como
 * `FinanceSetupError` (B1); estes são os que só o serviço decide. Sempre `{ code, message }` com a
 * próxima ação; `expose` para a API devolver a mensagem como está.
 */
export type FinanceServiceErrorCode =
  | 'FINANCE_INPUT_INVALID'
  | 'FINANCE_PATCH_EMPTY'
  | 'FINANCE_SCOPE_DENIED'
  | 'FINANCE_CONSUMER_FINE_LIMIT'
  | 'FINANCE_TITLE_LOCKED_BY_ORIGIN'
  | 'FINANCE_ORIGIN_RESERVED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'FINANCE_DOCUMENT_HAS_MOVEMENT'
  | 'FINANCE_DOCUMENT_NOT_ACTIVE'
  | 'FINANCE_SETTLEMENT_NOT_FOUND'
  | 'FINANCE_TRANSFER_NOT_FOUND'
  | 'FINANCE_REVERSAL_OF_REVERSAL'
  | 'FINANCE_RENEGOTIATION_INVALID'
  | 'FINANCE_BANK_ACCOUNT_INACTIVE'
  | 'FINANCE_SETTLEMENT_FROM_FISCAL';

export const FINANCE_SERVICE_ERRORS: Record<FinanceServiceErrorCode, { status: number; message: string }> = {
  FINANCE_INPUT_INVALID: { status: 422, message: 'Dados do lançamento inválidos. Confira os campos e tente de novo.' },
  FINANCE_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie ao menos um campo.' },
  FINANCE_SCOPE_DENIED: {
    status: 403,
    message: 'Seu perfil não alcança esta conta ou este centro de custo. Peça a quem administra os acessos para incluir no seu perfil.',
  },
  FINANCE_CONSUMER_FINE_LIMIT: {
    status: 422,
    message: 'Para pessoa física a multa por atraso vai até 2 % (Código de Defesa do Consumidor, art. 52, § 1º). Use 2 % ou menos.',
  },
  FINANCE_TITLE_LOCKED_BY_ORIGIN: { status: 409, message: 'Este título veio de outro módulo e só muda por lá.' },
  FINANCE_ORIGIN_RESERVED: {
    status: 422,
    message: 'Esta origem é reservada: o título nasce no próprio módulo (venda, contrato, PDV, comissão, renegociação ou migração). Lance como manual.',
  },
  IDEMPOTENCY_KEY_REUSED: {
    status: 422,
    message: 'Esta chave de idempotência já foi usada com outros dados. Gere uma chave nova para um lançamento diferente.',
  },
  FINANCE_DOCUMENT_HAS_MOVEMENT: {
    status: 409,
    message: 'O título já tem baixa, parcela cancelada ou renegociada: o rateio e a competência não mudam mais. Estorne as baixas antes ou lance um ajuste.',
  },
  FINANCE_DOCUMENT_NOT_ACTIVE: { status: 409, message: 'Título cancelado ou renegociado não muda rateio nem competência. Atualize a tela.' },
  FINANCE_SETTLEMENT_NOT_FOUND: { status: 404, message: 'Baixa não encontrada nesta empresa. Atualize a tela e tente de novo.' },
  FINANCE_TRANSFER_NOT_FOUND: { status: 404, message: 'Transferência não encontrada nesta empresa. Atualize a tela e tente de novo.' },
  FINANCE_REVERSAL_OF_REVERSAL: { status: 409, message: 'Isto já é um estorno e não se estorna. Para refazer, lance a baixa ou a transferência de novo.' },
  FINANCE_RENEGOTIATION_INVALID: {
    status: 422,
    message: 'Renegocie parcelas em aberto do mesmo cliente ou fornecedor, na mesma direção, com valor final maior que zero.',
  },
  FINANCE_BANK_ACCOUNT_INACTIVE: { status: 422, message: 'Esta conta está desativada. Reative a conta ou escolha outra.' },
  // F4-H4: retenção na fonte e abatimento por devolução são baixas sem caixa do contrato fiscal (ADR-0006).
  FINANCE_SETTLEMENT_FROM_FISCAL: {
    status: 409,
    message: 'Esta baixa veio da nota fiscal (retenção na fonte ou devolução) e não tem dinheiro em conta: ela só sai cancelando ou corrigindo a nota em Notas fiscais.',
  },
};

export class FinanceServiceError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FinanceServiceErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? FINANCE_SERVICE_ERRORS[code].message);
    this.name = 'FinanceServiceError';
    this.statusCode = FINANCE_SERVICE_ERRORS[code].status;
  }
}

/** Erros das funções puras (A2) viram 422 com código estável; o resto passa como está. */
export function translateFinanceServiceError(error: unknown): unknown {
  if (error instanceof FinanceError || error instanceof MoneyError || error instanceof DeterministicIdError) {
    return new FinanceServiceError('FINANCE_INPUT_INVALID', undefined, { cause: error.code });
  }
  return error;
}
