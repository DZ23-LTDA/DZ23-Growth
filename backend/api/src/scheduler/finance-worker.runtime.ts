/**
 * F3-F2: o motor do worker do financeiro (`worker:financeiro`), base das rotinas da F3 (recorrências,
 * Open Finance, DDA, Pix Automático, régua de cobrança). As rotinas ficam em `finance-jobs.ts`.
 *
 * A cada rodada (`tick`), para cada rotina e cada empresa:
 *   1. `notBeforeHour`: antes dessa hora de Brasília a rotina não roda (a régua usa 8).
 *   2. Lease de execução `finance:<rotina>:<inquilino>:<empresa>` (`SchedulerLeaseCoordinator`, com
 *      renovação): duas instâncias nunca rodam a mesma (rotina, empresa) ao mesmo tempo.
 *   3. Marca de frequência `finance-slot:<rotina>:<inquilino>:<empresa>` no mesmo armazenamento dos
 *      leases, tomada por `everyMs` e NÃO devolvida no sucesso: a próxima instância (ou esta) só
 *      roda de novo depois de `everyMs`. Se a rotina lança, a marca é devolvida e a próxima rodada
 *      tenta de novo. `force` (CLI `--force`) ignora só a marca de frequência.
 *   4. Erro de uma (rotina, empresa) entra no relatório (só o código) e não para as outras.
 *
 * O relatório e o log não levam mensagem de erro de banco (pode trazer parâmetros), nome, documento
 * nem valor de cliente: só código, contagens e ids de empresa.
 */
import { sql } from 'drizzle-orm';

import { sanitizeLogErrorMessage } from '../core/log-error-serializer.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../database/index.js';
import type { SchedulerLeaseCoordinator, SchedulerLeaseStore } from '../scheduling/index.js';

export type FinanceWorkerScope = { tenantId: string; companyId: string };

export type FinanceWorkerLogger = {
  info(payload: Record<string, unknown>, message?: string): void;
  warn(payload: Record<string, unknown>, message?: string): void;
  error(payload: Record<string, unknown>, message?: string): void;
};

export interface FinanceJobContext {
  now: Date;
  scope: FinanceWorkerScope;
  database: DatabaseService;
  logger: FinanceWorkerLogger;
  /** Renova o lease; lança `SCHEDULER_LEASE_LOST` se outra instância tomou (a rotina deve parar). */
  checkpoint(): Promise<void>;
}

export interface FinanceJob {
  readonly name: string;
  readonly everyMs: number;
  /** Hora local (America/Sao_Paulo) mínima para rodar (a régua usa 8); sem isso roda a qualquer hora. */
  readonly notBeforeHour?: number;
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

const SAO_PAULO_HOUR = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23' });

/** Hora (0–23) do instante em America/Sao_Paulo. */
export function saoPauloHour(now: Date): number {
  const hour = SAO_PAULO_HOUR.formatToParts(now).find((part) => part.type === 'hour')?.value;
  return Number(hour) % 24;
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
    if (!validName || !validEvery || !validHour) {
      throw workerError('FINANCE_WORKER_JOB_INVALID', `rotina "${String(job.name)}": nome em kebab-case (até ${MAX_JOB_NAME}), everyMs entre ${FINANCE_JOB_MIN_EVERY_MS} e ${FINANCE_JOB_MAX_EVERY_MS}, notBeforeHour entre 0 e 23`);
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

  async tick(): Promise<FinanceTickReport> {
    const report: FinanceTickReport = { ran: [], skipped: [] };
    if (this.jobs.length === 0) return report;
    const filter = this.deps.filter ?? {};
    const companies = (await this.deps.listCompanies()).filter((scope) =>
      (filter.tenantId === undefined || scope.tenantId === filter.tenantId)
      && (filter.companyId === undefined || scope.companyId === filter.companyId));
    for (const job of this.jobs) {
      for (const scope of companies) {
        await this.runOne(job, scope, report);
      }
    }
    return report;
  }

  private async runOne(job: FinanceJob, scope: FinanceWorkerScope, report: FinanceTickReport): Promise<void> {
    const now = this.clock();
    if (job.notBeforeHour !== undefined && saoPauloHour(now) < job.notBeforeHour) {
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
          : await this.deps.slots.claim(slotKey, this.holderId, job.everyMs);
        if (!this.deps.force && !slot) return { kind: 'not_due' as const };
        try {
          const result = await job.run({ now, scope: { ...scope }, database: this.deps.database, logger: this.deps.logger, checkpoint: () => lease.checkpoint() });
          return { kind: 'ran' as const, processed: result.processed, failed: result.failed };
        } catch (error) {
          // A marca volta: a próxima rodada tenta de novo.
          if (slot) await this.deps.slots.release(slot).catch(() => false);
          return { kind: 'error' as const, code: errorCode(error), error };
        }
      });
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
 * ids. A função nasce na migração da primeira tarefa que registra uma rotina (o worker começa sem
 * rotinas); enquanto não existe, a rodada falha com `FINANCE_WORKER_COMPANIES_SOURCE_MISSING`.
 */
export function postgresFinanceCompanies(client: FinanceCompaniesClient): () => Promise<FinanceWorkerScope[]> {
  return async () => {
    try {
      const result = await client.execute(sql`SELECT tenant_id, company_id FROM dz23_private.finance_worker_companies()`);
      return (result.rows as Array<{ tenant_id: unknown; company_id: unknown }>)
        .map((row) => ({ tenantId: String(row.tenant_id), companyId: String(row.company_id) }));
    } catch (error) {
      const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
      if (code === '42883') {
        throw workerError('FINANCE_WORKER_COMPANIES_SOURCE_MISSING', 'a função dz23_private.finance_worker_companies() ainda não existe neste banco; aplique as migrações da F3 ou rode com --tenant e --company');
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
