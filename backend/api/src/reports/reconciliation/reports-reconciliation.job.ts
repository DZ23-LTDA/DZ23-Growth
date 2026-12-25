/**
 * F6-H1 (REQ-F6-034, REQ-F6-035): rotina `conferencia-relatorios` do `worker:relatorios`, uma vez por dia de negócio de cada
 * empresa, a partir das 05:00 no fuso dela.
 *
 * Para o mês fechado anterior e o mês corrente até ontem, executa cada relatório da biblioteca pelo motor, como sistema (a
 * empresa inteira), e refaz os totais da fonte bruta (`raw-totals.reader.ts`) no MESMO retrato: venda gravada durante a
 * rodada não vira divergência. Também vale como divergência a diferença no bloco de conferência do próprio relatório.
 *
 *   divergência → trilha `reports.reconciliation.divergent` (relatório, período e diferença) e `FinanceJobDegradedError`: a
 *                 falha conta na saúde e a próxima tentativa é no dia seguinte (sem laço apertado);
 *   tudo certo  → trilha `reports.reconciliation.ok`, uma por dia;
 *   incompleta  → relatório com erro ou sem tempo: os outros seguem, nunca vira "ok" e a saúde conta a falha. A trilha
 *                 `reports.reconciliation.incomplete` diz quais ficaram sem conferência (o sino do dono avisa) e a rodada de amanhã
 *                 começa por outro relatório: numa empresa que não cabe no tempo, nenhum fica de fora para sempre (FIX-F6-W6).
 *
 * NUNCA corrige nada: a única escrita é a trilha, depois das leituras. O recurso da trilha não está em nenhuma área de
 * acesso de propósito: o conteúdo (tem custo e resultado) só sai para o dono da empresa. É a fonte do aviso do sino dele.
 */
import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { businessDateIn } from '../../../../shared/src/report-period.js';
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { workerAuditRequest } from '../../scheduler/operations-worker.runtime.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor, reportScopeOf, runReport } from '../engine/index.js';
import { REPORTS_LIBRARY } from '../library/index.js';
import { REPORT_CHECKS, uncoveredReports } from './raw-totals.reader.js';

import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService } from '../../database/index.js';
import type { FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ReportsJob } from '../../scheduler/reports-worker.runtime.js';
import type { AnyLibraryReport, MetricLookup, ReportReadExecutor } from '../engine/index.js';
import type { ReportResult } from '../types.js';
import type { CheckUnit, CheckVariant, RawTotals, ReportCheck } from './raw-totals.reader.js';

export const REPORTS_RECONCILIATION_JOB = 'conferencia-relatorios';
export const REPORTS_RECONCILIATION_EVERY_MS = 86_400_000;
export const REPORTS_RECONCILIATION_NOT_BEFORE_HOUR = 5;
/** Tempo-limite de cada consulta. */
export const REPORTS_RECONCILIATION_STATEMENT_TIMEOUT_MS = 60_000;
/** Tempo-limite da empresa inteira; passou, o que falta fica apontado como não conferido. */
export const REPORTS_RECONCILIATION_BUDGET_MS = 15 * 60_000;
export const REPORTS_RECONCILIATION_ACTOR = 'sistema:conferencia-relatorios';
export const REPORTS_RECONCILIATION_RESOURCE = 'report_reconciliation';
export const REPORTS_RECONCILIATION_OK = 'reports.reconciliation.ok';
export const REPORTS_RECONCILIATION_DIVERGENT = 'reports.reconciliation.divergent';
export const REPORTS_RECONCILIATION_INCOMPLETE = 'reports.reconciliation.incomplete';
/** Falta de tempo ou volume demais: repetir na rodada seguinte (um minuto depois) daria no mesmo; fica para amanhã. */
const TOO_HEAVY = /(?:_TIMEOUT|_TIME_BUDGET|_TOO_LARGE)$/u;

export interface CompanyScope { tenantId: string; companyId: string }

/** O que a trilha do dia já tem (em ordem de gravação). */
export interface TrailEntry { action: string; hash: string | null }

export interface ReconciliationTrail {
  /** Numa transação da empresa: lê o que já foi gravado no dia e grava os eventos que `plan` devolver. */
  append(scope: CompanyScope, businessDate: BusinessDate, plan: (existing: readonly TrailEntry[]) => AuditEvent[]): Promise<number>;
}

export interface ReportsReconciliationRuntime {
  executor: ReportReadExecutor;
  timeZoneOf(scope: CompanyScope): Promise<string>;
  trail: ReconciliationTrail;
  reports?: readonly AnyLibraryReport[];
  checks?: readonly ReportCheck[];
  metricLookup?: MetricLookup;
  statementTimeoutMs?: number;
  budgetMs?: number;
  /** Relógio de duração (ms). */
  elapsedMs?: () => number;
}

export interface DivergentLine {
  /** De onde veio a comparação: a leitura bruta desta rotina ou o bloco de conferência do próprio relatório. */
  check: 'fonte_bruta' | 'bloco_do_relatorio';
  label: string;
  unit: CheckUnit;
  report: number | null;
  source: number | null;
  /** `null` quando só um dos lados tem número. */
  difference: number | null;
  sourceName: string;
}

export interface ReportDivergence {
  reportKey: string;
  title: string;
  variant: string;
  period: Period;
  /** A primeira diferença em dinheiro; `null` se a divergência é só de quantidade, percentual ou dias. */
  differenceCents: number | null;
  lines: DivergentLine[];
}

export interface ReconciliationFailure { reportKey: string; title: string; variant: string; period: Period | null; code: string; cause?: unknown }

export interface ReportsReconciliationReport {
  businessDate: BusinessDate;
  /** Conferências terminadas (relatório × visão × período). */
  checked: number;
  divergences: ReportDivergence[];
  failures: ReconciliationFailure[];
}

/* ------------------------------------------------------------------------------------------------
 * Períodos
 * ---------------------------------------------------------------------------------------------- */

const dateOf = (year: number, month: number, day: number): BusinessDate => new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);

/** Mês fechado anterior e mês corrente até ontem (`wholeMonth`: o mês corrente inteiro). No dia 1, só o mês fechado. */
export function reconciliationPeriods(today: BusinessDate, wholeMonth = false): Period[] {
  const [year, month, day] = today.split('-').map(Number) as [number, number, number];
  const closed = { from: dateOf(year, month - 1, 1), to: dateOf(year, month, 0) };
  if (day === 1) return [closed];
  return [closed, { from: dateOf(year, month, 1), to: wholeMonth ? dateOf(year, month + 1, 0) : dateOf(year, month, day - 1) }];
}

/** As duas metades de um período de vários dias. */
function halves(period: Period): [Period, Period] {
  const from = Date.parse(`${period.from}T00:00:00Z`) / 86_400_000;
  const to = Date.parse(`${period.to}T00:00:00Z`) / 86_400_000;
  const middle = Math.floor((from + to) / 2);
  const text = (days: number) => new Date(days * 86_400_000).toISOString().slice(0, 10);
  return [{ from: period.from, to: text(middle) }, { from: text(middle + 1), to: period.to }];
}

/* ------------------------------------------------------------------------------------------------
 * Comparação
 * ---------------------------------------------------------------------------------------------- */

function compare(check: ReportCheck, variant: CheckVariant, result: ReportResult<unknown>, raw: RawTotals): DivergentLine[] {
  const lines: DivergentLine[] = [];
  for (const total of variant.totals) {
    const report = result.totals[total.total] ?? null;
    const source = raw[total.total] ?? null;
    if (report === source) continue;
    lines.push({ check: 'fonte_bruta', label: total.label, unit: total.unit, report, source, difference: report === null || source === null ? null : report - source, sourceName: total.source });
  }
  for (const line of result.reconciliation) {
    if (line.differenceCents === 0 || check.ignoredLines?.some((ignored) => ignored.label.test(line.label))) continue;
    lines.push({ check: 'bloco_do_relatorio', label: line.label, unit: line.unit ?? 'centavos', report: line.reportCents, source: line.sourceCents, difference: line.differenceCents, sourceName: line.source });
  }
  return lines;
}

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'REPORTS_RECONCILIATION_FAILED';
};

/* ------------------------------------------------------------------------------------------------
 * Trilha
 * ---------------------------------------------------------------------------------------------- */

const br = (date: BusinessDate): string => date.split('-').reverse().join('/');

function baseEvent(scope: CompanyScope, businessDate: BusinessDate): Pick<AuditEvent, 'resource' | 'recordId' | 'scope' | 'actorId' | 'actorKind'> {
  return { resource: REPORTS_RECONCILIATION_RESOURCE, recordId: businessDate, scope: { ...scope }, actorId: REPORTS_RECONCILIATION_ACTOR, actorKind: 'system' };
}

/** O valor vai só em `after`; o resumo sai em listas e no CSV e não leva número. */
function divergentEvent(scope: CompanyScope, businessDate: BusinessDate, divergence: ReportDivergence): AuditEvent & { after: { hash: string } } {
  const lines = divergence.lines.map((line) => {
    const suffix = line.unit === 'centavos' ? 'Cents' : 'Value';
    return { check: line.check, label: line.label, unit: line.unit, [`report${suffix}`]: line.report, [`source${suffix}`]: line.source, [`difference${suffix}`]: line.difference, sourceName: line.sourceName };
  });
  const content = { report: divergence.reportKey, title: divergence.title, variant: divergence.variant, from: divergence.period.from, to: divergence.period.to,
    differenceCents: divergence.differenceCents, lines };
  return {
    ...baseEvent(scope, businessDate), action: REPORTS_RECONCILIATION_DIVERGENT,
    summary: `Conferência dos relatórios: "${divergence.title}" não bate com a fonte no período de ${br(divergence.period.from)} a ${br(divergence.period.to)}. Nada foi corrigido.`,
    after: { ...content, hash: createHash('sha256').update(JSON.stringify(content)).digest('hex') },
  };
}

/** Quais relatórios ficaram sem conferência. O código do erro vai só em `after`. */
function incompleteEvent(scope: CompanyScope, businessDate: BusinessDate, failures: readonly ReconciliationFailure[]): AuditEvent & { after: { hash: string } } {
  const byKey = new Map(failures.map((failure) => [failure.reportKey, failure.title]));
  const reports = [...byKey.keys()].sort();
  const content = { reports, titles: reports.map((key) => byKey.get(key)!), codes: [...new Set(failures.map((failure) => failure.code))].sort() };
  return {
    ...baseEvent(scope, businessDate), action: REPORTS_RECONCILIATION_INCOMPLETE,
    summary: `Conferência dos relatórios: ${reports.length === 1 ? '1 relatório ficou' : `${reports.length} relatórios ficaram`} sem conferir hoje. A próxima tentativa é amanhã.`,
    after: { ...content, hash: createHash('sha256').update(JSON.stringify(content)).digest('hex') },
  };
}

/** Nada foi lido e não foi por falta de tempo (banco fora, por exemplo): o worker tenta de novo na próxima rodada, sem esperar amanhã. */
function retriesSoon(report: ReportsReconciliationReport): boolean {
  return report.checked === 0 && report.failures.some((failure) => failure.cause !== undefined) && !report.failures.every((failure) => TOO_HEAVY.test(failure.code));
}

/** Repetir a rodada no mesmo dia não repete a trilha: só entra o que muda desde o último "ok" do dia. */
function eventsToRecord(scope: CompanyScope, report: ReportsReconciliationReport, existing: readonly TrailEntry[]): AuditEvent[] {
  const sinceOk = existing.slice(existing.map((entry) => entry.action).lastIndexOf(REPORTS_RECONCILIATION_OK) + 1);
  if (report.divergences.length > 0 || report.failures.length > 0) {
    const known = new Set(sinceOk.map((entry) => entry.hash));
    return [...report.divergences.map((divergence) => divergentEvent(scope, report.businessDate, divergence)),
      ...(report.failures.length > 0 && !retriesSoon(report) ? [incompleteEvent(scope, report.businessDate, report.failures)] : [])].filter((event) => !known.has(event.after.hash));
  }
  // Incompleta não é "ok"; e o último evento do dia já ser "ok" dispensa outro.
  if (report.checked === 0 || (existing.length > 0 && sinceOk.length === 0)) return [];
  return [{ ...baseEvent(scope, report.businessDate), action: REPORTS_RECONCILIATION_OK,
    summary: 'Conferência dos relatórios: todos os totais conferidos batem com a fonte.', after: { checked: report.checked } }];
}

/* ------------------------------------------------------------------------------------------------
 * A rodada de uma empresa
 * ---------------------------------------------------------------------------------------------- */

/** A rotina vê a empresa inteira, como o dono; o motor só abre transação de leitura. */
const SYSTEM_ACCESS: EffectiveAccess = Object.freeze<EffectiveAccess>({
  profileId: REPORTS_RECONCILIATION_ACTOR, profileName: 'Conferência dos relatórios', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});

export async function reconcileCompanyReports(runtime: ReportsReconciliationRuntime, company: CompanyScope, now: Date,
  checkpoint: () => Promise<void> = async () => undefined): Promise<ReportsReconciliationReport> {
  const scope: CompanyScope = { tenantId: company.tenantId, companyId: company.companyId };
  const checks = runtime.checks ?? REPORT_CHECKS;
  const elapsed = runtime.elapsedMs ?? (() => performance.now());
  const deadline = elapsed() + (runtime.budgetMs ?? REPORTS_RECONCILIATION_BUDGET_MS);
  const timeZone = await runtime.timeZoneOf(scope);
  const businessDate = businessDateIn(now, timeZone);
  const library = runtime.reports ?? REPORTS_LIBRARY;
  const first = library.length === 0 ? 0 : Math.round(Date.parse(`${businessDate}T00:00:00Z`) / 86_400_000) % library.length;
  const reports = [...library.slice(first), ...library.slice(0, first)];
  const titleOf = (key: string) => library.find((item) => item.key === key)?.title ?? key;
  const reportScope = reportScopeOf({ ...scope, actorId: REPORTS_RECONCILIATION_ACTOR, access: SYSTEM_ACCESS, memberBusinessUnitIds: [], timeZone, now });
  const report: ReportsReconciliationReport = { businessDate, checked: 0, divergences: [], failures: [] };
  for (const reportKey of uncoveredReports(reports, checks)) report.failures.push({ reportKey, title: titleOf(reportKey), variant: '', period: null, code: 'REPORTS_RECONCILIATION_UNCOVERED' });

  const conferOne = async (item: AnyLibraryReport, check: ReportCheck, variant: CheckVariant, period: Period): Promise<void> => {
    if (elapsed() > deadline) {
      report.failures.push({ reportKey: item.key, title: item.title, variant: variant.name, period, code: 'REPORTS_RECONCILIATION_TIME_BUDGET' });
      return;
    }
    // Perdeu o lease: a rodada para aqui (outra instância assumiu); não é falha do relatório.
    await checkpoint();
    let raw: RawTotals = {};
    // A leitura bruta roda na transação que o motor abriu para o relatório: um retrato só para os dois lados.
    const executor: ReportReadExecutor = {
      run: (input, work) => runtime.executor.run(input, async (snapshot) => {
        const result = await work(snapshot);
        raw = await variant.read(snapshot.tx, { ...scope, timeZone, today: businessDate, now: now.toISOString(), from: period.from, to: period.to });
        return result;
      }),
    };
    try {
      const result = await runReport(item, reportScope, { ...variant.query, preset: 'personalizado', from: period.from, to: period.to, pageSize: '1' }, {
        executor, now: () => now, statementTimeoutMs: runtime.statementTimeoutMs ?? REPORTS_RECONCILIATION_STATEMENT_TIMEOUT_MS,
        ...(runtime.metricLookup ? { metricLookup: runtime.metricLookup } : {}),
      });
      if (check.requiresBlock === true && result.reconciliation.length === 0) throw Object.assign(new Error('O relatório veio sem o bloco de conferência.'), { code: 'REPORTS_RECONCILIATION_BLOCK_MISSING' });
      report.checked += 1;
      const lines = compare(check, variant, result, raw);
      if (lines.length === 0) return;
      const differenceCents = lines.find((line) => line.unit === 'centavos' && line.difference !== null)?.difference ?? null;
      report.divergences.push({ reportKey: item.key, title: item.title, variant: variant.name, period, differenceCents, lines });
    } catch (error) {
      const code = codeOf(error);
      // Mais vendas do que o relatório aceita num período só: confere em partes.
      if (code.endsWith('_TOO_LARGE') && period.from < period.to && variant.wholeMonth !== true) {
        for (const half of halves(period)) await conferOne(item, check, variant, half);
        return;
      }
      report.failures.push({ reportKey: item.key, title: item.title, variant: variant.name, period, code, cause: error });
    }
  };

  for (const item of reports) {
    const check = checks.find((candidate) => candidate.reportKey === item.key);
    for (const variant of check?.variants ?? []) {
      for (const period of reconciliationPeriods(businessDate, variant.wholeMonth)) await conferOne(item, check!, variant, period);
    }
  }

  await checkpoint();
  await runtime.trail.append(scope, businessDate, (existing) => eventsToRecord(scope, report, existing));
  return report;
}

/* ------------------------------------------------------------------------------------------------
 * A rotina do worker (junção em scheduler/reports-jobs.ts)
 * ---------------------------------------------------------------------------------------------- */

export class ReportsReconciliationDivergentError extends FinanceJobDegradedError {
  constructor(readonly divergences: readonly ReportDivergence[]) {
    super('REPORTS_RECONCILIATION_DIVERGENT', `A conferência achou ${divergences.length} relatório(s) e período(s) que não batem com a fonte (`
      + `${[...new Set(divergences.map((item) => item.reportKey))].join(', ')}). Nada foi corrigido; veja a trilha ${REPORTS_RECONCILIATION_DIVERGENT}.`);
    this.name = 'ReportsReconciliationDivergentError';
  }
}

export function createReportsReconciliationJob(build: (ctx: FinanceJobContext) => ReportsReconciliationRuntime): ReportsJob {
  return {
    name: REPORTS_RECONCILIATION_JOB,
    everyMs: REPORTS_RECONCILIATION_EVERY_MS,
    notBeforeHour: REPORTS_RECONCILIATION_NOT_BEFORE_HOUR,
    oncePerBusinessDay: true,
    async run(ctx) {
      const report = await reconcileCompanyReports(build(ctx), ctx.scope, ctx.now, ctx.checkpoint);
      // O log leva só códigos e contagens (nunca valor).
      const failures = report.failures.map((failure) => ({ report: failure.reportKey, variant: failure.variant, code: failure.code }));
      ctx.logger.info({ job: REPORTS_RECONCILIATION_JOB, companyId: ctx.scope.companyId, checked: report.checked,
        divergent: report.divergences.map((item) => item.reportKey), failures }, 'conferência dos relatórios');
      if (report.divergences.length > 0) throw new ReportsReconciliationDivergentError(report.divergences);
      if (report.failures.length > 0) {
        if (retriesSoon(report)) throw report.failures.find((failure) => failure.cause !== undefined)!.cause;
        throw new FinanceJobDegradedError('REPORTS_RECONCILIATION_INCOMPLETE',
          `Parte dos relatórios não pôde ser conferida (${[...new Set(failures.map((failure) => `${failure.report}: ${failure.code}`))].join(', ')}); a próxima tentativa é amanhã.`);
      }
      return { processed: report.checked, failed: 0 };
    },
  };
}

/** A trilha no Postgres (papel dz23_app, RLS da empresa), como sistema. */
export function postgresReconciliationTrail(database: Pick<DatabaseService, 'withTenantScope'>, sink: AuditTrailService): ReconciliationTrail {
  const request = workerAuditRequest('worker:conferencia-relatorios');
  return {
    append: (scope, businessDate, plan) => database.withTenantScope(scope, async (tx) => {
      const { rows } = await tx.execute(sql`
        SELECT t.action, t.changes -> 'hash' ->> 1 AS hash FROM public.audit_trail AS t
         WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.resource = ${REPORTS_RECONCILIATION_RESOURCE} AND t.record_id = ${businessDate}
         ORDER BY t.occurred_at, t.id`);
      const events = plan((rows as Array<{ action: string; hash: string | null }>).map((row) => ({ action: row.action, hash: row.hash })));
      for (const event of events) await recordAuditInForeignTransaction(sink, request, event, tx);
      return events.length;
    }),
  };
}

/** Postgres: leitura pelo motor, fuso gravado da empresa e trilha. */
export function defaultReportsReconciliationRuntime(ctx: Pick<FinanceJobContext, 'database'>): ReportsReconciliationRuntime {
  const config = ConfigService.fromEnv();
  return {
    executor: postgresReportReadExecutor(ctx.database),
    timeZoneOf: postgresCompanyTimeZone(ctx.database),
    trail: postgresReconciliationTrail(ctx.database, new AuditTrailService({
      repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV,
    })),
  };
}

export const reportsReconciliationJob: ReportsJob = createReportsReconciliationJob(defaultReportsReconciliationRuntime);
