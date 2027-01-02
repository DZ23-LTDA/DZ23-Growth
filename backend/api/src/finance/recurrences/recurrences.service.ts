import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { FINANCE_DIRECTIONS, FINANCE_PAYMENT_METHODS, MAX_CONSUMER_FINE_BP, businessToday, competenceOf } from '../../../../shared/src/finance.js';
import { formatBRL, sumCents } from '../../../../shared/src/money.js';
import { RecurrenceError as SharedRecurrenceError, billingDates, isValidIsoDate } from '../../../../shared/src/recurrence.js';

import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { AutoAccountingEventSink } from '../../accounting-events/index.js';
import { NOTHING_SAVED, whoChanged } from '../../database/row-version.js';
import { FinanceServiceError } from '../ledger/finance.errors.js';
import { DrizzleFinanceLedgerRepository } from '../ledger/ledger.repository.js';
import { FinanceLedgerService, PostgresFinancePartyReader } from '../ledger/ledger.service.js';
import { allocationsVisible, decideTitleAction, isAccountVisible, isRestrictedVisibility, titleResourceOf, titleVisibilityFor } from '../ledger/title-visibility.js';
import { DrizzleFinanceSetupRepository } from '../setup/setup.repository.js';
import {
  DrizzleRecurrencesRepository,
  InMemoryRecurrencesRepository,
  RECURRENCE_END_MODES,
  RECURRENCE_FREQUENCIES,
  RecurrenceRepositoryError,
  isRecurrenceUuid,
  normalizeTemplate,
  shiftDays,
} from './recurrences.repository.js';
import { partyReach } from '../../parties/party-reach.js';

import type { FinanceDirection, FinancePaymentMethod } from '../../../../shared/src/finance.js';
import type { AccountingEventSink } from '../../accounting-events/index.js';
import type { AccessAction, EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { GenerationGate, GenerationRun } from '../../billing/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../ledger/ledger.repository.js';
import type { CreateDocumentInput, FinanceActor, FinancePartyReader } from '../ledger/ledger.service.js';
import type { TitleVisibility } from '../ledger/ledger.types.js';
import type { FinanceScope, FinanceSetupRepository } from '../setup/setup.repository.js';
import type {
  NewRecurrence,
  RecurrenceEnd,
  RecurrenceFrequency,
  RecurrenceRow,
  RecurrenceRowPatch,
  RecurrenceRunRow,
  RecurrenceStatus,
  RecurrenceTemplate,
  RecurrencesRepository,
} from './recurrences.repository.js';

export * from './recurrences.repository.js';

/**
 * F3-B8: lançamentos recorrentes (despesa e receita fixa: aluguel, assinatura, mensalidade).
 *
 * - A regra fica em `fin_recurrences` (direção, pessoa, descrição, modelo do título, frequência mensal |
 *   semanal | quinzenal | anual, início, fim sem_fim | ate_data | n_vezes, gerar N dias antes). Cada
 *   ocorrência vira UM título pelo `FinanceLedgerService` (origem 'recorrencia', vencimento e competência na
 *   data da ocorrência, uma parcela com o total do rateio) — nunca direto no banco.
 * - Gerar (`generateDue`, rotina `recorrencias` do worker, a cada hora): para cada recorrência ativa com
 *   `next_date − generate_days_before ≤ hoje (Brasília)`, numa transação POR recorrência: trava a linha →
 *   grava a ocorrência em `fin_recurrence_runs` (única por recorrência) → cria o título com a chave
 *   `deterministicUuid('dz23:fin-recurrence:v1', [id, nº da ocorrência])` (id do título também por HKDF) →
 *   avança a próxima data; encerra ao atingir o fim. Falhou o título, a transação inteira volta (ocorrência
 *   incluída) e a próxima rodada tenta de novo; uma recorrência que falha não para as outras.
 * - A chave da ocorrência é o NÚMERO dela (1, 2, 3…), não o mês: semanal e quinzenal têm várias por mês, e
 *   o número continua certo quando a pessoa muda o dia do mês (a próxima é sempre a seguinte da série).
 * - Calendário: mensal e anual pelo `billingDates` da F2 (dia 31 → último dia do mês curto e volta ao 31);
 *   semanal e quinzenal somam 7 e 14 dias ao início. Retomar uma pausada PULA as ocorrências que venceram
 *   parada (contam em `skipped_count`, inclusive no N vezes): nada de títulos atrasados em lote.
 * - Acesso pela direção (receber → contas a receber, pagar → contas a pagar), com a mesma visibilidade
 *   dos títulos (title-visibility.ts): "só os seus" pelo dono da regra, escopo de centro de custo (todo o
 *   rateio) e de conta esperada. Fora da visibilidade → 404; sem a ação → 403; rateio/conta fora do escopo
 *   → 403 FINANCE_SCOPE_DENIED.
 * - Toda escrita grava na trilha na MESMA transação (`finance.recurrence.create|update|pause|resume|end` e,
 *   no worker, `finance.recurrence.generate` + o `finance.document.create` do serviço de lançamentos).
 */

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

export type FinanceRecurrenceErrorCode =
  | 'RECURRENCE_INVALID'
  | 'RECURRENCE_NO_OCCURRENCE'
  | 'RECURRENCE_REF_INVALID'
  | 'RECURRENCE_NOT_FOUND'
  | 'RECURRENCE_ENDED'
  | 'RECURRENCE_STATUS_INVALID'
  | 'RECURRENCE_PATCH_EMPTY'
  | 'RECURRENCE_VERSION_REQUIRED'
  | 'RECURRENCE_CHANGED'
  | 'RECURRENCE_RUN_DUPLICATE';

export const FINANCE_RECURRENCE_ERRORS: Record<FinanceRecurrenceErrorCode, { status: number; message: string }> = {
  RECURRENCE_INVALID: { status: 422, message: 'Recorrência inválida: confira a frequência, o dia do mês (1 a 31, só no mensal e no anual), o início, o fim e o rateio.' },
  RECURRENCE_NO_OCCURRENCE: { status: 422, message: 'Com esse início e esse fim a recorrência não teria nenhum lançamento. Ajuste o fim ou o dia do mês.' },
  RECURRENCE_REF_INVALID: {
    status: 422,
    message: 'Categoria, centro de custo, conta ou pessoa não existe nesta empresa, está desativado ou não combina com a direção (receita a receber, despesa a pagar). Escolha de novo.',
  },
  RECURRENCE_NOT_FOUND: { status: 404, message: 'Recorrência não encontrada nesta empresa. Atualize a tela e tente de novo.' },
  RECURRENCE_ENDED: { status: 409, message: 'Esta recorrência foi encerrada e não muda mais. Crie uma nova se precisar.' },
  RECURRENCE_STATUS_INVALID: { status: 409, message: 'A recorrência não está nessa situação (só se pausa a ativa e só se retoma a pausada). Atualize a tela.' },
  RECURRENCE_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie ao menos um campo.' },
  RECURRENCE_VERSION_REQUIRED: {
    status: 400,
    message: 'Para mudar o valor ou o rateio, envie a versão que você leu (ela vem em "version" ao abrir a recorrência). Sem ela, a mudança poderia apagar o que outra pessoa acabou de salvar. Abra a recorrência de novo e refaça a mudança.',
  },
  RECURRENCE_CHANGED: { status: 409, message: `Esta recorrência mudou depois que você abriu a tela. ${NOTHING_SAVED}` },
  RECURRENCE_RUN_DUPLICATE: { status: 409, message: 'Esta ocorrência já foi gerada. Atualize a tela.' },
};

export class FinanceRecurrenceError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FinanceRecurrenceErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? FINANCE_RECURRENCE_ERRORS[code].message);
    this.name = 'FinanceRecurrenceError';
    this.statusCode = FINANCE_RECURRENCE_ERRORS[code].status;
  }
}

function translate(error: unknown): unknown {
  if (error instanceof RecurrenceRepositoryError) {
    if (error.code === 'RECURRENCE_ENDED') return new FinanceRecurrenceError('RECURRENCE_ENDED');
    if (error.code === 'RECURRENCE_RUN_DUPLICATE') return new FinanceRecurrenceError('RECURRENCE_RUN_DUPLICATE');
    if (error.code === 'RECURRENCE_REF_INVALID') return new FinanceRecurrenceError('RECURRENCE_REF_INVALID');
  }
  return error;
}

const invalid = (message: string) => new FinanceRecurrenceError('RECURRENCE_INVALID', message);

/* ------------------------------------------------------------------------------------------------
 * Ids e chaves (HKDF)
 * ---------------------------------------------------------------------------------------------- */

/** Mesmo rótulo do id do título no serviço de lançamentos (B3): a ocorrência grava o id antes do título. */
const DOCUMENT_ID_INFO = 'dz23:fin-document:v1';
export const RECURRENCE_KEY_INFO = 'dz23:fin-recurrence:v1';
const RULE_ID_INFO = 'dz23:fin-recurrence-rule:v1';

/** Chave de idempotência do título da ocorrência `occurrence` (1, 2, 3…) da recorrência. */
export function recurrenceDocumentKey(recurrenceId: string, occurrence: number): string {
  return deterministicUuid(RECURRENCE_KEY_INFO, [recurrenceId.toLowerCase(), String(occurrence)]);
}

/** Id do título da ocorrência (o mesmo que o serviço de lançamentos deriva da chave). */
export function recurrenceDocumentId(scope: FinanceScope, recurrenceId: string, occurrence: number): string {
  return deterministicUuid(DOCUMENT_ID_INFO, [scope.tenantId, scope.companyId, recurrenceDocumentKey(recurrenceId, occurrence)]);
}

/** Id da regra pela chave de idempotência do POST (repetir não cria outra). */
export function recurrenceRuleId(scope: FinanceScope, idempotencyKey: string): string {
  return deterministicUuid(RULE_ID_INFO, [scope.tenantId, scope.companyId, idempotencyKey]);
}

/** Quem gera os títulos no worker (trilha e autoria). */
export const RECURRENCE_SYSTEM_ACTOR = 'sistema:recorrencias';
const SYSTEM_FINANCE_ACTOR: FinanceActor = { actorId: RECURRENCE_SYSTEM_ACTOR, access: 'system', via: 'recorrencia' };

/* ------------------------------------------------------------------------------------------------
 * Calendário
 * ---------------------------------------------------------------------------------------------- */

export type RecurrenceCalendar = { frequency: RecurrenceFrequency; dayOfMonth: number | null; startDate: string; end: RecurrenceEnd };

const STEP_DAYS: Partial<Record<RecurrenceFrequency, number>> = { semanal: 7, quinzenal: 14 };
export const MAX_RECURRENCE_COUNT = 1000;

function validateCalendar(calendar: RecurrenceCalendar): void {
  if (!(RECURRENCE_FREQUENCIES as readonly string[]).includes(calendar.frequency)) throw invalid('Frequência: mensal, semanal, quinzenal ou anual.');
  if (!isValidIsoDate(calendar.startDate)) throw invalid('Início: use uma data válida (AAAA-MM-DD).');
  const monthly = calendar.frequency === 'mensal' || calendar.frequency === 'anual';
  if (monthly && !(Number.isInteger(calendar.dayOfMonth) && calendar.dayOfMonth! >= 1 && calendar.dayOfMonth! <= 31)) {
    throw invalid('Dia do vencimento: de 1 a 31 no mensal e no anual (no mês mais curto, cai no último dia).');
  }
  if (!monthly && calendar.dayOfMonth !== null) throw invalid('Semanal e quinzenal contam a partir do início: não informe o dia do mês.');
  const end = calendar.end as RecurrenceEnd | undefined;
  if (!end || !(RECURRENCE_END_MODES as readonly string[]).includes(end.mode)) throw invalid('Fim: sem fim, até uma data ou N vezes.');
  if (end.mode === 'ate_data' && (!isValidIsoDate(end.date) || end.date < calendar.startDate)) throw invalid('Fim: a data final é válida e não vem antes do início.');
  if (end.mode === 'n_vezes' && !(Number.isInteger(end.count) && end.count >= 1 && end.count <= MAX_RECURRENCE_COUNT)) {
    throw invalid(`Fim: de 1 a ${MAX_RECURRENCE_COUNT} vezes.`);
  }
}

/**
 * Data da ocorrência de índice `index` (0 = a primeira) ou `null` quando a série já acabou. Mensal e anual
 * caem no `dayOfMonth` (no mês mais curto, no último dia, sem puxar os seguintes); a série começa no mês do
 * início, ou no período seguinte se o dia já passou. Semanal e quinzenal: início + 7 (14) dias × índice.
 */
export function recurrenceOccurrenceDate(calendar: RecurrenceCalendar, index: number): string | null {
  if (!Number.isSafeInteger(index) || index < 0) throw invalid('Ocorrência inválida.');
  validateCalendar(calendar);
  const step = STEP_DAYS[calendar.frequency];
  if (step === undefined) {
    try {
      return billingDates({ startDate: calendar.startDate, dayOfMonth: calendar.dayOfMonth!, frequency: calendar.frequency as 'mensal' | 'anual',
        end: calendar.end, alreadyGenerated: index }, calendar.startDate, 1)[0] ?? null;
    } catch (error) {
      if (error instanceof SharedRecurrenceError) throw invalid(error.message);
      throw error;
    }
  }
  if (calendar.end.mode === 'n_vezes' && index >= calendar.end.count) return null;
  const date = shiftDays(calendar.startDate, step * index);
  if (calendar.end.mode === 'ate_data' && date > calendar.end.date) return null;
  return date;
}

/** Próximas datas (prévia da tela) a partir do índice `from`. */
export function recurrenceUpcoming(calendar: RecurrenceCalendar, from: number, limit = 3): string[] {
  const dates: string[] = [];
  for (let index = from; dates.length < limit; index += 1) {
    const date = recurrenceOccurrenceDate(calendar, index);
    if (date === null) break;
    dates.push(date);
  }
  return dates;
}

/* ------------------------------------------------------------------------------------------------
 * Entrada e validação
 * ---------------------------------------------------------------------------------------------- */

export type RecurrenceTemplateInput = {
  allocations: Array<{ categoryId: string; costCenterId?: string | null; amountCents: number }>;
  documentNumber?: string | null;
  notes?: string | null;
  fineBp?: number | null;
  interestMonthlyBp?: number | null;
  expectedBankAccountId?: string | null;
  paymentMethod?: FinancePaymentMethod | null;
};

export interface RecurrenceCreateInput {
  idempotencyKey: string;
  direction: FinanceDirection;
  partyId?: string | null;
  description: string;
  frequency: RecurrenceFrequency;
  dayOfMonth?: number | null;
  startDate: string;
  end: RecurrenceEnd;
  /** Gera o título N dias antes do vencimento (0 a 60; padrão 5). */
  generateDaysBefore?: number;
  template: RecurrenceTemplateInput;
}

export type RecurrencePatch = {
  description?: string;
  partyId?: string | null;
  dayOfMonth?: number | null;
  end?: RecurrenceEnd;
  generateDaysBefore?: number;
  template?: RecurrenceTemplateInput;
};

export const MAX_RECURRENCE_ALLOCATIONS = 50;
export const MAX_GENERATE_DAYS_BEFORE = 60;
export const DEFAULT_GENERATE_DAYS_BEFORE = 5;
/** Início até 1 ano para trás (cadastro de conta fixa que já corre) e até 5 anos para a frente. */
const MAX_START_BACK_DAYS = 366;
const MAX_START_AHEAD_DAYS = 5 * 366;
const MAX_BP = 1000;

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function normalizeTemplateInput(input: RecurrenceTemplateInput | undefined): RecurrenceTemplate {
  if (!input || typeof input !== 'object' || !Array.isArray(input.allocations)) throw invalid('Rateio: informe ao menos uma categoria com valor.');
  if (input.allocations.length < 1 || input.allocations.length > MAX_RECURRENCE_ALLOCATIONS) throw invalid(`Rateio: de 1 a ${MAX_RECURRENCE_ALLOCATIONS} linhas.`);
  const allocations = input.allocations.map((allocation) => {
    if (!allocation || !isRecurrenceUuid(allocation.categoryId)) throw invalid('Rateio: categoria inválida.');
    if (allocation.costCenterId !== undefined && allocation.costCenterId !== null && !isRecurrenceUuid(allocation.costCenterId)) throw invalid('Rateio: centro de custo inválido.');
    if (typeof allocation.amountCents !== 'number' || !Number.isSafeInteger(allocation.amountCents) || allocation.amountCents <= 0) {
      throw invalid('Rateio: valor em centavos inteiros maior que zero.');
    }
    return { categoryId: allocation.categoryId, costCenterId: allocation.costCenterId ?? null, amountCents: allocation.amountCents };
  });
  const bp = (value: number | null | undefined, label: string) => {
    if (value === undefined || value === null) return null;
    if (!Number.isInteger(value) || value < 0 || value > MAX_BP) throw invalid(`${label}: de 0 a 1000 pontos-base (10 %).`);
    return value;
  };
  if (input.documentNumber !== undefined && input.documentNumber !== null && !isText(input.documentNumber, 60)) throw invalid('Número do documento: até 60 caracteres.');
  if (input.notes !== undefined && input.notes !== null && (typeof input.notes !== 'string' || input.notes.length > 4000)) throw invalid('Observação: até 4000 caracteres.');
  if (input.expectedBankAccountId !== undefined && input.expectedBankAccountId !== null && !isRecurrenceUuid(input.expectedBankAccountId)) throw invalid('Conta: identificador inválido.');
  if (input.paymentMethod !== undefined && input.paymentMethod !== null && !(FINANCE_PAYMENT_METHODS as readonly string[]).includes(input.paymentMethod)) {
    throw invalid('Forma de pagamento: valor fora da lista.');
  }
  const template = normalizeTemplate({
    allocations,
    documentNumber: input.documentNumber ?? null,
    notes: input.notes === undefined || input.notes === null || input.notes.trim() === '' ? null : input.notes,
    fineBp: bp(input.fineBp, 'Multa'),
    interestMonthlyBp: bp(input.interestMonthlyBp, 'Juros ao mês'),
    expectedBankAccountId: input.expectedBankAccountId ?? null,
    paymentMethod: input.paymentMethod ?? null,
  });
  try {
    if (!Number.isSafeInteger(sumCents(template.allocations.map((allocation) => allocation.amountCents)))) throw invalid('Rateio: total grande demais.');
  } catch (error) {
    if (error instanceof FinanceRecurrenceError) throw error;
    throw invalid('Rateio: total grande demais.');
  }
  return template;
}

function generateDaysBeforeOf(value: number | undefined): number {
  if (value === undefined) return DEFAULT_GENERATE_DAYS_BEFORE;
  if (!Number.isInteger(value) || value < 0 || value > MAX_GENERATE_DAYS_BEFORE) throw invalid(`Gerar antes do vencimento: de 0 a ${MAX_GENERATE_DAYS_BEFORE} dias.`);
  return value;
}

function cleanEnd(end: RecurrenceEnd | undefined): RecurrenceEnd {
  if (!end || typeof end !== 'object') throw invalid('Fim: sem fim, até uma data ou N vezes.');
  if (end.mode === 'ate_data') return { mode: 'ate_data', date: end.date };
  if (end.mode === 'n_vezes') return { mode: 'n_vezes', count: end.count };
  if (end.mode === 'sem_fim') return { mode: 'sem_fim' };
  throw invalid('Fim: sem fim, até uma data ou N vezes.');
}

type NormalizedRule = Omit<NewRecurrence, 'id' | 'nextDate' | 'status' | 'ownerId' | 'idempotencyKey' | 'createdBy'>;

function normalizeCreate(input: RecurrenceCreateInput, today: string): NormalizedRule {
  if (!input || typeof input !== 'object') throw invalid('Envie os dados da recorrência.');
  if (!(FINANCE_DIRECTIONS as readonly string[]).includes(input.direction)) throw invalid('Direção: a receber ou a pagar.');
  if (!isText(input.description, 300)) throw invalid('Descrição: informe um texto de até 300 caracteres.');
  if (input.partyId !== undefined && input.partyId !== null && !isRecurrenceUuid(input.partyId)) throw invalid('Pessoa: identificador inválido.');
  const calendar: RecurrenceCalendar = { frequency: input.frequency, dayOfMonth: input.dayOfMonth ?? null, startDate: input.startDate, end: cleanEnd(input.end) };
  validateCalendar(calendar);
  if (input.startDate < shiftDays(today, -MAX_START_BACK_DAYS) || input.startDate > shiftDays(today, MAX_START_AHEAD_DAYS)) {
    throw invalid('Início: até 1 ano para trás e até 5 anos para a frente.');
  }
  return {
    direction: input.direction,
    partyId: input.partyId ? input.partyId.toLowerCase() : null,
    description: input.description.trim(),
    template: normalizeTemplateInput(input.template),
    ...calendar,
    generateDaysBefore: generateDaysBeforeOf(input.generateDaysBefore),
  };
}

function requireKey(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length < 8 || value.length > 200) throw invalid('Chave de idempotência: use de 8 a 200 caracteres.');
  return value.trim();
}

/** Comparação estável da regra (replay da chave): mesma regra → mesmo texto. */
function ruleFingerprint(rule: Pick<RecurrenceRow, 'direction' | 'partyId' | 'description' | 'template' | 'frequency' | 'dayOfMonth' | 'startDate' | 'end' | 'generateDaysBefore'>): string {
  return JSON.stringify([rule.direction, rule.partyId, rule.description, normalizeTemplate(rule.template), rule.frequency, rule.dayOfMonth, rule.startDate,
    rule.end.mode, rule.end.mode === 'ate_data' ? rule.end.date : null, rule.end.mode === 'n_vezes' ? rule.end.count : null, rule.generateDaysBefore]);
}

/* ------------------------------------------------------------------------------------------------
 * Vista
 * ---------------------------------------------------------------------------------------------- */

export type RecurrenceView = Omit<RecurrenceRow, 'idempotencyKey'> & { totalCents: number; upcoming: string[] };
export type RecurrenceDetail = RecurrenceView & { runs: RecurrenceRunRow[] };

const totalOf = (template: RecurrenceTemplate) => sumCents(template.allocations.map((allocation) => allocation.amountCents));

function view(row: RecurrenceRow): RecurrenceView {
  const { idempotencyKey: _key, ...rest } = row;
  const upcoming = row.status === 'encerrada' || row.nextDate === null ? [] : recurrenceUpcoming(row, row.generatedCount + row.skippedCount);
  return { ...rest, totalCents: totalOf(row.template), upcoming };
}

/** FIX-REV-E: 409 de quem salva sobre uma recorrência que já andou (o robô que gera os títulos também a muda). Só depois do acesso. */
function recurrenceChanged(row: RecurrenceRow, actorId: string): FinanceRecurrenceError {
  const amountCents = totalOf(row.template);
  const { changedBy, who } = whoChanged(row.updatedBy ?? undefined, actorId, { feminine: true, robot: { actor: RECURRENCE_SYSTEM_ACTOR, code: 'geracao_automatica', name: 'a geração automática dos títulos' } });
  return new FinanceRecurrenceError('RECURRENCE_CHANGED',
    `Esta recorrência mudou depois que você abriu a tela (${who}). Agora cada lançamento vale ${formatBRL(amountCents)}. ${NOTHING_SAVED}`,
    { changedBy, current: { version: row.version, amountCents, status: row.status } });
}

function auditState(row: RecurrenceRow): Record<string, unknown> {
  return {
    direction: row.direction, partyId: row.partyId, description: row.description, frequency: row.frequency, dayOfMonth: row.dayOfMonth,
    startDate: row.startDate, end: row.end, generateDaysBefore: row.generateDaysBefore, status: row.status, nextDate: row.nextDate,
    generatedCount: row.generatedCount, skippedCount: row.skippedCount, totalCents: totalOf(row.template),
    allocations: row.template.allocations, expectedBankAccountId: row.template.expectedBankAccountId,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Backend (Postgres e memória)
 * ---------------------------------------------------------------------------------------------- */

export interface RecurrencesBackend<Tx = unknown> {
  readonly repository: RecurrencesRepository<Tx>;
  readonly ledger: FinanceLedgerRepository<Tx>;
  readonly setup: FinanceSetupRepository<Tx>;
  readonly parties: FinancePartyReader<Tx>;
  /** Transação na empresa (RLS); erro dentro desfaz tudo. */
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Ponto de salvamento dentro da transação. */
  savepoint<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** F3-AE: log de eventos contábeis do título gerado (padrão: Postgres na transação do banco, memória no app de teste). */
  events?: AccountingEventSink<Tx>;
}

export function postgresRecurrencesBackend(database: DatabaseService): RecurrencesBackend<DatabaseTransaction> {
  return {
    repository: new DrizzleRecurrencesRepository(),
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    parties: new PostgresFinancePartyReader(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    savepoint: (tx, work) => tx.transaction(work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryRecurrencesBackend = RecurrencesBackend<unknown> & { readonly repository: InMemoryRecurrencesRepository };

/**
 * Memória: transações uma por vez (fila) e, se o trabalho falha, a recorrência e as ocorrências voltam ao
 * que eram (o razão em memória não volta: a prova de "nada fica" é a integração no Postgres).
 */
export function inMemoryRecurrencesBackend(options: { setup: FinanceSetupRepository<unknown>; ledger: FinanceLedgerRepository<unknown>;
  parties: FinancePartyReader<unknown>; now?: () => Date }): InMemoryRecurrencesBackend {
  const repository = new InMemoryRecurrencesRepository(options.now);
  let queue: Promise<unknown> = Promise.resolve();
  return {
    repository,
    ledger: options.ledger,
    setup: options.setup,
    parties: options.parties,
    transaction: <T>(_scope: FinanceScope, work: (tx: unknown) => Promise<T>): Promise<T> => {
      const run = queue.then(async () => {
        const snapshot = repository.snapshot();
        try {
          return await work(undefined);
        } catch (error) {
          repository.restore(snapshot);
          throw error;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    savepoint: (tx, work) => work(tx),
    auditTransaction: () => undefined,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export type RecurrenceAuditWriter = (event: AuditEvent | Omit<AuditEvent, 'scope'>, transaction: DatabaseTransaction | undefined) => Promise<void>;

/** Contexto da requisição: empresa, ator, perfil e o gravador da trilha preso a ela. */
export interface RecurrenceContext {
  scope: FinanceScope;
  actorId: string;
  access: EffectiveAccess;
  audit: RecurrenceAuditWriter;
}

/** Trilha do worker (sem requisição): o job acrescenta empresa, `actorKind: 'system'` e o ator do sistema. */
export type RecurrenceSystemAudit = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export type RecurrenceGenerationReport = { processed: number; failed: number; errors: string[] };

/** Recorrências por rodada e ocorrências em atraso por recorrência (o resto fica para a próxima rodada). */
export const MAX_DUE_PER_RUN = 200;
/** Com itens retidos (assinatura), a lista vai mais longe: os retidos não podem ocupar a vez dos outros. */
const MAX_DUE_WHILE_HOLDING = 5_000;
export const MAX_CATCH_UP_PER_RECURRENCE = 24;

export class RecurrencesService<Tx = unknown> {
  private readonly now: () => Date;
  /** F3-AE: onde o título gerado pela recorrência grava o evento contábil. */
  readonly accountingEvents: AccountingEventSink<Tx>;

  constructor(private readonly deps: { backend: RecurrencesBackend<Tx>; now?: () => Date }) {
    this.now = deps.now ?? (() => new Date());
    this.accountingEvents = deps.backend.events ?? new AutoAccountingEventSink(this.now);
  }

  private get backend(): RecurrencesBackend<Tx> {
    return this.deps.backend;
  }

  /** F3-FUSO: "hoje" da empresa (fuso de `public.companies.timezone`). */
  private async today(scope: FinanceScope): Promise<string> {
    return businessToday(this.now(), await this.backend.transaction(scope, (tx) => businessTimeZoneOf(this.backend.setup, tx, scope)));
  }

  /* ------------------------------------------- leitura ---------------------------------------- */

  async list(context: RecurrenceContext, filter: { direction?: FinanceDirection; status?: RecurrenceStatus } = {}): Promise<{ items: RecurrenceView[]; partial: boolean }> {
    const directions = filter.direction ? [filter.direction] : (['receber', 'pagar'] as const);
    const visible = directions
      .map((direction) => ({ direction, visibility: titleVisibilityFor(context.actorId, context.access, direction, 'view') }))
      .filter((item): item is { direction: FinanceDirection; visibility: TitleVisibility } => item.visibility !== null);
    if (filter.direction && visible.length === 0) throw this.denied('ACCESS_ACTION_DENIED', filter.direction, 'view');
    const rows = await this.backend.transaction(context.scope, (tx) => this.backend.repository.list(tx, context.scope, { ...(filter.status ? { status: filter.status } : {}),
      ...(filter.direction ? { direction: filter.direction } : {}) }));
    const items = rows.filter((row) => {
      const match = visible.find((item) => item.direction === row.direction);
      return match !== undefined && rowVisible(row, match.visibility);
    }).map(view);
    return { items, partial: visible.length < 2 && !filter.direction ? true : visible.some((item) => isRestrictedVisibility(item.visibility)) };
  }

  async get(context: RecurrenceContext, id: string): Promise<RecurrenceDetail> {
    return this.backend.transaction(context.scope, async (tx) => {
      const row = await this.visibleRow(tx, context, id, false);
      const runs = await this.backend.repository.listRuns(tx, context.scope, row.id);
      return { ...view(row), runs };
    });
  }

  /* ------------------------------------------- escrita ---------------------------------------- */

  async create(context: RecurrenceContext, input: RecurrenceCreateInput): Promise<{ recurrence: RecurrenceView; replayed: boolean }> {
    const today = await this.today(context.scope);
    const key = requireKey(input?.idempotencyKey);
    const rule = normalizeCreate(input, today);
    // Perfil ANTES do replay: repetir a chave de outra pessoa não devolve regra fora do escopo.
    this.assertWrite(context, rule.direction, 'create', rule.template);
    const scope = context.scope;
    try {
      return await this.backend.transaction(scope, async (tx) => {
        const existing = await this.backend.repository.findByKey(tx, scope, key);
        if (existing) return { recurrence: this.replay(context, existing, rule), replayed: true };
        await this.checkRefs(tx, context, rule.direction, rule.partyId, rule.template);
        const nextDate = recurrenceOccurrenceDate(rule, 0);
        if (nextDate === null) throw new FinanceRecurrenceError('RECURRENCE_NO_OCCURRENCE');
        const id = recurrenceRuleId(scope, key);
        const row: NewRecurrence = { ...rule, id, nextDate, status: 'ativa', ownerId: context.actorId, idempotencyKey: key, createdBy: context.actorId };
        try {
          await this.backend.savepoint(tx, (inner) => this.backend.repository.insert(inner, scope, row));
        } catch (error) {
          if (!(error instanceof RecurrenceRepositoryError && error.code === 'RECURRENCE_KEY_CONFLICT')) throw error;
          const winner = await this.backend.repository.findByKey(tx, scope, key);
          if (!winner) throw error;
          return { recurrence: this.replay(context, winner, rule), replayed: true };
        }
        const stored = (await this.backend.repository.find(tx, scope, id))!;
        await context.audit({ scope: scopeOf(context.scope), action: 'finance.recurrence.create', resource: 'fin_recurrences', recordId: id,
          summary: `Recorrência ${rule.direction === 'receber' ? 'a receber' : 'a pagar'} criada: ${rule.description}`.slice(0, 500), after: auditState(stored) },
        this.backend.auditTransaction(tx));
        return { recurrence: view(stored), replayed: false };
      });
    } catch (error) {
      throw translate(error);
    }
  }

  /**
   * FIX-REV-E: o modelo do título (valor e rateio) só muda com a versão lida (400 sem ela); nos outros campos ela é conferida se vier.
   * Conferida com a linha TRAVADA: mudou no meio → 409 e nada gravado.
   */
  async update(context: RecurrenceContext, id: string, input: RecurrencePatch & { version?: string }): Promise<RecurrenceView> {
    const { version, ...patch }: RecurrencePatch & { version?: string } = input ?? {};
    if (!input || typeof input !== 'object' || Object.values(patch).every((value) => value === undefined)) throw new FinanceRecurrenceError('RECURRENCE_PATCH_EMPTY');
    const scope = context.scope;
    try {
      return await this.backend.transaction(scope, async (tx) => {
        const before = await this.visibleRow(tx, context, id, true);
        this.assertAction(context, before, 'edit');
        if (before.status === 'encerrada') throw new FinanceRecurrenceError('RECURRENCE_ENDED');
        if (version === undefined && patch.template !== undefined) throw new FinanceRecurrenceError('RECURRENCE_VERSION_REQUIRED', undefined, { fields: ['version'] });
        if (version !== undefined && before.version !== version) throw recurrenceChanged(before, context.actorId);
        if (patch.description !== undefined && !isText(patch.description, 300)) throw invalid('Descrição: informe um texto de até 300 caracteres.');
        if (patch.partyId !== undefined && patch.partyId !== null && !isRecurrenceUuid(patch.partyId)) throw invalid('Pessoa: identificador inválido.');
        const template = patch.template === undefined ? before.template : normalizeTemplateInput(patch.template);
        const calendar: RecurrenceCalendar = {
          frequency: before.frequency, startDate: before.startDate,
          dayOfMonth: patch.dayOfMonth === undefined ? before.dayOfMonth : patch.dayOfMonth,
          end: patch.end === undefined ? before.end : cleanEnd(patch.end),
        };
        validateCalendar(calendar);
        const generateDaysBefore = patch.generateDaysBefore === undefined ? before.generateDaysBefore : generateDaysBeforeOf(patch.generateDaysBefore);
        const partyId = patch.partyId === undefined ? before.partyId : (patch.partyId === null ? null : patch.partyId.toLowerCase());
        const consumed = before.generatedCount + before.skippedCount;
        if (calendar.end.mode === 'n_vezes' && calendar.end.count < consumed) {
          throw invalid(`Fim: ${consumed} ocorrência(s) já passaram; use ${consumed} vezes ou mais (com ${consumed}, a recorrência se encerra).`);
        }
        if (patch.template !== undefined) this.assertWrite(context, before.direction, 'edit', template);
        if (patch.template !== undefined || (patch.partyId !== undefined && partyId !== before.partyId)) {
          await this.checkRefs(tx, context, before.direction, partyId, template, partyId === before.partyId);
        }
        const nextDate = recurrenceOccurrenceDate(calendar, consumed);
        const status: RecurrenceStatus = nextDate === null ? 'encerrada' : before.status;
        const changes: RecurrenceRowPatch = {
          ...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
          ...(patch.partyId !== undefined ? { partyId } : {}),
          ...(patch.template !== undefined ? { template } : {}),
          ...(patch.dayOfMonth !== undefined ? { dayOfMonth: calendar.dayOfMonth } : {}),
          ...(patch.end !== undefined ? { end: calendar.end } : {}),
          ...(patch.generateDaysBefore !== undefined ? { generateDaysBefore } : {}),
          nextDate,
          status,
          updatedBy: context.actorId,
        };
        await this.backend.repository.update(tx, scope, before.id, changes);
        const after = (await this.backend.repository.find(tx, scope, before.id))!;
        await context.audit({ scope: scopeOf(context.scope), action: 'finance.recurrence.update', resource: 'fin_recurrences', recordId: before.id,
          summary: `Recorrência alterada: ${after.description}`.slice(0, 500), before: auditState(before), after: auditState(after) }, this.backend.auditTransaction(tx));
        return view(after);
      });
    } catch (error) {
      throw translate(error);
    }
  }

  pause(context: RecurrenceContext, id: string, input: { reason?: string }): Promise<RecurrenceView> {
    return this.changeStatus(context, id, 'pause', input);
  }

  resume(context: RecurrenceContext, id: string, input: { reason?: string }): Promise<RecurrenceView> {
    return this.changeStatus(context, id, 'resume', input);
  }

  end(context: RecurrenceContext, id: string, input: { reason?: string }): Promise<RecurrenceView> {
    return this.changeStatus(context, id, 'end', input);
  }

  private async changeStatus(context: RecurrenceContext, id: string, action: 'pause' | 'resume' | 'end', input: { reason?: string }): Promise<RecurrenceView> {
    const reason = input?.reason;
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) throw invalid('Motivo: até 500 caracteres.');
    const today = await this.today(context.scope);
    const scope = context.scope;
    try {
      return await this.backend.transaction(scope, async (tx) => {
        const before = await this.visibleRow(tx, context, id, true);
        this.assertAction(context, before, 'edit');
        if (before.status === 'encerrada') throw new FinanceRecurrenceError('RECURRENCE_ENDED');
        let changes: RecurrenceRowPatch;
        if (action === 'pause') {
          if (before.status !== 'ativa') throw new FinanceRecurrenceError('RECURRENCE_STATUS_INVALID');
          changes = { status: 'pausada', updatedBy: context.actorId };
        } else if (action === 'resume') {
          if (before.status !== 'pausada') throw new FinanceRecurrenceError('RECURRENCE_STATUS_INVALID');
          // Pula o que venceu enquanto estava parada (não gera títulos atrasados em lote).
          let skipped = before.skippedCount;
          let next = recurrenceOccurrenceDate(before, before.generatedCount + skipped);
          while (next !== null && next < today) {
            skipped += 1;
            next = recurrenceOccurrenceDate(before, before.generatedCount + skipped);
          }
          changes = { status: next === null ? 'encerrada' : 'ativa', skippedCount: skipped, nextDate: next, updatedBy: context.actorId };
        } else {
          changes = { status: 'encerrada', nextDate: null, updatedBy: context.actorId };
        }
        await this.backend.repository.update(tx, scope, before.id, changes);
        const after = (await this.backend.repository.find(tx, scope, before.id))!;
        const label = action === 'pause' ? 'pausada' : action === 'resume' ? 'retomada' : 'encerrada';
        await context.audit({ scope: scopeOf(context.scope), action: `finance.recurrence.${action}`, resource: 'fin_recurrences', recordId: before.id,
          summary: `Recorrência ${label}: ${after.description}${reason ? ` (${reason})` : ''}`.slice(0, 500),
          before: { status: before.status, nextDate: before.nextDate, skippedCount: before.skippedCount },
          after: { status: after.status, nextDate: after.nextDate, skippedCount: after.skippedCount, ...(reason ? { reason } : {}) } }, this.backend.auditTransaction(tx));
        return view(after);
      });
    } catch (error) {
      throw translate(error);
    }
  }

  /* ------------------------------------------- geração (worker) ------------------------------- */

  /**
   * Gera os títulos vencidos da empresa. Cada recorrência numa transação própria (falha de uma não para as
   * outras); `checkpoint` (lease do worker) entre elas — lease perdido para a rodada.
   */
  async generateDue(scope: FinanceScope, options: { now: Date; timeZone?: string; audit: RecurrenceSystemAudit; checkpoint?: () => Promise<void>; limit?: number;
    /** Sem assinatura do DZ23 nada novo é gerado (billing/generation-gate). Sem ela: gera normal. */
    generation?: GenerationGate | undefined }): Promise<RecurrenceGenerationReport> {
    // F3-FUSO: o fuso da rodada (worker) ou o da empresa lido no banco; padrão America/Sao_Paulo.
    const timeZone = options.timeZone ?? await this.backend.transaction(scope, (tx) => businessTimeZoneOf(this.backend.setup, tx, scope));
    const today = businessToday(options.now, timeZone);
    const generation = await options.generation?.begin(scope, { now: options.now, today });
    const limit = options.limit ?? (generation?.holding ? MAX_DUE_WHILE_HOLDING : MAX_DUE_PER_RUN);
    const ids = await this.backend.transaction(scope, (tx) => this.backend.repository.listDueIds(tx, scope, today, limit));
    const report: RecurrenceGenerationReport = { processed: 0, failed: 0, errors: [] };
    for (const id of ids) {
      if (options.checkpoint) await options.checkpoint();
      try {
        report.processed += await this.backend.transaction(scope, (tx) => this.generateFor(tx, scope, id, today, options, generation));
      } catch (error) {
        report.failed += 1;
        report.errors.push(errorCode(error));
      }
    }
    return report;
  }

  private async generateFor(tx: Tx, scope: FinanceScope, id: string, today: string, options: { now: Date; audit: RecurrenceSystemAudit }, generation?: GenerationRun): Promise<number> {
    const repository = this.backend.repository;
    const row = await repository.find(tx, scope, id, { lock: true });
    if (!row || row.status !== 'ativa') return 0;
    if (row.nextDate !== null && generation?.blocks({ kind: 'recorrencia', id: row.id, generationDate: shiftDays(row.nextDate, -row.generateDaysBefore), createdAt: row.createdAt })) return 0;
    const auditTx = this.backend.auditTransaction(tx);
    const ledger = new FinanceLedgerService<Tx>({
      ledger: this.backend.ledger,
      setup: this.backend.setup,
      parties: this.backend.parties,
      savepoint: (inner, work) => this.backend.savepoint(inner, work),
      audit: (event, inner) => options.audit(event, this.backend.auditTransaction(inner)),
      events: this.accountingEvents,
      now: () => options.now,
    });
    const totalCents = totalOf(row.template);
    let generated = row.generatedCount;
    let next = row.nextDate;
    let count = 0;
    while (next !== null && count < MAX_CATCH_UP_PER_RECURRENCE && shiftDays(next, -row.generateDaysBefore) <= today) {
      const occurrence = generated + row.skippedCount + 1;
      const documentId = recurrenceDocumentId(scope, row.id, occurrence);
      // 1º a ocorrência (única por recorrência), 2º o título: falhou o título, a transação volta inteira.
      await repository.insertRun(tx, scope, { recurrenceId: row.id, occurrence, competence: competenceOf(next), dueDate: next, documentId, createdBy: RECURRENCE_SYSTEM_ACTOR });
      const document = await ledger.createDocument(tx, SYSTEM_FINANCE_ACTOR, scope, documentInput(row, next, occurrence, totalCents));
      if (document.document.id !== documentId) throw Object.assign(new Error('RECURRENCE_DOCUMENT_ID_MISMATCH'), { code: 'RECURRENCE_DOCUMENT_ID_MISMATCH' });
      await options.audit({ scope: scopeOf(scope), action: 'finance.recurrence.generate', resource: 'fin_recurrences', recordId: row.id,
        summary: `Recorrência lançou o título de ${next}: ${row.description}`.slice(0, 500),
        after: { occurrence, dueDate: next, competence: competenceOf(next), documentId, totalCents } }, auditTx);
      generated += 1;
      count += 1;
      next = recurrenceOccurrenceDate(row, generated + row.skippedCount);
    }
    if (count === 0) return 0;
    await repository.update(tx, scope, row.id, { generatedCount: generated, nextDate: next, ...(next === null ? { status: 'encerrada' as const } : {}),
      updatedBy: RECURRENCE_SYSTEM_ACTOR });
    return count;
  }

  /* ------------------------------------------- internos --------------------------------------- */

  private denied(code: 'ACCESS_ACTION_DENIED' | 'ACCESS_OWN_ONLY', direction: FinanceDirection, action: AccessAction): AccessDeniedError {
    return new AccessDeniedError(code, accessDeniedMessage(code, { resource: titleResourceOf(direction), action }));
  }

  /** Ação na direção (403) e rateio/conta no escopo do perfil para essa ação (403 FINANCE_SCOPE_DENIED). */
  private assertWrite(context: RecurrenceContext, direction: FinanceDirection, action: AccessAction, template: RecurrenceTemplate): void {
    const visibility = titleVisibilityFor(context.actorId, context.access, direction, action);
    if (visibility === null) throw this.denied('ACCESS_ACTION_DENIED', direction, action);
    if (!allocationsVisible(template.allocations, visibility)
      || (template.expectedBankAccountId !== null && !isAccountVisible(template.expectedBankAccountId, visibility))) {
      throw new FinanceServiceError('FINANCE_SCOPE_DENIED');
    }
  }

  /** Ação sobre uma regra visível: sem a ação → 403; "só os seus" de outro dono → 403 ACCESS_OWN_ONLY. */
  private assertAction(context: RecurrenceContext, row: RecurrenceRow, action: AccessAction): void {
    const decision = decideTitleAction(context.actorId, context.access, row.direction, action, { ownerId: row.ownerId });
    if (!decision.allowed) throw this.denied(decision.code, row.direction, action);
    this.assertWrite(context, row.direction, action, row.template);
  }

  /** Regra que o perfil enxerga (fora → 404, como inexistente). */
  private async visibleRow(tx: Tx, context: RecurrenceContext, id: string, lock: boolean): Promise<RecurrenceRow> {
    if (!isRecurrenceUuid(id)) throw new FinanceRecurrenceError('RECURRENCE_NOT_FOUND');
    const row = await this.backend.repository.find(tx, context.scope, id, { lock });
    const visibility = row ? titleVisibilityFor(context.actorId, context.access, row.direction, 'view') : null;
    if (!row || visibility === null || !rowVisible(row, visibility)) throw new FinanceRecurrenceError('RECURRENCE_NOT_FOUND');
    return row;
  }

  private replay(context: RecurrenceContext, stored: RecurrenceRow, rule: NormalizedRule): RecurrenceView {
    const visibility = titleVisibilityFor(context.actorId, context.access, stored.direction, 'view');
    const same = ruleFingerprint(stored) === ruleFingerprint(rule) && visibility !== null && rowVisible(stored, visibility);
    if (!same) throw new FinanceServiceError('IDEMPOTENCY_KEY_REUSED');
    return view(stored);
  }

  /** Categorias (existentes, ativas e do tipo da direção), centros e conta ativos e pessoa desta empresa. */
  private async checkRefs(tx: Tx, context: RecurrenceContext, direction: FinanceDirection, partyId: string | null, template: RecurrenceTemplate, sameParty = false): Promise<void> {
    const { scope } = context;
    const kind = direction === 'receber' ? 'receita' : 'despesa';
    const categories = new Map((await this.backend.setup.listCategories(tx, scope)).map((category) => [category.id.toLowerCase(), category]));
    for (const allocation of template.allocations) {
      const category = categories.get(allocation.categoryId);
      if (!category || !category.active || category.kind !== kind) throw new FinanceRecurrenceError('RECURRENCE_REF_INVALID');
    }
    if (template.allocations.some((allocation) => allocation.costCenterId !== null)) {
      const centers = new Map((await this.backend.setup.listCostCenters(tx, scope)).map((center) => [center.id.toLowerCase(), center]));
      for (const allocation of template.allocations) {
        if (allocation.costCenterId !== null && !centers.get(allocation.costCenterId)?.active) throw new FinanceRecurrenceError('RECURRENCE_REF_INVALID');
      }
    }
    if (template.expectedBankAccountId !== null) {
      const account = (await this.backend.setup.listBankAccounts(tx, scope)).find((item) => item.id.toLowerCase() === template.expectedBankAccountId);
      if (!account?.active) throw new FinanceRecurrenceError('RECURRENCE_REF_INVALID');
    }
    if (partyId !== null) {
      const party = await this.backend.parties.find(tx, scope, partyId);
      if (!party || !(sameParty || partyReach(context.actorId, context.access, scope)(party))) throw new FinanceRecurrenceError('RECURRENCE_REF_INVALID');
      const consumer = party.kind === 'pf' || party.documentKind === 'cpf';
      if (direction === 'receber' && consumer && template.fineBp !== null && template.fineBp > MAX_CONSUMER_FINE_BP) {
        throw new FinanceServiceError('FINANCE_CONSUMER_FINE_LIMIT');
      }
    }
  }
}

/** Regra visível: dono em "só os seus", todo o rateio no escopo de centro e conta esperada no escopo. */
function rowVisible(row: RecurrenceRow, visibility: TitleVisibility): boolean {
  if (visibility.ownerId !== undefined && row.ownerId !== visibility.ownerId) return false;
  if (!allocationsVisible(row.template.allocations, visibility)) return false;
  return row.template.expectedBankAccountId === null || isAccountVisible(row.template.expectedBankAccountId, visibility);
}

/** Título da ocorrência: uma parcela com o total do rateio, vencimento e competência na data da ocorrência. */
function documentInput(row: RecurrenceRow, dueDate: string, occurrence: number, totalCents: number): CreateDocumentInput {
  const template = row.template;
  return {
    direction: row.direction,
    ...(row.partyId ? { partyId: row.partyId } : {}),
    description: row.description,
    ...(template.documentNumber ? { documentNumber: template.documentNumber } : {}),
    competenceDate: dueDate,
    origin: 'recorrencia',
    originRef: `${row.id}:${occurrence}`,
    ownerId: row.ownerId,
    allocations: template.allocations.map((allocation) => ({ categoryId: allocation.categoryId, ...(allocation.costCenterId ? { costCenterId: allocation.costCenterId } : {}),
      amountCents: allocation.amountCents })),
    installments: [{ dueDate, amountCents: totalCents }],
    ...(template.fineBp !== null ? { fineBp: template.fineBp } : {}),
    ...(template.interestMonthlyBp !== null ? { interestMonthlyBp: template.interestMonthlyBp } : {}),
    ...(template.expectedBankAccountId ? { expectedBankAccountId: template.expectedBankAccountId } : {}),
    ...(template.paymentMethod ? { paymentMethod: template.paymentMethod } : {}),
    ...(template.notes ? { notes: template.notes } : {}),
    idempotencyKey: recurrenceDocumentKey(row.id, occurrence),
  };
}

/** Empresa do evento na trilha (decidida pelo servidor; a mesma da transação). */
function scopeOf(scope: FinanceScope): FinanceScope {
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

/** Só o código (o relatório do worker não leva mensagem de banco, nome nem valor). */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_:.-]{1,80}$/u.test(code) ? code : 'RECURRENCE_GENERATION_FAILED';
}
