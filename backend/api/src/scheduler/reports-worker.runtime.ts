/**
 * F6-D2: motor do worker de relatórios (`worker:relatorios`) — as rotinas de `reports-jobs.ts` (exportações agora; envio
 * agendado da E1 e conferência da H1 entram pela junção). Reaproveita o runtime do worker de operações da F5
 * (`OperationsWorkerRuntime`, sobre o do financeiro da F3): por (rotina, empresa), lease com renovação, marca de frequência
 * no mesmo `scheduler_leases`, relógio injetado, fuso da empresa (`ctx.today`), erro de uma (rotina, empresa) sem parar as
 * outras, 3 falhas comuns seguidas → degradada, e `FinanceJobDegradedError` mantém a marca (sem laço apertado).
 *
 * Acréscimo deste worker: `notBeforeMinuteOfDay` — a rotina só roda a partir daquele minuto LOCAL de cada empresa (a
 * `limpeza-exportacoes` começa às 03:30). Cada rotina tem o seu runtime; a lista de empresas dela só traz as que já
 * passaram do minuto (fuso inválido entra e falha no runtime, com o código).
 */
import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../shared/src/business-date.js';
import { financeWorkerJobHealth, parseFinanceWorkerArgs } from './finance-worker.runtime.js';
import { OPERATIONS_DEGRADE_AFTER_FAILURES, OPERATIONS_WORKER_HEALTH_PREFIX, OperationsWorkerRuntime } from './operations-worker.runtime.js';

import type { ProviderHealth } from '../integrations/provider-health.types.js';
import type { ProviderHealthEntryFactory, ProviderMode, StoredProviderHealth } from '../integrations/health/registry.js';
import type { FinanceJob, FinanceTickReport, FinanceWorkerArgs, FinanceWorkerDeps } from './finance-worker.runtime.js';

export type ReportsJob = FinanceJob & {
  /** Minuto do dia LOCAL da empresa (0–1439) a partir do qual a rotina roda. */
  readonly notBeforeMinuteOfDay?: number;
};

export type ReportsWorkerDeps = Omit<FinanceWorkerDeps, 'jobs'> & { jobs: readonly ReportsJob[] };
export type ReportsWorkerArgs = FinanceWorkerArgs;

export const REPORTS_WORKER_HEALTH_ID = 'rotinas-relatorios';

/** Minuto do dia (0–1439) do instante no fuso dado; fuso inválido lança (RangeError). */
export function businessMinuteOfDay(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) throw new RangeError(`fuso sem hora: ${timeZone}`);
  return hour * 60 + minute;
}

function reachedMinute(now: Date, timeZone: string | undefined, minute: number): boolean {
  try {
    return businessMinuteOfDay(now, timeZone ?? DEFAULT_BUSINESS_TIME_ZONE) >= minute;
  } catch {
    return true; // o runtime acusa o fuso inválido da empresa (BUSINESS_TIME_ZONE_INVALID)
  }
}

function workerError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

export class ReportsWorkerRuntime {
  private readonly runtimes: OperationsWorkerRuntime[];

  constructor(deps: ReportsWorkerDeps) {
    for (const job of deps.jobs) {
      const minute = job.notBeforeMinuteOfDay;
      if (minute !== undefined && (!Number.isInteger(minute) || minute < 0 || minute > 1_439)) {
        throw workerError('REPORTS_WORKER_JOB_INVALID', `rotina "${job.name}": notBeforeMinuteOfDay entre 0 e 1439`);
      }
    }
    // Confere todas as rotinas e o filtro de uma vez (nome, frequência, horário, duplicadas, --job desconhecido).
    void new OperationsWorkerRuntime({ ...deps, jobs: deps.jobs });
    const clock = deps.clock ?? (() => new Date());
    const selected = deps.filter?.job === undefined ? deps.jobs : deps.jobs.filter((job) => job.name === deps.filter?.job);
    this.runtimes = selected.map((job) => new OperationsWorkerRuntime({
      ...deps,
      jobs: [job],
      listCompanies: job.notBeforeMinuteOfDay === undefined
        ? deps.listCompanies
        : async () => (await deps.listCompanies()).filter((scope) => reachedMinute(clock(), scope.timeZone, job.notBeforeMinuteOfDay!)),
    }));
  }

  requestStop(): void {
    for (const runtime of this.runtimes) runtime.requestStop();
  }

  async tick(): Promise<FinanceTickReport> {
    const report: FinanceTickReport = { ran: [], skipped: [] };
    for (const runtime of this.runtimes) {
      const partial = await runtime.tick();
      report.ran.push(...partial.ran);
      report.skipped.push(...partial.skipped);
    }
    return report;
  }
}

/** `--once`, `--force`, `--job=<nome>`, `--company=<id>`, `--tenant=<id>`, `--interval-ms=<ms>` (os mesmos do financeiro). */
export function parseReportsWorkerArgs(argv: readonly string[]): ReportsWorkerArgs {
  return parseFinanceWorkerArgs(argv);
}

/* ------------------------------------------------------------------------------------------------
 * Saúde (cartão "Rotinas de relatórios"; junção em integrations/health/index.ts)
 * ---------------------------------------------------------------------------------------------- */

type JobState = { job: string; consecutiveFailures: number; lastSuccessAt: string | null; checkedAt: string | null };

/** Falhas seguidas até `degradado`, por rotina (padrão: 3). */
export type DegradeAfter = Readonly<Record<string, number>>;

function summarize(states: readonly JobState[], checkedAt: string, degradeAfter: DegradeAfter): ProviderHealth | null {
  if (states.length === 0) return null;
  const degraded = (state: JobState) => state.consecutiveFailures >= (degradeAfter[state.job] ?? OPERATIONS_DEGRADE_AFTER_FAILURES);
  const worst = [...states].sort((left, right) => Number(degraded(right)) - Number(degraded(left)) || right.consecutiveFailures - left.consecutiveFailures || left.job.localeCompare(right.job))[0]!;
  const latest = states.map((state) => state.checkedAt).filter((at): at is string => at !== null).sort().at(-1) ?? checkedAt;
  if (degraded(worst)) {
    return { status: 'degradado', checkedAt: latest, latencyMs: null, message: `A rotina "${worst.job}" falhou ${worst.consecutiveFailures} vez(es) seguida(s).` };
  }
  if (worst.consecutiveFailures > 0) {
    return { status: 'ok', checkedAt: latest, latencyMs: null, message: `As rotinas rodam; "${worst.job}" falhou ${worst.consecutiveFailures} vez(es) e tenta de novo.` };
  }
  return { status: 'ok', checkedAt: latest, latencyMs: null, message: `${states.length} rotina(s) de relatórios rodando sem falha.` };
}

/**
 * Fábrica do cartão de saúde das rotinas de relatórios: lê as linhas `worker:<rotina>` que o worker grava por empresa (a mesma
 * função do financeiro) e, no mesmo processo, a memória do runtime. Mostra a PIOR rotina; 3 falhas seguidas → `degradado`.
 */
export function createReportsWorkerHealthEntry(jobNames: () => readonly string[], degradeAfter: DegradeAfter = {}): ProviderHealthEntryFactory {
  return (deps) => {
    const fromRows = (rows: readonly StoredProviderHealth[]): JobState[] => rows
      .filter((row) => row.providerId.startsWith(OPERATIONS_WORKER_HEALTH_PREFIX) && jobNames().includes(row.providerId.slice(OPERATIONS_WORKER_HEALTH_PREFIX.length)))
      .map((row) => ({ job: row.providerId.slice(OPERATIONS_WORKER_HEALTH_PREFIX.length), consecutiveFailures: row.consecutiveFailures, lastSuccessAt: row.lastSuccessAt, checkedAt: row.checkedAt }));
    return {
      id: REPORTS_WORKER_HEALTH_ID,
      name: 'Rotinas de relatórios',
      group: 'financeiro',
      async mode(): Promise<ProviderMode> {
        return jobNames().length === 0 ? 'desligado' : 'real';
      },
      async check(scope) {
        const checkedAt = (deps.now?.() ?? new Date()).toISOString();
        const byJob = new Map<string, JobState>();
        for (const state of fromRows((await deps.workerRows?.(scope)) ?? [])) byJob.set(state.job, state);
        for (const local of financeWorkerJobHealth(scope)) {
          if (!jobNames().includes(local.job)) continue;
          const stored = byJob.get(local.job);
          if (!stored || local.consecutiveFailures > stored.consecutiveFailures) {
            byJob.set(local.job, { job: local.job, consecutiveFailures: local.consecutiveFailures, lastSuccessAt: local.lastSuccessAt, checkedAt: local.lastFailureAt ?? local.lastSuccessAt });
          }
        }
        return summarize([...byJob.values()], checkedAt, degradeAfter)
          ?? { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'As rotinas de relatórios ainda não rodaram nesta empresa.' };
      },
      fromStored(rows) {
        const states = fromRows(rows);
        const health = summarize(states, new Date(0).toISOString(), degradeAfter);
        if (!health) return null;
        const successes = states.map((state) => state.lastSuccessAt).filter((at): at is string => at !== null).sort();
        return { health, lastSuccessAt: successes.length === states.length ? (successes[0] ?? null) : (successes.at(-1) ?? null) };
      },
      nextAction(mode, health) {
        if (mode === 'desligado') return 'Nenhuma rotina de relatórios ligada.';
        if (health?.status === 'degradado') return 'Uma rotina de relatórios (exportações, envios ou conferência) está falhando nesta empresa; avise o suporte do DZ23.';
        if (!health || health.status === 'nao_configurado') return 'Confira se o worker de relatórios está rodando (npm run worker:relatorios).';
        return null;
      },
    };
  };
}
