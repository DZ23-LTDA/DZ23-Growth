/**
 * F3-F2: o motor do worker do financeiro (`worker:financeiro`), base das rotinas da F3 (recorrências,
 * Open Finance, DDA, Pix Automático, régua de cobrança). As rotinas ficam em `finance-jobs.ts`.
 *
 * A cada rodada (`tick`), para cada rotina e cada empresa:
 *   0. F3-FUSO: o relógio é o da EMPRESA (`timeZone`, IANA, de `public.companies.timezone`; sem ele, America/Sao_Paulo).
 *      A rotina recebe o fuso e o "hoje" dela (`ctx.timeZone`, `ctx.today`). Fuso inválido → só aquela empresa falha
 *      (`BUSINESS_TIME_ZONE_INVALID`).
 *   1. `notBeforeHour`: antes dessa hora LOCAL da empresa a rotina não roda (a régua usa 8).
 *   2. Lease de execução `finance:<rotina>:<inquilino>:<empresa>` (`SchedulerLeaseCoordinator`, com
 *      renovação): duas instâncias nunca rodam a mesma (rotina, empresa) ao mesmo tempo.
 *   3. Marca de frequência `finance-slot:<rotina>:<inquilino>:<empresa>` no mesmo armazenamento dos
 *      leases, tomada por `everyMs` e NÃO devolvida no sucesso: a próxima instância (ou esta) só
 *      roda de novo depois de `everyMs`. Se a rotina lança, a marca é devolvida e a próxima rodada
 *      tenta de novo — menos `FinanceJobDegradedError` (FIX-O19: a rotina fez a rodada e só avisa que algo ficou para
 *      trás; a falha conta na saúde e a marca fica). `force` (CLI `--force`) ignora só a marca de frequência. Rotina diária (`oncePerBusinessDay`):
 *      a marca dura até a próxima meia-noite LOCAL da empresa (uma vez por dia de negócio, sem deriva de horário).
 *   4. Erro de uma (rotina, empresa) entra no relatório (só o código) e não para as outras.
 *
 * O relatório e o log não levam mensagem de erro de banco (pode trazer parâmetros), nome, documento
 * nem valor de cliente: só código, contagens e ids de empresa.
 */
import { sql } from 'drizzle-orm';

import { BusinessDateError, DEFAULT_BUSINESS_TIME_ZONE, businessHourOf, businessToday, msUntilNextBusinessDay } from '../../../shared/src/business-date.js';
import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';
import { isFinanceJobDegraded } from './finance-job-degraded.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../database/index.js';
import type { SchedulerLeaseCoordinator, SchedulerLeaseStore } from '../scheduling/index.js';

/** Empresa da rodada; `timeZone` = fuso de negócio dela (IANA). Sem ele (ex.: `--company` na mão), America/Sao_Paulo. */
export type FinanceWorkerScope = { tenantId: string; companyId: string; timeZone?: string };

export type FinanceWorkerLogger = {
  info(payload: Record<string, unknown>, message?: string): void;
  warn(payload: Record<string, unknown>, message?: string): void;
  error(payload: Record<string, unknown>, message?: string): void;
};

export interface FinanceJobContext {
  now: Date;
  scope: FinanceWorkerScope;
  /** F3-FUSO: fuso de negócio da empresa da rodada (IANA). */
  timeZone: string;
  /** F3-FUSO: "hoje" da empresa (`AAAA-MM-DD`): `now` no fuso dela. */
  today: string;
  database: DatabaseService;
  logger: FinanceWorkerLogger;
  /** Renova o lease; lança `SCHEDULER_LEASE_LOST` se outra instância tomou (a rotina deve parar). */
  checkpoint(): Promise<void>;
}

export interface FinanceJob {
  readonly name: string;
  readonly everyMs: number;
  /** Por quanto tempo a reserva desta rotina segura a empresa se o programa cair no meio (30 s a 20 min; ela se renova enquanto a rotina roda). Sem isso, a do programa. */
  readonly leaseMs?: number;
  /** Hora LOCAL da empresa (fuso dela) mínima para rodar (a régua usa 8); sem isso roda a qualquer hora. */
  readonly notBeforeHour?: number;
  /**
   * F3-FUSO: rotina diária — roda uma vez por dia de negócio da empresa (a marca de frequência dura até a próxima
   * meia-noite local dela, em vez de `everyMs`). Com `notBeforeHour`, a partir dessa hora local.
   */
  readonly oncePerBusinessDay?: boolean;
  /**
   * F7-ON-AUTO: a rotina escolhe as empresas da rodada e a ordem delas (fila no banco), uma por vez. `null` ou ausente: todas, na ordem da
   * lista. Com `--company` ou `--tenant` vale sempre a lista.
   */
  companies?(ctx: { now: Date; force: boolean; logger: FinanceWorkerLogger }): AsyncIterable<FinanceWorkerScope> | Iterable<FinanceWorkerScope> | null;
  run(ctx: FinanceJobContext): Promise<{ processed: number; failed: number }>;
}

export type FinanceTickReport = {
  ran: Array<{ job: string; companyId: string; processed: number; failed: number; error?: string }>;
  skipped: Array<{ job: string; companyId: string; reason: 'before_hour' | 'leased' | 'not_due' }>;
};

export type FinanceWorkerFilter = { job?: string; tenantId?: string; companyId?: string };

export type FinanceWorkerDeps = {
  jobs: readonly FinanceJob[];
  /** Lease de execução (com renovação). */
  lease: SchedulerLeaseCoordinator;
  /** Marcas de frequência (o mesmo `scheduler_leases` no Postgres). */
  slots: SchedulerLeaseStore;
  database: DatabaseService;
  listCompanies(): Promise<FinanceWorkerScope[]>;
  clock?: () => Date;
  logger: FinanceWorkerLogger;
  filter?: FinanceWorkerFilter;
  /** Ignora a marca de frequência (CLI `--force`); o horário mínimo continua valendo. */
  force?: boolean;
  /** Dono das marcas de frequência (padrão: um por processo). */
  holderId?: string;
  /**
   * F3-F1: avisado depois de cada (rotina, empresa) que rodou, para gravar a saúde fora do processo
   * (`postgresFinanceWorkerHealthSink`). Erro dele só vira aviso no log; a rodada segue.
   */
  onHealth?: (record: FinanceWorkerHealthRecord) => Promise<void>;
};

export const FINANCE_LEASE_PREFIX = 'finance';
export const FINANCE_SLOT_PREFIX = 'finance-slot';
export const FINANCE_JOB_MIN_EVERY_MS = 60_000;
export const FINANCE_JOB_MAX_EVERY_MS = 31 * 86_400_000;
const JOB_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MAX_JOB_NAME = 60;

type JobHealth = { lastSuccessAt: string | null; lastFailureAt: string | null; consecutiveFailures: number };

/**
 * F3-F1 (MÉDIO da auditoria da onda 0): saúde guardada por (rotina, inquilino, empresa). Antes era só
 * por rotina, e o sucesso de uma empresa zerava a falha de outra.
 */
const health = new Map<string, { job: string; tenantId: string; companyId: string } & JobHealth>();

export type FinanceWorkerHealthEntry = { job: string; tenantId: string; companyId: string } & JobHealth;
export type FinanceWorkerJobHealth = { job: string; failingCompanies: number } & JobHealth;

/** Saúde por rotina e empresa neste processo. */
export function financeWorkerHealth(): FinanceWorkerHealthEntry[] {
  return [...health.values()]
    .map((value) => ({ ...value }))
    .sort((left, right) => left.job.localeCompare(right.job) || left.tenantId.localeCompare(right.tenantId) || left.companyId.localeCompare(right.companyId));
}

/**
 * O PIOR estado de cada rotina (lido pelo cartão de saúde): mais falhas seguidas; empate → sucesso mais
 * antigo. `scope` limita a uma empresa (a tela de uma empresa não vê a falha de outra).
 */
export function financeWorkerJobHealth(scope?: FinanceWorkerScope): FinanceWorkerJobHealth[] {
  const byJob = new Map<string, FinanceWorkerHealthEntry[]>();
  for (const entry of financeWorkerHealth()) {
    if (scope && (entry.tenantId !== scope.tenantId || entry.companyId !== scope.companyId)) continue;
    byJob.set(entry.job, [...(byJob.get(entry.job) ?? []), entry]);
  }
  return [...byJob.entries()].map(([job, entries]) => {
    const worst = [...entries].sort((left, right) =>
      right.consecutiveFailures - left.consecutiveFailures
      || (left.lastSuccessAt ?? '').localeCompare(right.lastSuccessAt ?? ''))[0]!;
    const lastFailureAt = entries.map((item) => item.lastFailureAt).filter((at): at is string => at !== null).sort().at(-1) ?? null;
    return {
      job,
      lastSuccessAt: worst.lastSuccessAt,
      lastFailureAt,
      consecutiveFailures: worst.consecutiveFailures,
      failingCompanies: entries.filter((item) => item.consecutiveFailures > 0).length,
    };
  });
}

/** Só para testes. */
export function resetFinanceWorkerHealth(): void {
  health.clear();
}

function recordHealth(job: string, scope: FinanceWorkerScope, at: Date, ok: boolean): JobHealth {
  const key = `${job}\u0000${scope.tenantId}\u0000${scope.companyId}`;
  const current = health.get(key) ?? { job, tenantId: scope.tenantId, companyId: scope.companyId, lastSuccessAt: null, lastFailureAt: null, consecutiveFailures: 0 };
  const next = ok
    ? { ...current, lastSuccessAt: at.toISOString(), consecutiveFailures: 0 }
    : { ...current, lastFailureAt: at.toISOString(), consecutiveFailures: current.consecutiveFailures + 1 };
  health.set(key, next);
  return next;
}

/** O que o worker avisa a cada (rotina, empresa) — gravado no banco por quem liga (`onHealth`). */
export type FinanceWorkerHealthRecord = { job: string; scope: FinanceWorkerScope; ok: boolean; at: Date; code?: string };

/** Hora (0–23) do instante em America/Sao_Paulo (o fuso padrão). O worker usa a hora no fuso de cada empresa. */
export function saoPauloHour(now: Date): number {
  return businessHourOf(now, DEFAULT_BUSINESS_TIME_ZONE);
}

function workerError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function validateJobs(jobs: readonly FinanceJob[]): void {
  const seen = new Set<string>();
  for (const job of jobs) {
    const validName = typeof job.name === 'string' && job.name.length <= MAX_JOB_NAME && JOB_NAME.test(job.name);
    const validEvery = Number.isSafeInteger(job.everyMs) && job.everyMs >= FINANCE_JOB_MIN_EVERY_MS && job.everyMs <= FINANCE_JOB_MAX_EVERY_MS;
    const validHour = job.notBeforeHour === undefined || (Number.isInteger(job.notBeforeHour) && job.notBeforeHour >= 0 && job.notBeforeHour <= 23);
    const validDaily = job.oncePerBusinessDay === undefined || typeof job.oncePerBusinessDay === 'boolean';
    const validLease = job.leaseMs === undefined || (Number.isSafeInteger(job.leaseMs) && job.leaseMs >= 30_000 && job.leaseMs <= 20 * 60_000);
    if (!validName || !validEvery || !validHour || !validDaily || !validLease) {
      throw workerError('FINANCE_WORKER_JOB_INVALID', `rotina "${String(job.name)}": nome em kebab-case (até ${MAX_JOB_NAME}), everyMs entre ${FINANCE_JOB_MIN_EVERY_MS} e ${FINANCE_JOB_MAX_EVERY_MS}, notBeforeHour entre 0 e 23, leaseMs entre 30000 e 1200000`);
    }
    if (seen.has(job.name)) throw workerError('FINANCE_WORKER_JOB_DUPLICATED', `rotina "${job.name}" registrada duas vezes`);
    seen.add(job.name);
  }
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code)) return code;
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('SCHEDULER_LEASE_LOST')) return 'SCHEDULER_LEASE_LOST';
  return 'FINANCE_JOB_FAILED';
}

export class FinanceWorkerRuntime {
  private readonly jobs: readonly FinanceJob[];
  private readonly clock: () => Date;
  private readonly holderId: string;
  private stopRequested = false;

  constructor(private readonly deps: FinanceWorkerDeps) {
    validateJobs(deps.jobs);
    const filter = deps.filter ?? {};
    if (filter.job !== undefined && !deps.jobs.some((job) => job.name === filter.job)) {
      throw workerError('FINANCE_WORKER_JOB_UNKNOWN', `rotina "${filter.job}" não existe; disponíveis: ${deps.jobs.map((job) => job.name).join(', ') || 'nenhuma'}`);
    }
    this.jobs = filter.job === undefined ? deps.jobs : deps.jobs.filter((job) => job.name === filter.job);
    this.clock = deps.clock ?? (() => new Date());
    this.holderId = deps.holderId ?? `finance-worker:${process.pid}:${Math.random().toString(36).slice(2, 10)}`;
  }

  /** PEND-306: parada do processo. A rotina da empresa em curso termina; nenhuma outra começa. */
  requestStop(): void {
    this.stopRequested = true;
  }

  async tick(): Promise<FinanceTickReport> {
    const report: FinanceTickReport = { ran: [], skipped: [] };
    if (this.jobs.length === 0) return report;
    const filter = this.deps.filter ?? {};
    const chosen = filter.tenantId !== undefined || filter.companyId !== undefined;
    let listed: FinanceWorkerScope[] | undefined;
    const companies = async () => (listed ??= (await this.deps.listCompanies()).filter((scope) =>
      (filter.tenantId === undefined || scope.tenantId === filter.tenantId)
      && (filter.companyId === undefined || scope.companyId === filter.companyId)));
    for (const job of this.jobs) {
      if (this.stopRequested) return report;
      const own = chosen ? null : job.companies?.({ now: this.clock(), force: this.deps.force === true, logger: this.deps.logger }) ?? null;
      for await (const scope of own ?? await companies()) {
        if (this.stopRequested) return report;
        await this.runOne(job, scope, report);
      }
    }
    return report;
  }

  private async runOne(job: FinanceJob, scope: FinanceWorkerScope, report: FinanceTickReport): Promise<void> {
    const now = this.clock();
    const timeZone = scope.timeZone ?? DEFAULT_BUSINESS_TIME_ZONE;
    let local: { hour: number; today: string; slotMs: number };
    try {
      local = { hour: businessHourOf(now, timeZone), today: businessToday(now, timeZone),
        slotMs: job.oncePerBusinessDay ? msUntilNextBusinessDay(now, timeZone) : job.everyMs };
    } catch (error) {
      // F3-FUSO: fuso inválido gravado na empresa → só ela falha, com o código (nada de cair no fuso de São Paulo).
      const code = error instanceof BusinessDateError ? error.code : errorCode(error);
      this.logFailure(job, scope, code, error);
      recordHealth(job.name, scope, now, false);
      await this.notifyHealth({ job: job.name, scope: { ...scope }, ok: false, at: now, code });
      report.ran.push({ job: job.name, companyId: scope.companyId, processed: 0, failed: 0, error: code });
      return;
    }
    if (job.notBeforeHour !== undefined && local.hour < job.notBeforeHour) {
      report.skipped.push({ job: job.name, companyId: scope.companyId, reason: 'before_hour' });
      return;
    }
    const suffix = `${job.name}:${scope.tenantId}:${scope.companyId}`;
    let outcome: { kind: 'not_due' } | { kind: 'ran'; processed: number; failed: number } | { kind: 'error'; code: string };
    try {
      const leased = await this.deps.lease.run(`${FINANCE_LEASE_PREFIX}:${suffix}`, async (lease) => {
        const slotKey = `${FINANCE_SLOT_PREFIX}:${suffix}`;
        const slot = this.deps.force
          ? undefined
          : await this.deps.slots.claim(slotKey, this.holderId, local.slotMs);
        if (!this.deps.force && !slot) return { kind: 'not_due' as const };
        try {
          const result = await job.run({ now, scope: { ...scope }, timeZone, today: local.today, database: this.deps.database, logger: this.deps.logger,
            checkpoint: () => lease.checkpoint() });
          return { kind: 'ran' as const, processed: result.processed, failed: result.failed };
        } catch (error) {
          // A marca volta: a próxima rodada tenta de novo. FIX-O19 (T1): menos quando a rotina fez a rodada e só sinaliza que algo
          // ficou para trás (`FinanceJobDegradedError`): a falha vai para a saúde e a próxima tentativa espera o intervalo normal.
          if (slot && !isFinanceJobDegraded(error)) await this.deps.slots.release(slot).catch(() => false);
          return { kind: 'error' as const, code: errorCode(error), error };
        }
      }, job.leaseMs);
      if (!leased.acquired) {
        report.skipped.push({ job: job.name, companyId: scope.companyId, reason: 'leased' });
        return;
      }
      outcome = leased.value;
      if (leased.value.kind === 'error') this.logFailure(job, scope, leased.value.code, leased.value.error);
    } catch (error) {
      // Falha do próprio lease (banco fora): conta como falha desta (rotina, empresa).
      outcome = { kind: 'error', code: errorCode(error) };
      this.logFailure(job, scope, outcome.code, error);
    }
    if (outcome.kind === 'not_due') {
      report.skipped.push({ job: job.name, companyId: scope.companyId, reason: 'not_due' });
      return;
    }
    if (outcome.kind === 'error') {
      recordHealth(job.name, scope, now, false);
      await this.notifyHealth({ job: job.name, scope: { ...scope }, ok: false, at: now, code: outcome.code });
      report.ran.push({ job: job.name, companyId: scope.companyId, processed: 0, failed: 0, error: outcome.code });
      return;
    }
    recordHealth(job.name, scope, now, true);
    await this.notifyHealth({ job: job.name, scope: { ...scope }, ok: true, at: now });
    report.ran.push({ job: job.name, companyId: scope.companyId, processed: outcome.processed, failed: outcome.failed });
  }

  private async notifyHealth(record: FinanceWorkerHealthRecord): Promise<void> {
    if (!this.deps.onHealth) return;
    try {
      await this.deps.onHealth(record);
    } catch (error) {
      this.deps.logger.warn({
        event: 'financeiro.health_record_failed',
        job: record.job,
        tenantId: record.scope.tenantId,
        companyId: record.scope.companyId,
        code: errorCode(error),
      }, 'não foi possível gravar a saúde da rotina');
    }
  }

  private logFailure(job: FinanceJob, scope: FinanceWorkerScope, code: string, error: unknown): void {
    this.deps.logger.error({
      event: 'financeiro.job_failed',
      job: job.name,
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      code,
      message: sanitizeLogErrorMessage(error instanceof Error ? error.message : String(error)),
    }, 'rotina do financeiro falhou nesta empresa');
  }
}

/** O mínimo do cliente do Drizzle usado aqui (o do agendador em produção). */
export type FinanceCompaniesClient = { execute(query: SQL): Promise<{ rows: unknown[] }> };

/**
 * Empresas pelo papel do agendador (`DATABASE_SCHEDULER_URL`): função SECURITY DEFINER que devolve só
 * ids e o fuso de negócio (F3-FUSO, migração 20261203001799: `finance_worker_company_zones()`); enquanto
 * não existe, a rodada falha com `FINANCE_WORKER_COMPANIES_SOURCE_MISSING`.
 */
export function postgresFinanceCompanies(client: FinanceCompaniesClient): () => Promise<FinanceWorkerScope[]> {
  return async () => {
    try {
      const result = await client.execute(sql`SELECT tenant_id, company_id, timezone FROM dz23_private.finance_worker_company_zones()`);
      return (result.rows as Array<{ tenant_id: unknown; company_id: unknown; timezone: unknown }>)
        .map((row) => ({ tenantId: String(row.tenant_id), companyId: String(row.company_id),
          timeZone: typeof row.timezone === 'string' && row.timezone !== '' ? row.timezone : DEFAULT_BUSINESS_TIME_ZONE }));
    } catch (error) {
      const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
      if (code === '42883') {
        throw workerError('FINANCE_WORKER_COMPANIES_SOURCE_MISSING', 'a função dz23_private.finance_worker_company_zones() ainda não existe neste banco; aplique as migrações da F3 (até a 20261203001799) ou rode com --tenant e --company');
      }
      throw error;
    }
  };
}

export type FinanceWorkerArgs ={ once: boolean; force: boolean; intervalMs: number; filter: FinanceWorkerFilter };

export const FINANCE_WORKER_DEFAULT_INTERVAL_MS = 60_000;

/** `--once`, `--force`, `--job=<nome>`, `--company=<id>`, `--tenant=<id>`, `--interval-ms=<ms>` (10 000 a 3 600 000). */
export function parseFinanceWorkerArgs(argv: readonly string[]): FinanceWorkerArgs {
  const args: FinanceWorkerArgs = { once: false, force: false, intervalMs: FINANCE_WORKER_DEFAULT_INTERVAL_MS, filter: {} };
  for (const raw of argv) {
    if (raw === '--once') { args.once = true; continue; }
    if (raw === '--force') { args.force = true; continue; }
    const match = /^--(job|company|tenant|interval-ms)=(.+)$/u.exec(raw);
    const value = match?.[2]?.trim();
    if (!match || !value) throw workerError('FINANCE_WORKER_ARGUMENT_UNKNOWN', `argumento "${raw}"; use --once, --force, --job=, --company=, --tenant=, --interval-ms=`);
    if (match[1] === 'job') args.filter.job = value;
    else if (match[1] === 'company') args.filter.companyId = value;
    else if (match[1] === 'tenant') args.filter.tenantId = value;
    else {
      const ms = Number(value);
      if (!Number.isSafeInteger(ms) || ms < 10_000 || ms > 3_600_000) throw workerError('FINANCE_WORKER_INTERVAL_INVALID', 'use --interval-ms entre 10000 e 3600000');
      args.intervalMs = ms;
    }
  }
  return args;
}
