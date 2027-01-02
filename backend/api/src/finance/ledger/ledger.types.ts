import { nextBankingDay } from '../../../../shared/src/banking-calendar.js';
import { FINANCE_DIRECTIONS, FINANCE_ORIGINS, FINANCE_PAYMENT_METHODS, INSTALLMENT_STATUSES } from '../../../../shared/src/finance.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { MONEY_ROUNDING_RULE_VERSIONS } from '../../../../shared/src/rounding.js';

import type { FinanceDirection, FinanceOrigin, FinancePaymentMethod, InstallmentStatus } from '../../../../shared/src/finance.js';
import type { FinanceScope } from '../setup/setup.repository.js';

/**
 * F3-B2: títulos (documento + rateio + parcelas), baixas, razão (só inserção), transferências,
 * renegociações e anexos — os tipos de linha e de leitura do `FinanceLedgerRepository`.
 * Dinheiro em centavos inteiros (`*Cents`), percentuais em pontos-base (`*Bp`), datas `AAAA-MM-DD`.
 */
export type { FinanceScope };

export const DOCUMENT_STATUSES = ['ativo', 'cancelado', 'renegociado'] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const SETTLEMENT_KINDS = ['baixa', 'estorno'] as const;
export type SettlementKind = (typeof SETTLEMENT_KINDS)[number];

/**
 * F4-H4 (ADR-0006 §2.2/§2.4): `retencao` e `devolucao` são baixas SEM CAIXA (sem conta bancária): quitam principal da
 * parcela pela retenção na fonte ou pelo abatimento da devolução e lançam só competência. Só o contrato fiscal grava.
 */
export const SETTLEMENT_SOURCES = ['manual', 'conciliacao', 'cobranca', 'pdv', 'lote', 'migracao', 'renegociacao', 'retencao', 'devolucao'] as const;
export type SettlementSource = (typeof SETTLEMENT_SOURCES)[number];
export const NO_CASH_SETTLEMENT_SOURCES = ['retencao', 'devolucao'] as const;
export type NoCashSettlementSource = (typeof NO_CASH_SETTLEMENT_SOURCES)[number];
export const isNoCashSource = (source: string): source is NoCashSettlementSource => (NO_CASH_SETTLEMENT_SOURCES as readonly string[]).includes(source);
/** Fontes com referência única: a mesma cobrança/lote/venda do PDV/registro migrado não baixa duas vezes. */
export const UNIQUE_SETTLEMENT_SOURCES = ['cobranca', 'lote', 'pdv', 'migracao'] as const;

export const LEDGER_BASES = ['competencia', 'caixa'] as const;
export type LedgerBasis = (typeof LEDGER_BASES)[number];

export const ATTACHMENT_MIMES = ['application/pdf', 'image/png', 'image/jpeg'] as const;
export type AttachmentMime = (typeof ATTACHMENT_MIMES)[number];

export const MAX_ATTACHMENT_BYTES = 10_485_760;
export const MAX_DOCUMENT_INSTALLMENTS = 360;
export const MAX_ALLOCATION_LINES = 100;
/** Multa e juros ao mês de um título: 0 a 10 % (o teto de 2 % da multa para pessoa física é do serviço, B3). */
export const MAX_TITLE_RATE_BP = 1000;
export const MAX_TITLES_PAGE_SIZE = 200;

export { FINANCE_DIRECTIONS, FINANCE_ORIGINS, FINANCE_PAYMENT_METHODS, INSTALLMENT_STATUSES };
export type { FinanceDirection, FinanceOrigin, FinancePaymentMethod, InstallmentStatus };

// ---- Gravação -----------------------------------------------------------------------------------

export interface NewDocument {
  id: string;
  direction: FinanceDirection;
  partyId: string | null;
  description: string;
  documentNumber: string | null;
  /** Data de competência (`AAAA-MM-DD`); o mês dela é a competência do DRE. */
  competenceDate: string;
  origin: FinanceOrigin;
  originRef: string | null;
  totalCents: number;
  installmentsCount: number;
  fineBp: number;
  interestMonthlyBp: number;
  /** Só no título que nasce de uma renegociação (`origin: 'renegociacao'`). */
  renegotiationId: string | null;
  ownerId: string;
  notes: string | null;
  idempotencyKey: string | null;
  /** Padrão `ativo`; só a migração do legado grava outra situação. */
  status?: DocumentStatus;
  legacySource?: string | null;
  createdBy: string;
}

export interface NewAllocation {
  line: number;
  categoryId: string;
  costCenterId: string | null;
  amountCents: number;
}

export interface NewInstallment {
  id: string;
  number: number;
  dueDate: string;
  amountCents: number;
  discountCents?: number;
  discountUntil?: string | null;
  expectedBankAccountId?: string | null;
  paymentMethod?: FinancePaymentMethod | null;
  ownerId: string;
  legacySource?: string | null;
  createdBy: string;
}

export interface NewSettlement {
  id: string;
  installmentId: string;
  kind: SettlementKind;
  /** Estorno: a baixa estornada (com os MESMOS valores, conta, forma e parcela). Baixa: `null`. */
  reversalOf: string | null;
  paidOn: string;
  /** F4-H4: nula só nas baixas sem caixa (`retencao`, `devolucao`); obrigatória nas demais. */
  bankAccountId: string | null;
  principalCents: number;
  fineCents: number;
  interestCents: number;
  discountCents: number;
  /** principal + multa + juros − desconto. */
  totalCents: number;
  method: FinancePaymentMethod;
  source: SettlementSource;
  sourceRef: string | null;
  idempotencyKey: string | null;
  /** Obrigatório no estorno. */
  reason: string | null;
  createdBy: string;
  /**
   * F3-FIX9 (001801) — retrato da baixa: multa e juros do PRÓPRIO principal quitado, pelas condições do título e pela
   * regra de arredondamento do dia (`chargesRoundingRule`). Os três juntos, só na baixa; estorno e baixa legada: `null`.
   */
  ownFineCents?: number | null;
  ownInterestCents?: number | null;
  chargesRoundingRule?: string | null;
}

export interface NewLedgerEntry {
  id: string;
  basis: LedgerBasis;
  entryDate: string;
  /** Receita/entrada positiva, despesa/saída negativa; nunca zero. */
  amountCents: number;
  categoryId: string | null;
  costCenterId: string | null;
  bankAccountId: string | null;
  partyId: string | null;
  documentId: string | null;
  installmentId: string | null;
  settlementId: string | null;
  transferId: string | null;
  /** Estorno de linha: mesma base, conta, categoria e centro, valor com sinal trocado. */
  reversalOf: string | null;
  /** Tipo do lançamento (`documento`, `baixa`, `estorno`, `cancelamento`, `renegociacao`, `transferencia`…). */
  sourceKind: string;
  description: string;
  createdBy: string;
}

export interface NewTransfer {
  id: string;
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  transferDate: string;
  description: string;
  /** Estorno: a transferência desfeita (contas trocadas, mesmo valor); `reason` obrigatório. */
  reversalOf: string | null;
  reason: string | null;
  idempotencyKey: string | null;
  createdBy: string;
}

export interface NewRenegotiation {
  id: string;
  direction: FinanceDirection;
  partyId: string | null;
  /** Acréscimo (+, juros) ou abatimento (−, desconto) sobre o aberto das parcelas antigas. */
  adjustmentCents: number;
  reason: string;
  idempotencyKey: string | null;
  createdBy: string;
}

export interface NewRenegotiationItem {
  installmentId: string;
  openCents: number;
}

/** F3-FIX2: a renegociação gravada (para conferir o replay da chave: parcelas originais e ajuste). */
export interface RenegotiationRow {
  id: string;
  adjustmentCents: number;
  /** Parcelas originais, em minúsculas e em ordem. */
  installmentIds: string[];
}

export interface NewAttachment {
  id: string;
  documentId: string;
  storageKey: string;
  fileName: string;
  mime: AttachmentMime;
  sizeBytes: number;
  createdBy: string;
}

// ---- Leitura ------------------------------------------------------------------------------------

export interface DocumentRow {
  id: string;
  direction: FinanceDirection;
  partyId: string | null;
  description: string;
  documentNumber: string | null;
  competenceDate: string;
  origin: FinanceOrigin;
  originRef: string | null;
  totalCents: number;
  installmentsCount: number;
  fineBp: number;
  interestMonthlyBp: number;
  status: DocumentStatus;
  renegotiationId: string | null;
  ownerId: string;
  notes: string | null;
  idempotencyKey: string | null;
  legacySource: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface AllocationRow extends NewAllocation {
  documentId: string;
}

export interface InstallmentRow {
  id: string;
  documentId: string;
  number: number;
  dueDate: string;
  amountCents: number;
  discountCents: number;
  discountUntil: string | null;
  status: InstallmentStatus;
  paidCents: number;
  /** Aberto: valor − pago nas situações `aberta`/`parcial`; 0 nas demais. */
  openCents: number;
  expectedBankAccountId: string | null;
  paymentMethod: FinancePaymentMethod | null;
  ownerId: string;
  dunningPaused: boolean;
  cancelledAt: string | null;
  cancelReason: string | null;
  legacySource: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface SettlementRow extends Omit<NewSettlement, 'createdBy'> {
  createdAt: string;
  createdBy: string;
}

export interface LedgerEntryRow extends NewLedgerEntry {
  /** `AAAA-MM` da data do lançamento (coluna gerada no banco). */
  competence: string;
  createdAt: string;
}

export interface TransferRow extends NewTransfer {
  createdAt: string;
}

/**
 * F3-FIX11: lista de transferências (tela de Bancos, "Desfazer transferência"). Só as originais (o estorno vem junto em
 * `reversal`). `accountIds`: contas que o perfil vê — a transferência só aparece com as DUAS pontas dentro.
 */
export interface TransferListFilter {
  accountIds: 'all' | readonly string[];
  /** Só as que saem de OU entram nesta conta. */
  bankAccountId?: string;
  from?: string;
  to?: string;
  status?: 'ativa' | 'desfeita';
  page: number;
  pageSize: number;
}

export interface TransferListRow extends TransferRow {
  /** O estorno (contas trocadas, mesmo valor), se desfeita. */
  reversal: TransferRow | null;
}

export interface AttachmentRow extends NewAttachment {
  createdAt: string;
}

export interface DocumentAggregate {
  document: DocumentRow;
  allocations: AllocationRow[];
  installments: InstallmentRow[];
  settlements: SettlementRow[];
  attachments: AttachmentRow[];
}

// ---- Alterações ---------------------------------------------------------------------------------

/** Mudanças permitidas numa parcela. Valor e pago não mudam aqui (pago só pela baixa/estorno). */
export interface InstallmentPatch {
  dueDate?: string;
  discountCents?: number;
  discountUntil?: string | null;
  /** Só `aberta`/`parcial` → `cancelada` (sem baixa e com `cancelReason`) ou `renegociada`. */
  status?: 'cancelada' | 'renegociada';
  cancelReason?: string;
  expectedBankAccountId?: string | null;
  paymentMethod?: FinancePaymentMethod | null;
  ownerId?: string;
  dunningPaused?: boolean;
  updatedBy: string;
}

/** Mudanças permitidas num documento. Total, parcelas, direção e origem não mudam. `allocations` troca o rateio inteiro. */
export interface DocumentPatch {
  partyId?: string | null;
  description?: string;
  documentNumber?: string | null;
  competenceDate?: string;
  notes?: string | null;
  fineBp?: number;
  interestMonthlyBp?: number;
  /** Só `ativo` → `cancelado` ou `renegociado`. */
  status?: 'cancelado' | 'renegociado';
  ownerId?: string;
  allocations?: NewAllocation[];
  updatedBy: string;
}

// ---- Lista de títulos ---------------------------------------------------------------------------

/** Situação da parcela ou `vencida` (aberta/parcial depois do próximo dia útil do vencimento). */
export type TitleStatusFilter = InstallmentStatus | 'vencida';

export interface TitleFilter {
  direction?: FinanceDirection;
  status?: TitleStatusFilter;
  dueFrom?: string;
  dueTo?: string;
  /** `AAAA-MM` da data de competência do documento. */
  competence?: string;
  partyId?: string;
  /** Qualquer uma destas pessoas (lista vazia = nenhuma). */
  partyIds?: readonly string[];
  /** Valor em aberto igual a um destes (centavos). */
  openCents?: readonly number[];
  categoryId?: string;
  costCenterId?: string;
  /** Conta esperada da parcela ou conta de alguma baixa dela. */
  bankAccountId?: string;
  origin?: FinanceOrigin;
  documentId?: string;
  /** Busca na descrição e no número do documento (sem acento, sem maiúsculas). */
  q?: string;
  /** "Hoje" para calcular vencidas (padrão: dia de São Paulo). */
  today?: string;
  page?: number;
  pageSize?: number;
}

/**
 * Visibilidade (B5 monta a partir do perfil): `ownerId` = só as parcelas desse dono; centros = o
 * documento só aparece se TODO o rateio estiver em centros visíveis (linha sem centro conta como fora);
 * contas = some a parcela cuja conta esperada está fora.
 */
export type TitleVisibility = { ownerId?: string; costCenterIds: readonly string[] | 'all'; bankAccountIds: readonly string[] | 'all' };

export interface TitleRow {
  installmentId: string;
  documentId: string;
  direction: FinanceDirection;
  number: number;
  installmentsCount: number;
  partyId: string | null;
  /** Nome da pessoa (no banco, por junção com `parties`; em memória, `null`). */
  partyName: string | null;
  description: string;
  documentNumber: string | null;
  competenceDate: string;
  dueDate: string;
  amountCents: number;
  discountCents: number;
  discountUntil: string | null;
  paidCents: number;
  openCents: number;
  status: InstallmentStatus;
  overdue: boolean;
  origin: FinanceOrigin;
  originRef: string | null;
  documentStatus: DocumentStatus;
  ownerId: string;
  expectedBankAccountId: string | null;
  paymentMethod: FinancePaymentMethod | null;
  dunningPaused: boolean;
  categoryIds: string[];
  costCenterIds: string[];
  /**
   * F3-FIX12: data (AAAA-MM-DD) da última baixa ativa (não estornada) da parcela quitada; `null` se a parcela
   * não está `paga` (aberta, parcial, cancelada, renegociada). Parcial fica `null`: ainda não foi paga.
   */
  paidOn: string | null;
  /** F3-FIX12: quando o título (documento) foi criado, ISO 8601 em UTC. */
  documentCreatedAt: string;
}

export interface TitleSums {
  amountCents: number;
  paidCents: number;
  openCents: number;
  overdueCents: number;
}

export interface TitleList {
  items: TitleRow[];
  /** Quantas parcelas casam com o filtro (todas as páginas). */
  total: number;
  /** Somas de todas as páginas (só o visível). */
  sums: TitleSums;
}

export interface EntryFilter {
  ids?: readonly string[];
  documentId?: string;
  installmentId?: string;
  settlementId?: string;
  transferId?: string;
}

export type IdempotencyKind = 'document' | 'settlement' | 'transfer' | 'renegotiation';

// ---- Erros --------------------------------------------------------------------------------------

export type FinanceLedgerErrorCode =
  | 'FINANCE_LEDGER_INVALID'
  | 'FINANCE_REF_NOT_FOUND'
  | 'FINANCE_DOCUMENT_NOT_FOUND'
  | 'FINANCE_INSTALLMENT_NOT_FOUND'
  | 'FINANCE_ALLOCATION_SUM_MISMATCH'
  | 'FINANCE_ALLOCATION_KIND_MISMATCH'
  | 'FINANCE_INSTALLMENT_SUM_MISMATCH'
  | 'FINANCE_DUPLICATE_SOURCE'
  | 'FINANCE_IDEMPOTENCY_CONFLICT'
  | 'FINANCE_DOCUMENT_STATUS_INVALID'
  | 'FINANCE_LEDGER_KEY_IMMUTABLE'
  | 'FINANCE_BEFORE_OPENING'
  | 'FINANCE_PERIOD_CLOSED'
  | 'FINANCE_APPEND_ONLY'
  | 'FINANCE_ENTRY_ALREADY_REVERSED'
  | 'FINANCE_ENTRY_REVERSAL_MISMATCH'
  | 'FINANCE_TRANSFER_ALREADY_REVERSED'
  | 'FINANCE_TRANSFER_REVERSAL_MISMATCH'
  | 'FINANCE_INSTALLMENT_ALREADY_RENEGOTIATED'
  | 'FINANCE_CATEGORY_IN_USE'
  | 'INSTALLMENT_NOT_OPEN'
  | 'INSTALLMENT_STATUS_INVALID'
  | 'INSTALLMENT_HAS_SETTLEMENTS'
  | 'INSTALLMENT_IN_PAYMENT_BATCH'
  | 'INSTALLMENT_IN_SCHEDULED_PAYMENT'
  | 'SETTLEMENT_RECONCILED'
  | 'SETTLEMENT_EXCEEDS_OPEN'
  | 'SETTLEMENT_ALREADY_REVERSED'
  | 'SETTLEMENT_REVERSAL_MISMATCH';

export const FINANCE_LEDGER_ERRORS: Record<FinanceLedgerErrorCode, { status: number; message: string }> = {
  FINANCE_LEDGER_INVALID: { status: 422, message: 'Dados do lançamento financeiro inválidos. Confira os campos e tente de novo.' },
  FINANCE_REF_NOT_FOUND: { status: 422, message: 'Categoria, centro de custo, conta, pessoa ou título não existe nesta empresa. Atualize a tela e escolha de novo.' },
  FINANCE_DOCUMENT_NOT_FOUND: { status: 404, message: 'Título não encontrado nesta empresa. Atualize a lista e tente de novo.' },
  FINANCE_INSTALLMENT_NOT_FOUND: { status: 404, message: 'Parcela não encontrada nesta empresa. Atualize a lista e tente de novo.' },
  FINANCE_ALLOCATION_SUM_MISMATCH: { status: 422, message: 'O rateio precisa somar exatamente o valor total do título. Ajuste os valores do rateio.' },
  FINANCE_ALLOCATION_KIND_MISMATCH: { status: 422, message: 'Conta a receber usa categoria de receita; conta a pagar, de despesa. Troque a categoria.' },
  FINANCE_INSTALLMENT_SUM_MISMATCH: { status: 422, message: 'As parcelas precisam somar o valor total, numeradas de 1 até a quantidade. Ajuste as parcelas.' },
  FINANCE_DUPLICATE_SOURCE: { status: 409, message: 'Este lançamento já foi registrado pela mesma origem. Atualize a tela: ele já existe.' },
  FINANCE_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Esta operação já foi registrada com a mesma chave. Atualize a tela antes de repetir.' },
  FINANCE_DOCUMENT_STATUS_INVALID: { status: 409, message: 'Título cancelado ou renegociado não volta a ficar ativo nem muda de situação.' },
  FINANCE_LEDGER_KEY_IMMUTABLE: { status: 409, message: 'Valor, parcelas, direção, origem e dados de criação de um título não mudam. Cancele e lance de novo.' },
  FINANCE_BEFORE_OPENING: { status: 422, message: 'A data é anterior à abertura da conta. Use uma data a partir da abertura ou ajuste a abertura da conta.' },
  FINANCE_PERIOD_CLOSED: { status: 409, message: 'Esta data está num mês fechado do financeiro. Use uma data depois do fechamento ou reabra o mês em Configurações do financeiro.' },
  FINANCE_APPEND_ONLY: { status: 409, message: 'Baixas, lançamentos do razão e transferências não são alterados nem apagados. Faça um estorno.' },
  FINANCE_ENTRY_ALREADY_REVERSED: { status: 409, message: 'Este lançamento já foi estornado.' },
  FINANCE_ENTRY_REVERSAL_MISMATCH: { status: 422, message: 'O estorno precisa ter a mesma base, conta, categoria e centro, com o valor de sinal trocado.' },
  FINANCE_TRANSFER_ALREADY_REVERSED: { status: 409, message: 'Esta transferência já foi estornada.' },
  FINANCE_TRANSFER_REVERSAL_MISMATCH: { status: 422, message: 'O estorno da transferência volta o mesmo valor entre as mesmas contas, no sentido contrário.' },
  FINANCE_INSTALLMENT_ALREADY_RENEGOTIATED: { status: 409, message: 'Esta parcela já entrou em outra renegociação. Atualize a tela.' },
  FINANCE_CATEGORY_IN_USE: { status: 409, message: 'Esta categoria já tem lançamentos: não dá para trocar entre receita e despesa. Crie outra categoria.' },
  INSTALLMENT_NOT_OPEN: { status: 409, message: 'Só dá para baixar parcela em aberto ou paga em parte. Atualize a tela.' },
  INSTALLMENT_STATUS_INVALID: { status: 409, message: 'Esta mudança de situação não é permitida para a parcela. Atualize a tela.' },
  INSTALLMENT_HAS_SETTLEMENTS: { status: 409, message: 'A parcela tem baixa. Estorne a baixa antes de cancelar.' },
  INSTALLMENT_IN_PAYMENT_BATCH: { status: 409, message: 'Esta parcela está num lote de pagamento em andamento: tire a parcela do lote ou cancele o lote antes de baixar à mão (evita pagar duas vezes).' },
  // F3-FIX16 (A1/M1): a mensagem do banco (DETAIL) traz o número do lote e vira a mensagem do erro.
  INSTALLMENT_IN_SCHEDULED_PAYMENT: { status: 409, message: 'Esta parcela está num pagamento agendado de um lote. Cancele o pagamento agendado antes.' },
  // F3-FIX16 (M2): estornar baixa ligada a uma linha do extrato deixaria o extrato "tratado" sem o movimento no razão.
  SETTLEMENT_RECONCILED: { status: 409, message: 'Esta baixa está conciliada com o extrato. Desfaça a conciliação antes de estornar.' },
  SETTLEMENT_EXCEEDS_OPEN: { status: 422, message: 'O valor baixado passa do que está em aberto na parcela. Confira o valor.' },
  SETTLEMENT_ALREADY_REVERSED: { status: 409, message: 'Esta baixa já foi estornada.' },
  SETTLEMENT_REVERSAL_MISMATCH: { status: 422, message: 'O estorno precisa repetir a baixa original: mesma parcela, conta, forma e valores.' },
};

export class FinanceLedgerError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FinanceLedgerErrorCode, message?: string) {
    super(message ?? FINANCE_LEDGER_ERRORS[code].message);
    this.name = 'FinanceLedgerError';
    this.statusCode = FINANCE_LEDGER_ERRORS[code].status;
  }
}

/** R27 DIN-1: a mesma recusa do banco, com o dia do fechamento. */
export function periodClosedError(closedThrough: string): FinanceLedgerError {
  return new FinanceLedgerError('FINANCE_PERIOD_CLOSED',
    `O financeiro está fechado até ${closedThrough.split('-').reverse().join('/')}. Use uma data depois desse dia ou reabra o mês em Configurações do financeiro.`);
}

/** R27 DIN-1: fato com data em mês fechado (`fin_late_facts`), com o valor e o responsável por conferir. `postedOn` nulo = ainda não lançado. */
export const LATE_FACT_SUBJECTS = ['titulo', 'baixa', 'transferencia', 'linha_extrato'] as const;
export type LateFactSubject = (typeof LATE_FACT_SUBJECTS)[number];
/**
 * `fato_atrasado`: data em mês fechado. Da nota de devolução cancelada: `credito_usado` (o crédito do cliente já foi pago ou usado) e
 * `estorno_pendente` (a parcela mudou depois e o valor não pôde ser desfeito sozinho).
 */
export const LATE_FACT_KINDS = ['fato_atrasado', 'credito_usado', 'estorno_pendente'] as const;
export type LateFactKind = (typeof LATE_FACT_KINDS)[number];
export type LateFactRef = { kind?: LateFactKind; subjectKind: LateFactSubject; subjectId: string };
export type StoredLateFact = { factDate: string; postedOn: string | null; amountCents: number; status: 'aberta' | 'resolvida' };
export type NewLateFact = {
  /** Padrão: `fato_atrasado`. */
  kind?: LateFactKind; source: string; subjectKind: LateFactSubject; subjectId: string; documentId: string | null; factDate: string; postedOn: string | null;
  direction: FinanceDirection | null; amountCents: number; ownerId: string; createdBy: string;
};
/** Pendência sempre tem valor a conferir: zero, negativo ou fração é erro de quem chamou (o banco também recusa). */
export function assertLateFactAmount(fact: NewLateFact): void {
  if (!Number.isSafeInteger(fact.amountCents) || fact.amountCents < 1) throw new FinanceLedgerError('FINANCE_LEDGER_INVALID', 'A pendência precisa de um valor maior que zero, em centavos.');
}

// ---- Conferências puras (memória e Postgres usam as mesmas) ---------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isLedgerUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const MAX_CENTS = Number.MAX_SAFE_INTEGER;

const invalid = (message: string) => new FinanceLedgerError('FINANCE_LEDGER_INVALID', message);

function uuid(value: unknown, label: string): void {
  if (!isLedgerUuid(value)) throw invalid(`${label}: identificador inválido.`);
}
function optionalUuid(value: unknown, label: string): void {
  if (value !== null && value !== undefined) uuid(value, label);
}
function date(value: unknown, label: string): void {
  if (typeof value !== 'string' || !isValidIsoDate(value)) throw invalid(`${label}: use uma data válida (AAAA-MM-DD).`);
}
function cents(value: unknown, label: string, { min = 0, allowZero = true }: { min?: number; allowZero?: boolean } = {}): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > MAX_CENTS || (!allowZero && value === 0)) {
    throw invalid(`${label}: valor em centavos inválido.`);
  }
}
function positiveCents(value: unknown, label: string): void {
  cents(value, label, { min: 1 });
}
function text(value: unknown, label: string, max: number): void {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) throw invalid(`${label}: informe um texto de até ${max} caracteres.`);
}
function optionalText(value: unknown, label: string, max: number): void {
  if (value !== null && value !== undefined) text(value, label, max);
}
function oneOf(value: unknown, options: readonly string[], label: string): void {
  if (typeof value !== 'string' || !options.includes(value)) throw invalid(`${label}: valor fora da lista.`);
}
function rate(value: unknown, label: string): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_TITLE_RATE_BP) throw invalid(`${label}: use de 0 a 10 % (0 a 1000 pontos-base).`);
}
function idempotencyKey(value: unknown): void {
  if (value !== null && value !== undefined && (typeof value !== 'string' || value.length < 8 || value.length > 200)) {
    throw invalid('Chave de idempotência: use de 8 a 200 caracteres.');
  }
}

export function validateAllocations(allocations: readonly NewAllocation[], totalCents: number): void {
  if (!Array.isArray(allocations) || allocations.length > MAX_ALLOCATION_LINES) throw invalid(`Rateio: até ${MAX_ALLOCATION_LINES} linhas.`);
  const lines = new Set<number>();
  for (const allocation of allocations) {
    if (!Number.isInteger(allocation.line) || allocation.line < 1 || allocation.line > MAX_ALLOCATION_LINES || lines.has(allocation.line)) {
      throw invalid('Rateio: numere as linhas de 1 em diante, sem repetir.');
    }
    lines.add(allocation.line);
    uuid(allocation.categoryId, 'Categoria');
    optionalUuid(allocation.costCenterId, 'Centro de custo');
    positiveCents(allocation.amountCents, 'Valor do rateio');
  }
  const sum = allocations.reduce((total, allocation) => total + BigInt(allocation.amountCents), 0n);
  if (sum !== BigInt(totalCents)) throw new FinanceLedgerError('FINANCE_ALLOCATION_SUM_MISMATCH');
}

/** Confere documento, rateio e parcelas antes de gravar (o banco confere de novo no COMMIT). */
export function validateNewDocument(doc: NewDocument, allocations: readonly NewAllocation[], installments: readonly NewInstallment[]): void {
  uuid(doc.id, 'Título');
  oneOf(doc.direction, FINANCE_DIRECTIONS, 'Direção');
  optionalUuid(doc.partyId, 'Pessoa');
  text(doc.description, 'Descrição', 300);
  optionalText(doc.documentNumber, 'Número do documento', 60);
  date(doc.competenceDate, 'Competência');
  oneOf(doc.origin, FINANCE_ORIGINS, 'Origem');
  optionalText(doc.originRef, 'Referência da origem', 200);
  positiveCents(doc.totalCents, 'Valor total');
  if (!Number.isInteger(doc.installmentsCount) || doc.installmentsCount < 1 || doc.installmentsCount > MAX_DOCUMENT_INSTALLMENTS) {
    throw invalid(`Parcelas: de 1 a ${MAX_DOCUMENT_INSTALLMENTS}.`);
  }
  rate(doc.fineBp, 'Multa');
  rate(doc.interestMonthlyBp, 'Juros ao mês');
  optionalUuid(doc.renegotiationId, 'Renegociação');
  if (doc.renegotiationId && doc.origin !== 'renegociacao') throw invalid('Só o título de uma renegociação aponta para ela.');
  if (doc.status !== undefined) oneOf(doc.status, DOCUMENT_STATUSES, 'Situação');
  text(doc.ownerId, 'Responsável', 200);
  optionalText(doc.notes, 'Observações', 4000);
  idempotencyKey(doc.idempotencyKey);
  optionalText(doc.legacySource, 'Origem legada', 200);
  text(doc.createdBy, 'Autor', 200);
  validateAllocations(allocations, doc.totalCents);
  if (!Array.isArray(installments) || installments.length > MAX_DOCUMENT_INSTALLMENTS) throw new FinanceLedgerError('FINANCE_INSTALLMENT_SUM_MISMATCH');
  for (const installment of installments) {
    uuid(installment.id, 'Parcela');
    date(installment.dueDate, 'Vencimento');
    positiveCents(installment.amountCents, 'Valor da parcela');
    if (!Number.isInteger(installment.number)) throw invalid('Número da parcela inválido.');
    cents(installment.discountCents ?? 0, 'Desconto');
    if ((installment.discountCents ?? 0) > installment.amountCents) throw invalid('Desconto: não pode passar do valor da parcela.');
    if (installment.discountUntil !== null && installment.discountUntil !== undefined) date(installment.discountUntil, 'Desconto até');
    optionalUuid(installment.expectedBankAccountId, 'Conta esperada');
    if (installment.paymentMethod !== null && installment.paymentMethod !== undefined) oneOf(installment.paymentMethod, FINANCE_PAYMENT_METHODS, 'Forma de pagamento');
    text(installment.ownerId, 'Responsável', 200);
    optionalText(installment.legacySource, 'Origem legada', 200);
    text(installment.createdBy, 'Autor', 200);
  }
  const numbers = installments.map((installment) => installment.number).sort((left, right) => left - right);
  const sum = installments.reduce((total, installment) => total + BigInt(installment.amountCents), 0n);
  if (installments.length !== doc.installmentsCount || numbers.some((number, index) => number !== index + 1) || sum !== BigInt(doc.totalCents)) {
    throw new FinanceLedgerError('FINANCE_INSTALLMENT_SUM_MISMATCH');
  }
}

export function validateSettlement(row: NewSettlement): void {
  uuid(row.id, 'Baixa');
  uuid(row.installmentId, 'Parcela');
  oneOf(row.kind, SETTLEMENT_KINDS, 'Tipo da baixa');
  if ((row.kind === 'baixa') !== (row.reversalOf === null || row.reversalOf === undefined)) throw invalid('Estorno aponta para a baixa estornada; baixa não aponta.');
  optionalUuid(row.reversalOf, 'Baixa estornada');
  date(row.paidOn, 'Data da baixa');
  oneOf(row.source, SETTLEMENT_SOURCES, 'Origem da baixa');
  // F4-H4: baixa sem caixa (retenção, devolução) não tem conta nem encargos; as demais têm conta.
  if (isNoCashSource(row.source)) {
    if (row.bankAccountId !== null) throw invalid('Baixa sem caixa (retenção ou devolução) não tem conta bancária.');
    if (row.fineCents !== 0 || row.interestCents !== 0 || row.discountCents !== 0) throw invalid('Baixa sem caixa não tem multa, juros nem desconto.');
  } else {
    uuid(row.bankAccountId, 'Conta');
  }
  // F3-ARRED (001798): principal 0 só em baixa de encargos (pagamento a menor imputado em juros e multa).
  cents(row.principalCents, 'Principal');
  cents(row.fineCents, 'Multa');
  cents(row.interestCents, 'Juros');
  if (BigInt(row.principalCents) + BigInt(row.fineCents) + BigInt(row.interestCents) < 1n) throw invalid('Principal: valor maior que zero.');
  cents(row.discountCents, 'Desconto');
  cents(row.totalCents, 'Total');
  const total = BigInt(row.principalCents) + BigInt(row.fineCents) + BigInt(row.interestCents) - BigInt(row.discountCents);
  if (total !== BigInt(row.totalCents)) throw invalid('Total da baixa: principal + multa + juros − desconto.');
  oneOf(row.method, FINANCE_PAYMENT_METHODS, 'Forma de pagamento');
  oneOf(row.source, SETTLEMENT_SOURCES, 'Origem da baixa');
  optionalText(row.sourceRef, 'Referência da origem', 200);
  idempotencyKey(row.idempotencyKey);
  if (row.kind === 'estorno') text(row.reason, 'Motivo do estorno', 500);
  else optionalText(row.reason, 'Motivo', 500);
  text(row.createdBy, 'Autor', 200);
  // F3-FIX9 (001801): o retrato dos encargos vem inteiro (multa, juros e regra) e só na baixa.
  const snapshot = [row.ownFineCents, row.ownInterestCents, row.chargesRoundingRule].map((value) => value !== null && value !== undefined);
  if (snapshot.some(Boolean)) {
    if (!snapshot.every(Boolean) || row.kind !== 'baixa') throw invalid('Retrato dos encargos: multa, juros e regra juntos, só na baixa.');
    cents(row.ownFineCents!, 'Multa própria');
    cents(row.ownInterestCents!, 'Juros próprios');
    oneOf(row.chargesRoundingRule!, MONEY_ROUNDING_RULE_VERSIONS, 'Regra de arredondamento');
  }
}

const SOURCE_KIND = /^[a-z][a-z0-9_]{0,39}$/u;

export function validateEntry(row: NewLedgerEntry): void {
  uuid(row.id, 'Lançamento');
  oneOf(row.basis, LEDGER_BASES, 'Base');
  date(row.entryDate, 'Data do lançamento');
  cents(row.amountCents, 'Valor', { min: -MAX_CENTS, allowZero: false });
  for (const [value, label] of [[row.categoryId, 'Categoria'], [row.costCenterId, 'Centro de custo'], [row.bankAccountId, 'Conta'], [row.partyId, 'Pessoa'],
    [row.documentId, 'Título'], [row.installmentId, 'Parcela'], [row.settlementId, 'Baixa'], [row.transferId, 'Transferência'], [row.reversalOf, 'Estorno']] as const) {
    optionalUuid(value, label);
  }
  if (row.basis === 'caixa' && !row.bankAccountId) throw invalid('Lançamento de caixa precisa da conta.');
  if (!row.transferId && !row.categoryId) throw invalid('Lançamento precisa da categoria (ou ser de transferência).');
  if (typeof row.sourceKind !== 'string' || !SOURCE_KIND.test(row.sourceKind)) throw invalid('Tipo do lançamento inválido.');
  text(row.description, 'Descrição', 300);
  text(row.createdBy, 'Autor', 200);
}

export function validateTransfer(row: NewTransfer): void {
  uuid(row.id, 'Transferência');
  uuid(row.fromAccountId, 'Conta de origem');
  uuid(row.toAccountId, 'Conta de destino');
  if (row.fromAccountId.toLowerCase() === row.toAccountId.toLowerCase()) throw invalid('Transferência: escolha contas diferentes.');
  positiveCents(row.amountCents, 'Valor da transferência');
  date(row.transferDate, 'Data da transferência');
  text(row.description, 'Descrição', 300);
  optionalUuid(row.reversalOf, 'Transferência estornada');
  if (row.reversalOf) text(row.reason, 'Motivo do estorno', 500);
  else optionalText(row.reason, 'Motivo', 500);
  idempotencyKey(row.idempotencyKey);
  text(row.createdBy, 'Autor', 200);
}

export function validateRenegotiation(row: NewRenegotiation, items: readonly NewRenegotiationItem[]): void {
  uuid(row.id, 'Renegociação');
  oneOf(row.direction, FINANCE_DIRECTIONS, 'Direção');
  optionalUuid(row.partyId, 'Pessoa');
  cents(row.adjustmentCents, 'Ajuste', { min: -MAX_CENTS });
  text(row.reason, 'Motivo', 500);
  idempotencyKey(row.idempotencyKey);
  text(row.createdBy, 'Autor', 200);
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_DOCUMENT_INSTALLMENTS) throw invalid('Renegociação: escolha de 1 a 360 parcelas.');
  const seen = new Set<string>();
  for (const item of items) {
    uuid(item.installmentId, 'Parcela');
    if (seen.has(item.installmentId.toLowerCase())) throw invalid('Renegociação: parcela repetida.');
    seen.add(item.installmentId.toLowerCase());
    positiveCents(item.openCents, 'Aberto da parcela');
  }
}

export function validateAttachment(row: NewAttachment): void {
  uuid(row.id, 'Anexo');
  uuid(row.documentId, 'Título');
  text(row.storageKey, 'Chave do arquivo', 500);
  text(row.fileName, 'Nome do arquivo', 255);
  oneOf(row.mime, ATTACHMENT_MIMES, 'Tipo do arquivo (PDF, PNG ou JPEG)');
  if (!Number.isInteger(row.sizeBytes) || row.sizeBytes < 1 || row.sizeBytes > MAX_ATTACHMENT_BYTES) throw invalid('Arquivo: até 10 MB.');
  text(row.createdBy, 'Autor', 200);
}

export function validateInstallmentPatch(patch: InstallmentPatch): void {
  if (patch.dueDate !== undefined) date(patch.dueDate, 'Vencimento');
  if (patch.discountCents !== undefined) cents(patch.discountCents, 'Desconto');
  if (patch.discountUntil !== undefined && patch.discountUntil !== null) date(patch.discountUntil, 'Desconto até');
  if (patch.status !== undefined) oneOf(patch.status, ['cancelada', 'renegociada'], 'Situação');
  if (patch.status === 'cancelada') text(patch.cancelReason, 'Motivo do cancelamento', 500);
  else if (patch.cancelReason !== undefined) throw invalid('Motivo do cancelamento só vai com o cancelamento.');
  if (patch.expectedBankAccountId !== undefined) optionalUuid(patch.expectedBankAccountId, 'Conta esperada');
  if (patch.paymentMethod !== undefined && patch.paymentMethod !== null) oneOf(patch.paymentMethod, FINANCE_PAYMENT_METHODS, 'Forma de pagamento');
  if (patch.ownerId !== undefined) text(patch.ownerId, 'Responsável', 200);
  if (patch.dunningPaused !== undefined && typeof patch.dunningPaused !== 'boolean') throw invalid('Pausar cobrança: verdadeiro ou falso.');
  text(patch.updatedBy, 'Autor', 200);
}

export function validateDocumentPatch(patch: DocumentPatch): void {
  if (patch.partyId !== undefined) optionalUuid(patch.partyId, 'Pessoa');
  if (patch.description !== undefined) text(patch.description, 'Descrição', 300);
  if (patch.documentNumber !== undefined) optionalText(patch.documentNumber, 'Número do documento', 60);
  if (patch.competenceDate !== undefined) date(patch.competenceDate, 'Competência');
  if (patch.notes !== undefined) optionalText(patch.notes, 'Observações', 4000);
  if (patch.fineBp !== undefined) rate(patch.fineBp, 'Multa');
  if (patch.interestMonthlyBp !== undefined) rate(patch.interestMonthlyBp, 'Juros ao mês');
  if (patch.status !== undefined) oneOf(patch.status, ['cancelado', 'renegociado'], 'Situação');
  if (patch.ownerId !== undefined) text(patch.ownerId, 'Responsável', 200);
  text(patch.updatedBy, 'Autor', 200);
}

/** Aberto da parcela: valor − pago enquanto `aberta`/`parcial`; 0 quando paga, cancelada ou renegociada. */
export function openCentsOf(row: { status: InstallmentStatus; amountCents: number; paidCents: number }): number {
  return row.status === 'aberta' || row.status === 'parcial' ? row.amountCents - row.paidCents : 0;
}

/** Situação da parcela pelo pago (só nas situações que a baixa move). */
export function derivedStatus(current: InstallmentStatus, amountCents: number, paidCents: number): InstallmentStatus {
  if (current !== 'aberta' && current !== 'parcial' && current !== 'paga') return current;
  if (paidCents === 0) return 'aberta';
  return paidCents >= amountCents ? 'paga' : 'parcial';
}

/**
 * Último vencimento já em atraso em `today`: maior data D com `nextBankingDay(D) < today` (vencimento
 * em fim de semana ou feriado bancário pode ser pago no próximo dia útil sem atraso — regra da A2).
 */
export function overdueCutoff(today: string): string {
  date(today, 'Hoje');
  let candidate = shiftDays(today, -1);
  for (let guard = 0; guard < 15 && nextBankingDay(candidate) >= today; guard += 1) candidate = shiftDays(candidate, -1);
  return candidate;
}

function shiftDays(day: string, days: number): string {
  const [year, month, dayOfMonth] = day.split('-').map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(year, month - 1, dayOfMonth + days));
  return shifted.toISOString().slice(0, 10);
}

/** Primeiro e último dia de uma competência `AAAA-MM`. */
export function competenceRange(competence: string): { from: string; to: string } {
  const match = /^(\d{4})-(\d{2})$/u.exec(competence);
  const month = match ? Number(match[2]) : 0;
  if (!match || month < 1 || month > 12) throw invalid('Competência: use AAAA-MM.');
  const last = new Date(Date.UTC(Number(match[1]), month, 0)).getUTCDate();
  return { from: `${match[1]}-${match[2]}-01`, to: `${match[1]}-${match[2]}-${String(last).padStart(2, '0')}` };
}

/** Confere o filtro da lista e devolve página e tamanho normalizados. */
export function normalizeTitleFilter(filter: TitleFilter): { page: number; pageSize: number } {
  if (filter.direction !== undefined) oneOf(filter.direction, FINANCE_DIRECTIONS, 'Direção');
  if (filter.status !== undefined) oneOf(filter.status, [...INSTALLMENT_STATUSES, 'vencida'], 'Situação');
  if (filter.dueFrom !== undefined) date(filter.dueFrom, 'Vencimento de');
  if (filter.dueTo !== undefined) date(filter.dueTo, 'Vencimento até');
  if (filter.competence !== undefined) competenceRange(filter.competence);
  for (const [value, label] of [[filter.partyId, 'Pessoa'], [filter.categoryId, 'Categoria'], [filter.costCenterId, 'Centro de custo'],
    [filter.bankAccountId, 'Conta'], [filter.documentId, 'Título']] as const) {
    if (value !== undefined) uuid(value, label);
  }
  for (const value of filter.partyIds ?? []) uuid(value, 'Pessoa');
  if (filter.openCents?.some((value) => !Number.isSafeInteger(value))) throw invalid('Valor em aberto: em centavos inteiros.');
  if (filter.origin !== undefined) oneOf(filter.origin, FINANCE_ORIGINS, 'Origem');
  if (filter.q !== undefined && (typeof filter.q !== 'string' || filter.q.length > 200)) throw invalid('Busca: até 200 caracteres.');
  if (filter.today !== undefined) date(filter.today, 'Hoje');
  const page = filter.page ?? 1;
  const pageSize = filter.pageSize ?? 50;
  if (!Number.isInteger(page) || page < 1 || page > 100_000) throw invalid('Página inválida.');
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_TITLES_PAGE_SIZE) throw invalid(`Itens por página: de 1 a ${MAX_TITLES_PAGE_SIZE}.`);
  return { page, pageSize };
}

/** Texto de busca como o banco (`dz23_private.search_normalize`): sem acento, minúsculo, espaços simples. */
export function searchNormalize(value: string): string {
  return value.normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}
