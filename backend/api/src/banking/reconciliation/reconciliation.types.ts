import type { FinanceDirection, FinanceOrigin } from '../../../../shared/src/finance.js';
import type { SettlementSource, TitleVisibility } from '../../finance/ledger/ledger.types.js';

/**
 * F3-D4: tipos da conciliação (linhas da migração 20261203001100_f3_conciliacao.sql, candidatos do motor
 * e erros). Dinheiro em centavos inteiros; a linha do extrato tem sinal (+ entrada, − saída).
 */
export type BankTransactionStatus = 'pendente' | 'conciliada' | 'ignorada';

/** A linha do extrato como a conciliação vê. `twinId`: a irmã de outra origem (duplicate_of, nos dois sentidos). */
export interface BankTransactionView {
  id: string;
  bankAccountId: string;
  postedOn: string;
  amountCents: number;
  description: string;
  counterpartyName: string | null;
  counterpartyDocument: string | null;
  status: BankTransactionStatus;
  duplicateOf: string | null;
  twinId: string | null;
}

/** O que decide a visibilidade de um título (B5): dono, conta esperada e centros do rateio (`null` = linha sem centro). */
export interface TitleVisibilityFields {
  ownerId: string;
  expectedBankAccountId: string | null;
  costCenterIds: Array<string | null>;
}

/** Baixa que já existe (aviso da cobrança, baixa manual, PDV…), candidata a `baixa_existente`. */
export interface SettlementCandidate extends TitleVisibilityFields {
  settlementId: string;
  installmentId: string;
  documentId: string;
  direction: FinanceDirection;
  bankAccountId: string;
  paidOn: string;
  totalCents: number;
  source: SettlementSource;
  partyId: string | null;
  description: string;
  /** F3-FIX10: origem do TÍTULO da baixa (venda, cobranca = tarifa do provedor…), para a sugestão trazer em campo. */
  documentOrigin: FinanceOrigin;
}

/** Linha da consulta de baixas: com o que impede ligar (estornada ou já ligada a outra linha ativa). */
export interface SettlementLookupRow extends SettlementCandidate {
  kind: 'baixa' | 'estorno';
  reversed: boolean;
  linked: boolean;
}

/** Parcela em aberto (aberta/parcial) de título ativo, candidata a `baixa_nova` / `baixa_multipla`. */
export interface InstallmentCandidate extends TitleVisibilityFields {
  installmentId: string;
  documentId: string;
  direction: FinanceDirection;
  partyId: string | null;
  /** CPF/CNPJ da pessoa, só dígitos e letras (CNPJ alfanumérico). */
  partyDocument: string | null;
  partyName: string | null;
  description: string;
  documentNumber: string | null;
  dueDate: string;
  amountCents: number;
  paidCents: number;
  openCents: number;
  discountCents: number;
  discountUntil: string | null;
  fineBp: number;
  interestMonthlyBp: number;
  /** F3-FIX9 (item 4b): multa e juros já pagos adiantados por baixas anteriores da parcela (`chargesCredit`); ausente = 0. */
  chargesCredit?: { fineCents: number; interestCents: number };
}

/** Linha pendente de outra conta da empresa (sinal oposto), candidata a `transferencia`. */
export interface TransferCandidate {
  transactionId: string;
  bankAccountId: string;
  postedOn: string;
  amountCents: number;
  description: string;
}

export interface Candidates {
  settlements: SettlementCandidate[];
  installments: InstallmentCandidate[];
  transfers: TransferCandidate[];
  /** A irmã (duplicate_of) e se ela já está conciliada com dinheiro (fora "ignorada"). */
  twin?: { id: string; reconciled: boolean };
}

export const RULE_ACTIONS = ['sugerir', 'conciliar_automatico'] as const;
export type RuleAction = (typeof RULE_ACTIONS)[number];

export interface ReconciliationRule {
  id: string;
  bankAccountId: string | null;
  matchText: string;
  direction: FinanceDirection;
  amountMinCents: number | null;
  amountMaxCents: number | null;
  partyId: string | null;
  categoryId: string;
  costCenterId: string | null;
  action: RuleAction;
  hits: number;
  active: boolean;
  createdFromReconciliationId: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export type NewReconciliationRule = Omit<ReconciliationRule, 'hits' | 'createdAt' | 'updatedAt' | 'updatedBy'>;

export type RulePatch = Partial<Pick<ReconciliationRule, 'matchText' | 'bankAccountId' | 'amountMinCents' | 'amountMaxCents' | 'partyId' | 'categoryId'
  | 'costCenterId' | 'action' | 'active'>> & { updatedBy: string };

export type SuggestionKind = 'baixa_existente' | 'baixa_nova' | 'baixa_multipla' | 'transferencia' | 'titulo_novo_por_regra' | 'duplicata';

export interface SuggestedInstallment {
  installmentId: string;
  principalCents: number;
  fineCents: number;
  interestCents: number;
  discountCents: number;
}

export interface ReconciliationSuggestion {
  kind: SuggestionKind;
  /** 0–100. */
  confidence: number;
  settlementIds?: string[];
  installments?: SuggestedInstallment[];
  counterpartTransactionId?: string;
  ruleId?: string;
  proposedDocument?: { direction: FinanceDirection; partyId?: string; categoryId: string; costCenterId?: string; description: string };
  /**
   * F3-FIX10 (pendência da I3): de onde vem a baixa que já existe, em CAMPO (só em `baixa_existente`). A tela não
   * depende mais do texto de `reasons`: `source` (cobranca = paga pelo aviso do provedor, manual, pdv…), origem do título
   * (`documentOrigin`) e `providerFee` (a baixa é a tarifa que o provedor descontou).
   */
  origin?: { source: SettlementSource; documentOrigin: FinanceOrigin; providerFee: boolean; paidOn: string; documentId: string };
  reasons: string[];
}

export const RECONCILIATION_KINDS = ['baixa_nova', 'baixa_existente', 'titulo_novo', 'transferencia', 'ignorada'] as const;
export type ReconciliationKind = (typeof RECONCILIATION_KINDS)[number];

export interface NewReconciliation {
  id: string;
  bankTransactionId: string;
  groupId: string;
  kind: ReconciliationKind;
  auto: boolean;
  ruleId: string | null;
  confidence: number;
  note: string | null;
  idempotencyKey: string | null;
  createdBy: string;
}

export interface ReconciliationItem {
  line: number;
  settlementId: string | null;
  transferId: string | null;
  documentId: string | null;
}

export interface ReconciliationUndo {
  reason: string;
  undoneAt: string;
  undoneBy: string;
}

export interface ReconciliationRecord extends NewReconciliation {
  createdAt: string;
  items: ReconciliationItem[];
  undone: ReconciliationUndo | null;
}

export type ReconciliationView = ReconciliationRecord & { replayed: boolean };

/** Visibilidade de quem pede sugestões: títulos por direção (B5) e contas do perfil. `'all'` = sem restrição (sistema/dono). */
export type ReconciliationVisibility = 'all' | {
  titles: Record<FinanceDirection, TitleVisibility | null>;
  bankAccountIds: readonly string[] | 'all';
};

// ---- Erros --------------------------------------------------------------------------------------

export type ReconciliationErrorCode =
  | 'RECONCILIATION_INPUT_INVALID'
  | 'RECONCILIATION_TRANSACTION_NOT_FOUND'
  | 'RECONCILIATION_ALREADY_RECONCILED'
  | 'RECONCILIATION_DUPLICATE_RECONCILED'
  | 'RECONCILIATION_AMOUNT_MISMATCH'
  | 'RECONCILIATION_EXISTING_SETTLEMENT'
  | 'RECONCILIATION_SETTLEMENT_UNAVAILABLE'
  | 'RECONCILIATION_DIRECTION_MISMATCH'
  | 'RECONCILIATION_TRANSFER_INVALID'
  | 'RECONCILIATION_NOT_FOUND'
  | 'RECONCILIATION_ALREADY_UNDONE'
  | 'RECONCILIATION_UNDO_REASON_REQUIRED'
  | 'RECONCILIATION_SUGGESTION_NOT_FOUND'
  | 'RECONCILIATION_RULE_NOT_FOUND'
  | 'RECONCILIATION_RULE_DUPLICATE'
  | 'IDEMPOTENCY_KEY_REUSED';

export const RECONCILIATION_ERRORS: Record<ReconciliationErrorCode, { status: number; message: string }> = {
  RECONCILIATION_INPUT_INVALID: { status: 422, message: 'Dados da conciliação inválidos. Confira os campos e tente de novo.' },
  RECONCILIATION_TRANSACTION_NOT_FOUND: { status: 404, message: 'Lançamento do extrato não encontrado nesta empresa (ou fora das contas do seu perfil). Atualize a lista.' },
  RECONCILIATION_ALREADY_RECONCILED: { status: 409, message: 'Este lançamento do extrato já foi conciliado ou ignorado. Desfaça a conciliação antes de conciliar de novo.' },
  RECONCILIATION_DUPLICATE_RECONCILED: {
    status: 409,
    message: 'Este lançamento é a mesma transação de outro já conciliado (veio do arquivo e do Open Finance). Ignore este como duplicata.',
  },
  RECONCILIATION_AMOUNT_MISMATCH: {
    status: 422,
    message: 'A soma das baixas não bate com o valor do lançamento. Ajuste os valores ou lance a diferença como multa, juros ou desconto.',
  },
  RECONCILIATION_EXISTING_SETTLEMENT: {
    status: 409,
    message: 'Este dinheiro já tem baixa (cobrança paga, baixa manual ou PDV). Ligue o lançamento à baixa que já existe em vez de baixar de novo.',
  },
  RECONCILIATION_SETTLEMENT_UNAVAILABLE: {
    status: 409,
    message: 'Esta baixa não pode ser ligada: é de outra conta, foi estornada ou já está ligada a outro lançamento do extrato. Atualize a tela.',
  },
  RECONCILIATION_DIRECTION_MISMATCH: { status: 422, message: 'Entrada no extrato liga só a conta a receber; saída, só a conta a pagar. Escolha outro título.' },
  RECONCILIATION_TRANSFER_INVALID: {
    status: 422,
    message: 'Transferência entre contas: escolha um lançamento de saída e um de entrada, do mesmo valor, em contas diferentes e ainda pendentes.',
  },
  RECONCILIATION_NOT_FOUND: { status: 404, message: 'Conciliação não encontrada nesta empresa. Atualize a tela.' },
  RECONCILIATION_ALREADY_UNDONE: { status: 409, message: 'Esta conciliação já foi desfeita. Atualize a tela.' },
  RECONCILIATION_UNDO_REASON_REQUIRED: { status: 422, message: 'Diga o motivo de desfazer (de 5 a 500 caracteres). Ele fica na trilha.' },
  RECONCILIATION_SUGGESTION_NOT_FOUND: { status: 409, message: 'A sugestão escolhida não existe mais para este lançamento. Atualize a tela e escolha de novo.' },
  RECONCILIATION_RULE_NOT_FOUND: { status: 404, message: 'Regra de conciliação não encontrada nesta empresa. Atualize a tela.' },
  RECONCILIATION_RULE_DUPLICATE: { status: 409, message: 'Já existe uma regra ativa com este texto, direção e conta. Edite a que existe.' },
  IDEMPOTENCY_KEY_REUSED: {
    status: 422,
    message: 'Esta chave de idempotência já foi usada com outros dados. Gere uma chave nova para uma conciliação diferente.',
  },
};

export class ReconciliationError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ReconciliationErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? RECONCILIATION_ERRORS[code].message);
    this.name = 'ReconciliationError';
    this.statusCode = RECONCILIATION_ERRORS[code].status;
  }
}
