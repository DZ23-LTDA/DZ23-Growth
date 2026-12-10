import { FINANCE_DIRECTIONS } from '../../../../shared/src/finance.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';

import type { FinanceDirection } from '../../../../shared/src/finance.js';
import type { TitleVisibility } from '../ledger/ledger.types.js';
import type { BankAccountKind } from '../setup/setup.schema.js';

/**
 * F3-B6: saldos e fluxo de caixa (diário e mensal, previsto × realizado). Tudo sai do razão
 * (`fin_ledger_entries`, base `caixa`) e das parcelas (`fin_installments`) — nunca de JSON — em centavos
 * inteiros; datas `AAAA-MM-DD` (o dia de São Paulo, `businessToday`).
 */
export type { BankAccountKind, FinanceDirection };

export const CASH_FLOW_GRANULARITIES = ['dia', 'mes'] as const;
export type CashFlowGranularity = (typeof CASH_FLOW_GRANULARITIES)[number];

/** Até 400 dias no diário e 36 meses no mensal (422 `CASH_FLOW_RANGE_TOO_LARGE`). */
export const MAX_CASH_FLOW_DAYS = 400;
export const MAX_CASH_FLOW_MONTHS = 36;
/** Filtro de contas: até 100 ids. */
export const MAX_CASH_FLOW_ACCOUNTS = 100;

export interface BalanceRow {
  bankAccountId: string;
  name: string;
  kind: BankAccountKind;
  /** Saldo inicial da conta + Σ das linhas de caixa visíveis até a data (inclusive). */
  balanceCents: number;
  asOf: string;
  /** Data (`AAAA-MM-DD`) da última linha de caixa visível até a data, ou `null`. */
  lastEntryAt: string | null;
}

export interface BalancesResult {
  accounts: BalanceRow[];
  totalCents: number;
  partial: boolean;
}

export interface CashFlowRow {
  /** `AAAA-MM-DD` (diário) ou `AAAA-MM` (mensal). */
  period: string;
  openingCents: number;
  realizedInCents: number;
  realizedOutCents: number;
  plannedInCents: number;
  plannedOutCents: number;
  closingRealizedCents: number;
  closingProjectedCents: number;
}

export interface CashFlowReport {
  granularity: CashFlowGranularity;
  from: string;
  to: string;
  rows: CashFlowRow[];
  overdue: { inCents: number; outCents: number };
  partial: boolean;
  ledgerCheck: { ledgerCashCents: number; differenceCents: number };
}

export interface CashFlowInput {
  /** Diário: `AAAA-MM-DD`; mensal: `AAAA-MM` ou `AAAA-MM-DD` (vira o mês inteiro). */
  from: string;
  to: string;
  granularity: CashFlowGranularity;
  /** Só estas contas (cada uma precisa estar no escopo; fora → 404 `CASH_FLOW_ACCOUNT_NOT_FOUND`). */
  bankAccountIds?: readonly string[];
}

/** O que a pessoa vê de uma direção: tudo, ou só as parcelas de um dono ("só os seus"). */
export type DirectionVisibility = { ownerId?: string };

/**
 * Visibilidade do fluxo: a visão de títulos da B5 (`TitleVisibility`: contas, centros e dono) por
 * direção. Direção ausente = a pessoa não vê aquela direção: entradas (ou saídas) dela zeradas e
 * `partial: true`. Regras (falha fechada):
 *  - conta fora do escopo: some do saldo, do realizado e da conferência; parcela com conta esperada
 *    fora some do previsto (sem conta esperada continua — como na lista da B5);
 *  - centro restrito: linha/parcela de título só entra se TODO o rateio estiver em centros visíveis
 *    (sem centro = fora); linha de transferência entra (conta bancária não tem centro de custo);
 *  - dono: só linhas e parcelas cuja parcela é desse dono.
 */
export type CashFlowVisibility = {
  bankAccountIds: readonly string[] | 'all';
  costCenterIds: readonly string[] | 'all';
  directions: Partial<Record<FinanceDirection, DirectionVisibility>>;
};

const lower = (value: string) => value.toLowerCase();
const lowerList = (ids: readonly string[] | 'all'): readonly string[] | 'all' => (ids === 'all' ? 'all' : [...new Set(ids.map(lower))]);

/** Visão de títulos da B5 (uma para as duas direções) + as direções que a pessoa vê. */
export function cashFlowVisibility(title: TitleVisibility, directions: readonly FinanceDirection[]): CashFlowVisibility {
  const each: DirectionVisibility = title.ownerId === undefined ? {} : { ownerId: title.ownerId };
  const visible: CashFlowVisibility['directions'] = {};
  for (const direction of FINANCE_DIRECTIONS) if (directions.includes(direction)) visible[direction] = { ...each };
  return { bankAccountIds: lowerList(title.bankAccountIds), costCenterIds: lowerList(title.costCenterIds), directions: visible };
}

/** Visibilidade normalizada (ids minúsculos, direções conhecidas, dono não vazio). */
export function normalizeVisibility(visibility: CashFlowVisibility): CashFlowVisibility {
  const directions: CashFlowVisibility['directions'] = {};
  for (const direction of FINANCE_DIRECTIONS) {
    const entry = visibility.directions?.[direction];
    if (!entry) continue;
    if (entry.ownerId !== undefined && (typeof entry.ownerId !== 'string' || entry.ownerId.length === 0)) {
      throw new CashFlowError('CASH_FLOW_INVALID', 'Visibilidade: dono inválido.');
    }
    directions[direction] = entry.ownerId === undefined ? {} : { ownerId: entry.ownerId };
  }
  const list = (ids: unknown): readonly string[] | 'all' => {
    if (ids === 'all') return 'all';
    // Escopo malformado → nada visível (falha fechada).
    if (!Array.isArray(ids)) return [];
    return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0).map(lower))];
  };
  return { bankAccountIds: list(visibility.bankAccountIds), costCenterIds: list(visibility.costCenterIds), directions };
}

/** A visão esconde alguma coisa além do que a pessoa escolheu filtrar? (contas fora conferidas à parte) */
export function visibilityIsRestricted(visibility: CashFlowVisibility): boolean {
  if (visibility.costCenterIds !== 'all') return true;
  return FINANCE_DIRECTIONS.some((direction) => {
    const entry = visibility.directions[direction];
    return !entry || entry.ownerId !== undefined;
  });
}

// ---- Erros --------------------------------------------------------------------------------------

export type CashFlowErrorCode = 'CASH_FLOW_INVALID' | 'CASH_FLOW_RANGE_TOO_LARGE' | 'CASH_FLOW_ACCOUNT_NOT_FOUND' | 'CASH_FLOW_NOTHING_VISIBLE';

export const CASH_FLOW_ERRORS: Record<CashFlowErrorCode, { status: number; message: string }> = {
  CASH_FLOW_INVALID: { status: 422, message: 'Período do fluxo de caixa inválido. Use datas válidas (AAAA-MM-DD, ou AAAA-MM no mensal) com o início antes do fim.' },
  CASH_FLOW_RANGE_TOO_LARGE: {
    status: 422,
    message: `Período grande demais: até ${MAX_CASH_FLOW_DAYS} dias no fluxo diário e ${MAX_CASH_FLOW_MONTHS} meses no mensal. Encurte o período ou troque a visão.`,
  },
  CASH_FLOW_ACCOUNT_NOT_FOUND: { status: 404, message: 'Conta bancária não encontrada nesta empresa (ou fora do seu escopo). Atualize a lista de contas e escolha de novo.' },
  CASH_FLOW_NOTHING_VISIBLE: { status: 403, message: 'O seu perfil não vê contas a receber nem a pagar. Peça acesso a quem administra os perfis.' },
};

export class CashFlowError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: CashFlowErrorCode, message?: string) {
    super(message ?? CASH_FLOW_ERRORS[code].message);
    this.name = 'CashFlowError';
    this.statusCode = CASH_FLOW_ERRORS[code].status;
  }
}

// ---- Datas e períodos ---------------------------------------------------------------------------

const MONTH = /^(\d{4})-(\d{2})$/u;

function invalid(message?: string): CashFlowError {
  return new CashFlowError('CASH_FLOW_INVALID', message);
}

export function assertDate(value: unknown, label: string): string {
  if (typeof value !== 'string' || !isValidIsoDate(value)) throw invalid(`${label}: use uma data válida (AAAA-MM-DD).`);
  return value;
}

export function shiftDays(day: string, days: number): string {
  const [year, month, dayOfMonth] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, dayOfMonth + days)).toISOString().slice(0, 10);
}

function lastDayOfMonth(year: number, month: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}

/** `AAAA-MM` (ou o mês de uma data) → primeiro e último dia. */
function monthBounds(value: unknown, label: string): { start: string; end: string; index: number } {
  let year: number;
  let month: number;
  const match = typeof value === 'string' ? MONTH.exec(value) : null;
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    if (month < 1 || month > 12) throw invalid(`${label}: use AAAA-MM com o mês de 01 a 12.`);
  } else {
    const date = assertDate(value, label);
    year = Number(date.slice(0, 4));
    month = Number(date.slice(5, 7));
  }
  const start = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
  return { start, end: lastDayOfMonth(year, month), index: year * 12 + (month - 1) };
}

const dayNumber = (day: string) => Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) / 86_400_000;

/** Confere o intervalo e devolve o primeiro e o último dia (no mensal, os meses inteiros). */
export function normalizeCashFlowRange(input: Pick<CashFlowInput, 'from' | 'to' | 'granularity'>): { from: string; to: string } {
  if (!(CASH_FLOW_GRANULARITIES as readonly unknown[]).includes(input.granularity)) throw invalid('Visão: use dia ou mes.');
  if (input.granularity === 'dia') {
    const from = assertDate(input.from, 'Início');
    const to = assertDate(input.to, 'Fim');
    if (from > to) throw invalid('O início do período precisa ser antes do fim.');
    if (dayNumber(to) - dayNumber(from) + 1 > MAX_CASH_FLOW_DAYS) throw new CashFlowError('CASH_FLOW_RANGE_TOO_LARGE');
    return { from, to };
  }
  const from = monthBounds(input.from, 'Início');
  const to = monthBounds(input.to, 'Fim');
  if (from.index > to.index) throw invalid('O início do período precisa ser antes do fim.');
  if (to.index - from.index + 1 > MAX_CASH_FLOW_MONTHS) throw new CashFlowError('CASH_FLOW_RANGE_TOO_LARGE');
  return { from: from.start, to: to.end };
}

export type CashFlowPeriod = { label: string; start: string; end: string };

/** Os períodos do relatório, em ordem: um por dia ou um por mês (intervalo já normalizado). */
export function cashFlowPeriods(range: { from: string; to: string }, granularity: CashFlowGranularity): CashFlowPeriod[] {
  const periods: CashFlowPeriod[] = [];
  if (granularity === 'dia') {
    for (let day = range.from; day <= range.to; day = shiftDays(day, 1)) periods.push({ label: day, start: day, end: day });
    return periods;
  }
  let year = Number(range.from.slice(0, 4));
  let month = Number(range.from.slice(5, 7));
  for (;;) {
    const start = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
    if (start > range.to) break;
    periods.push({ label: start.slice(0, 7), start, end: lastDayOfMonth(year, month) });
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return periods;
}

/** Centavos de um agregado do banco (texto) ou da memória, conferidos como inteiro seguro. */
export function safeCents(value: string | number | bigint | null | undefined): number {
  const cents = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isSafeInteger(cents)) throw new Error('CASH_FLOW_AMOUNT_OUT_OF_RANGE');
  return cents;
}
