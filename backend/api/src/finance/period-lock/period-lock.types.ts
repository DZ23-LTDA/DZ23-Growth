import { createHash } from 'node:crypto';

import type { FinanceDirection } from '../../../../shared/src/finance.js';
import type { LateFactSubject } from '../ledger/ledger.types.js';

/** R27 DIN-1 (REQ-F8-140): fechar e reabrir o mês no financeiro e as pendências do que chegou depois do fechamento. */
export type PeriodAction = 'fechar' | 'reabrir';

export type PeriodErrorCode =
  | 'FINANCE_PERIOD_INVALID'
  | 'FINANCE_PERIOD_CHANGED'
  | 'FINANCE_PERIOD_BUSY'
  | 'FINANCE_LATE_FACT_NOT_FOUND'
  | 'FINANCE_LATE_FACT_RESOLVED'
  | 'IDEMPOTENCY_KEY_REUSED';

const ERRORS: Record<PeriodErrorCode, { status: number; message: string }> = {
  FINANCE_PERIOD_INVALID: { status: 422, message: 'Escolha um mês que já terminou. Para fechar, depois do último mês fechado; para reabrir, um mês que está fechado.' },
  FINANCE_PERIOD_CHANGED: { status: 409, message: 'Os lançamentos ou o fechamento mudaram depois da prévia. Confira a prévia de novo antes de confirmar.' },
  FINANCE_PERIOD_BUSY: { status: 409, message: 'Há lançamentos sendo gravados agora. Espere alguns segundos e tente de novo.' },
  FINANCE_LATE_FACT_NOT_FOUND: { status: 404, message: 'Pendência não encontrada nesta empresa. Atualize a lista e tente de novo.' },
  FINANCE_LATE_FACT_RESOLVED: { status: 409, message: 'Esta pendência já foi resolvida. Atualize a lista.' },
  IDEMPOTENCY_KEY_REUSED: { status: 422, message: 'Esta chave de idempotência já foi usada com outros dados. Gere uma chave nova.' },
};

export class FinancePeriodError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: PeriodErrorCode, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'FinancePeriodError';
    this.statusCode = ERRORS[code].status;
  }
}

export type PeriodEvent = {
  id: string; action: PeriodAction; fromThrough: string | null; toThrough: string | null; reason: string | null; previewHash: string; idempotencyKey: string;
  createdBy: string; createdAt: string;
};
export type NewPeriodEvent = Omit<PeriodEvent, 'createdAt'>;

/** O que há no intervalo que muda de situação (centavos inteiros; transferência entre contas não é entrada nem saída). */
export type PeriodSummary = { entries: number; cashInCents: number; cashOutCents: number; openLateFacts: number; pendingStatementLines: number };
export type PeriodRange = { after: string | null; through: string };

export type PeriodPreview = { action: PeriodAction; fromThrough: string | null; toThrough: string | null; summary: PeriodSummary; previewHash: string };

export type LateFactStatus = 'aberta' | 'resolvida';
export type LateFact = {
  id: string; kind: string; source: string; subjectKind: LateFactSubject; subjectId: string; documentId: string | null; description: string | null; factDate: string;
  postedOn: string | null; direction: FinanceDirection | null; amountCents: number; ownerId: string; status: LateFactStatus; resolvedBy: string | null;
  resolvedAt: string | null; resolutionNote: string | null; createdAt: string;
};
/** O que o perfil vê em cada direção: tudo, só onde é responsável, ou nada. `other`: sem direção (transferência entre contas). */
export type LateFactView = 'all' | { ownerId: string } | null;
export type LateFactViews = { receber: LateFactView; pagar: LateFactView; other: LateFactView };
export type LateFactFilter = { status: LateFactStatus; page: number; pageSize: number };

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u;
/** Último dia do mês de `day` (AAAA-MM-DD). */
export function monthEnd(day: string): string {
  const [year, month] = day.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

/** As mesmas regras do gatilho do banco, com mensagem antes de gravar. */
export function assertPeriodChange(action: PeriodAction, from: string | null, to: string | null, today: string): void {
  const invalid = () => new FinancePeriodError('FINANCE_PERIOD_INVALID');
  if (to !== null && (!DAY.test(to) || monthEnd(to) !== to)) throw invalid();
  if (action === 'fechar') {
    if (to === null || (from !== null && to <= from) || to >= `${today.slice(0, 7)}-01`) throw invalid();
  } else if (from === null || (to !== null && to >= from)) throw invalid();
}

/** Intervalo que passa a fechado (fechar) ou a aberto (reabrir). */
export function changedRange(action: PeriodAction, from: string | null, to: string | null): PeriodRange {
  return action === 'fechar' ? { after: from, through: to! } : { after: to, through: from! };
}

export function periodPreviewHash(scope: { tenantId: string; companyId: string }, preview: Omit<PeriodPreview, 'previewHash'>): string {
  const { summary } = preview;
  return createHash('sha256').update(JSON.stringify([scope.tenantId, scope.companyId, preview.action, preview.fromThrough, preview.toThrough, summary.entries,
    summary.cashInCents, summary.cashOutCents, summary.openLateFacts, summary.pendingStatementLines])).digest('hex');
}
