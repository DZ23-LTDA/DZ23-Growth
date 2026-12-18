import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';

/**
 * F5-D5: tipos da conciliação de cartões (arquivo do adquirente). Dinheiro em centavos inteiros (`*Cents`), datas
 * `AAAA-MM-DD`. Nenhum dado de cartão: só NSU, autorização, bandeira, parcela, valores e os 4 últimos dígitos.
 */
export const ACQUIRER_LINE_KINDS = ['venda', 'liquidacao', 'cancelamento', 'chargeback'] as const;
export type AcquirerLineKind = (typeof ACQUIRER_LINE_KINDS)[number];
export type CardMethod = 'debito' | 'credito';

export const MATCH_STATES = ['conciliado', 'divergente', 'sem_par'] as const;
export type MatchState = (typeof MATCH_STATES)[number];
export const MATCH_RULES = ['nsu_autorizacao', 'valor_data', 'sem_par'] as const;
export type MatchRule = (typeof MATCH_RULES)[number];

export const MATCH_REASONS = ['valor_diferente', 'arredondamento_rota_antiga', 'taxa_acima_contratada', 'taxa_abaixo_contratada', 'data_diferente',
  'venda_cancelada_no_pdv', 'cancelado_no_adquirente', 'chargeback', 'ambigua', 'nenhuma_venda', 'liquido_acima_do_registrado', 'parcelamento_diferente'] as const;
export type MatchReason = (typeof MATCH_REASONS)[number];

export type CardReconScope = { tenantId: string; companyId: string; businessUnitIds?: string[] };

/** Linha já conferida pelo leitor (nada de texto livre além dos códigos com formato). */
export interface ParsedAcquirerLine {
  lineNumber: number;
  kind: AcquirerLineKind;
  acquirerDocument: string;
  merchantCode: string;
  saleDate: string;
  nsu: string;
  authorizationCode: string;
  brand: string;
  method: CardMethod;
  installmentNumber: number;
  installmentsTotal: number;
  grossCents: number;
  mdrFeeCents: number;
  advanceFeeCents: number;
  netCents: number;
  expectedDate: string | null;
  paidDate: string | null;
  cardLast4: string | null;
}

export type AcquirerLineRow = ParsedAcquirerLine & { id: string; fileId: string };

export interface AcquirerFileRow {
  id: string;
  acquirerDocument: string;
  fileName: string;
  contentSha256: string;
  sizeBytes: number;
  lineCount: number;
  bankAccountId: string | null;
  idempotencyKey: string;
  requestFingerprint: string;
  createdAt: string;
  createdBy: string;
}

/** Um pagamento em cartão do PDV que pode casar com uma linha. */
export interface CardPaymentCandidate {
  saleId: string;
  paymentIndex: number;
  businessUnitId: string | null;
  /** Dia da venda no fuso da empresa. */
  saleDate: string;
  method: CardMethod;
  installments: number;
  amountCents: number;
  saleStatus: 'concluida' | 'cancelada';
  /** Venda gravada pela rota antiga (chave fora de `pos-v2:`): aceita 1 centavo de diferença (ADR-0008 §9). */
  legacy: boolean;
  /** Cobrança aprovada da maquininha ligada a este pagamento (D4), quando houve. */
  cardTransactionId: string | null;
  nsu: string | null;
  authorizationCode: string | null;
  brand: string | null;
}

export interface MatchDecision {
  rule: MatchRule;
  state: MatchState;
  reasons: MatchReason[];
  confidence: number;
  candidate: CardPaymentCandidate | null;
  expectedGrossCents: number | null;
  differenceCents: number;
  contractedFeeCents: number | null;
  feeDifferenceCents: number | null;
  legacyRounding: boolean;
}

export interface MatchRow {
  id: string;
  businessUnitId: string | null;
  lineId: string;
  kind: AcquirerLineKind;
  installmentNumber: number;
  saleId: string | null;
  paymentIndex: number | null;
  cardTransactionId: string | null;
  rule: MatchRule;
  state: MatchState;
  reasons: MatchReason[];
  confidence: number;
  expectedGrossCents: number | null;
  differenceCents: number;
  contractedFeeCents: number | null;
  feeDifferenceCents: number | null;
  legacyRounding: boolean;
  confirmedAt: string | null;
  confirmedBy: string | null;
  cardAccountId: string | null;
  bankAccountId: string | null;
  expenseCents: number | null;
  feeDocumentId: string | null;
  feeSettlementId: string | null;
  transferId: string | null;
  undoneAt: string | null;
  undoneBy: string | null;
  undoReason: string | null;
  version: number;
  createdAt: string;
  createdBy: string;
}

export type NewMatchRow = Pick<MatchRow, 'id' | 'lineId' | 'kind' | 'installmentNumber' | 'saleId' | 'paymentIndex' | 'cardTransactionId' | 'rule'
  | 'state' | 'reasons' | 'confidence' | 'expectedGrossCents' | 'differenceCents' | 'contractedFeeCents' | 'feeDifferenceCents' | 'legacyRounding'> & {
  createdBy: string;
};

export type MatchPatch = Partial<Pick<MatchRow, 'confirmedAt' | 'confirmedBy' | 'cardAccountId' | 'bankAccountId' | 'expenseCents' | 'feeDocumentId'
  | 'feeSettlementId' | 'transferId' | 'undoneAt' | 'undoneBy' | 'undoReason'>>;

/** Casamento com a linha (o que a tela e a confirmação leem). */
export type MatchView = MatchRow & { line: AcquirerLineRow };

export type PendingSale = {
  saleId: string;
  paymentIndex: number;
  businessUnitId: string | null;
  saleDate: string;
  method: CardMethod;
  installments: number;
  amountCents: number;
};

export type CardReconAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

/**
 * Quem age. `bankAccountIds`: escopo de contas do perfil (`'all'` = sem restrição) — conta fora do escopo responde como
 * inexistente (padrão da conciliação da F3).
 */
export type CardReconActorContext = {
  scope: CardReconScope;
  actorId: string;
  bankAccountIds: readonly string[] | 'all';
  audit: CardReconAuditWriter;
};

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type CardReconErrorCode =
  | 'CARD_FILE_INVALID'
  | 'CARD_FILE_TOO_LARGE'
  | 'CARD_FILE_CONTAINS_CARD_NUMBER'
  | 'CARD_FILE_ALREADY_IMPORTED'
  | 'CARD_FILE_TOO_WIDE'
  | 'CARD_FILE_NOT_FOUND'
  | 'CARD_RECONCILIATION_IDEMPOTENCY_CONFLICT'
  | 'CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND'
  | 'CARD_RECONCILIATION_MATCH_NOT_FOUND'
  | 'CARD_RECONCILIATION_NOT_CONFIRMABLE'
  | 'CARD_RECONCILIATION_DIVERGENCE_NOT_ACCEPTED'
  | 'CARD_RECONCILIATION_PREVIEW_STALE'
  | 'CARD_RECONCILIATION_ALREADY_UNDONE'
  | 'CARD_RECONCILIATION_UNDO_REASON_REQUIRED'
  | 'CARD_RECONCILIATION_BANK_RECONCILED'
  | 'CARD_RECONCILIATION_CONCURRENT_UPDATE'
  | 'CARD_RECONCILIATION_INVALID';

const ERRORS: Record<CardReconErrorCode, { status: number; message: string }> = {
  CARD_FILE_INVALID: {
    status: 422,
    message: 'O arquivo do adquirente não está no formato combinado (cabeçalho, colunas, valores em centavos ou datas). Nada foi gravado. Confira as linhas indicadas e envie de novo.',
  },
  CARD_FILE_TOO_LARGE: { status: 422, message: 'O arquivo passa do limite (5 MiB e 50.000 linhas). Divida o arquivo por período e envie as partes.' },
  CARD_FILE_CONTAINS_CARD_NUMBER: {
    status: 422,
    message: 'O arquivo traz algo que parece um número de cartão. Por segurança ele foi recusado inteiro e nada foi gravado. Peça ao adquirente o arquivo só com NSU, autorização e os 4 últimos dígitos.',
  },
  CARD_FILE_ALREADY_IMPORTED: { status: 409, message: 'Este mesmo arquivo já foi importado nesta empresa. Abra a importação que já existe na lista de arquivos.' },
  CARD_FILE_TOO_WIDE: {
    status: 422,
    message: 'O arquivo cobre vendas demais para casar de uma vez (mais de 20.000 pagamentos em cartão no período). Divida o arquivo por período e envie as partes.',
  },
  CARD_FILE_NOT_FOUND: { status: 404, message: 'Arquivo do adquirente não encontrado nesta empresa. Atualize a lista de arquivos.' },
  CARD_RECONCILIATION_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outro arquivo ou outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
  CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND: {
    status: 404,
    message: 'Conta bancária não encontrada nesta empresa (ou fora das contas do seu perfil). Escolha a conta em que o adquirente deposita.',
  },
  CARD_RECONCILIATION_MATCH_NOT_FOUND: { status: 404, message: 'Casamento não encontrado nesta empresa. Atualize a lista da conciliação de cartões.' },
  CARD_RECONCILIATION_NOT_CONFIRMABLE: {
    status: 409,
    message: 'Só a liquidação casada com uma venda do PDV dá baixa no financeiro. Venda capturada, cancelamento, chargeback e linha sem par são tratados à parte (o chargeback, em Financeiro).',
  },
  CARD_RECONCILIATION_DIVERGENCE_NOT_ACCEPTED: {
    status: 409,
    message: 'Há casamento divergente na seleção. Confira a diferença e marque "aceitar a divergência" para dar baixa assim mesmo.',
  },
  CARD_RECONCILIATION_PREVIEW_STALE: { status: 409, message: 'A prévia mudou (outro casamento, conta ou valor). Confira a prévia de novo antes de confirmar.' },
  CARD_RECONCILIATION_ALREADY_UNDONE: { status: 409, message: 'Este casamento já foi desfeito. Atualize a tela.' },
  CARD_RECONCILIATION_UNDO_REASON_REQUIRED: { status: 422, message: 'Diga o motivo de desfazer (de 10 a 500 caracteres). Ele fica na trilha de auditoria.' },
  CARD_RECONCILIATION_BANK_RECONCILED: {
    status: 409,
    message: 'A baixa da taxa já foi ligada ao extrato na conciliação bancária. Desfaça primeiro a conciliação bancária e depois desfaça este casamento.',
  },
  CARD_RECONCILIATION_CONCURRENT_UPDATE: { status: 409, message: 'Este casamento foi alterado ao mesmo tempo por outra ação. Atualize a tela e confira o estado.' },
  CARD_RECONCILIATION_INVALID: { status: 422, message: 'Dados da conciliação de cartões fora do formato. Confira os campos e tente de novo.' },
};

export class CardReconError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: CardReconErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'CardReconError';
    this.statusCode = ERRORS[code].status;
  }
}

export const CARD_RECON_ERROR_CODES = Object.keys(ERRORS) as CardReconErrorCode[];

export function cardReconErrorStatus(code: CardReconErrorCode): number {
  return ERRORS[code].status;
}
