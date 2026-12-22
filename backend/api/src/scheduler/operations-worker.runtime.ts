/**
 * F5-B3: motor do worker de operações (`worker:operacoes`) — as rotinas de estoque, caixa e ordem de serviço da F5
 * (`operations-jobs.ts`). Reaproveita o runtime do worker do financeiro da F3, como o fiscal da F4
 * (`finance-worker.runtime.ts`): por (rotina, empresa), lease de execução com renovação (`SchedulerLeaseCoordinator`),
 * marca de frequência no mesmo `scheduler_leases`, fuso da empresa (`ctx.today`), erro de uma (rotina, empresa) sem parar
 * as outras, saúde por rotina e empresa, e a regra do `finance-job-degraded.ts`: falha "de saúde"
 * (`FinanceJobDegradedError`) NÃO devolve a marca de frequência — a próxima tentativa vem no intervalo normal da rotina, não
 * a cada tick.
 *
 * Acréscimo da F5 (só neste worker): uma rotina que falha com erro COMUM (banco fora, exceção) devolve a marca e tenta de
 * novo no tick seguinte — mas a 3ª falha comum SEGUIDA da mesma (rotina, empresa) vira degradada (mantém a marca): o
 * cartão de saúde fica "degradado" (3 seguidas, `FINANCE_WORKER_DEGRADED_AFTER`) e não há laço apertado de minuto em minuto.
 * Sucesso zera a contagem.
 *
 * Chaves de lease: `finance:<rotina>:<inquilino>:<empresa>` (o prefixo é o do runtime; os nomes das rotinas de operações
 * não colidem com os do financeiro nem com os do fiscal — conferido em `operations-worker.test.ts`).
 */
import { FinanceJobDegradedError, isFinanceJobDegraded } from './finance-job-degraded.js';
import { FinanceWorkerRuntime, financeWorkerJobHealth, parseFinanceWorkerArgs } from './finance-worker.runtime.js';

import type { AuditRequest } from '../audit-trail/audit-trail.service.js';
import type { ProviderHealth } from '../integrations/provider-health.types.js';
import type { ProviderHealthEntryFactory, ProviderMode, StoredProviderHealth } from '../integrations/health/registry.js';
import type { FinanceJob, FinanceWorkerArgs, FinanceWorkerDeps } from './finance-worker.runtime.js';

export type OperationsJob = FinanceJob;
export type OperationsWorkerDeps = FinanceWorkerDeps;
export type OperationsWorkerArgs = FinanceWorkerArgs;

/** Falhas comuns seguidas da mesma (rotina, empresa) até virar degradada (a mesma conta do cartão de saúde). */
export const OPERATIONS_DEGRADE_AFTER_FAILURES = 3;

/**
 * Envolve a rotina: conta as falhas comuns seguidas por empresa; a N-ésima vira `FinanceJobDegradedError` com o MESMO código
 * (a saúde mostra o código de verdade e o worker mantém a marca de frequência). Sucesso ou falha já degradada zeram a conta.
 */
export function degradeAfterRepeatedFailures(job: OperationsJob, after = OPERATIONS_DEGRADE_AFTER_FAILURES): OperationsJob {
  const failures = new Map<string, number>();
  return {
    ...job,
    async run(ctx) {
      const key = `${ctx.scope.tenantId}\u0000${ctx.scope.companyId}`;
      try {
        const result = await job.run(ctx);
        failures.delete(key);
        return result;
      } catch (error) {
        if (isFinanceJobDegraded(error)) {
          failures.delete(key);
          throw error;
        }
        const count = (failures.get(key) ?? 0) + 1;
        if (count < after) {
          failures.set(key, count);
          throw error;
        }
        failures.delete(key);
        const code = (error as { code?: unknown } | null)?.code;
        throw new FinanceJobDegradedError(typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'OPERATIONS_JOB_FAILED',
          `A rotina "${job.name}" falhou ${count} vezes seguidas nesta empresa; tenta de novo no intervalo normal dela.`);
      }
    },
  };
}

export class OperationsWorkerRuntime extends FinanceWorkerRuntime {
  constructor(deps: OperationsWorkerDeps) {
    super({ ...deps, jobs: deps.jobs.map((job) => degradeAfterRepeatedFailures(job)) });
  }
}

/** `--once`, `--force`, `--job=<nome>`, `--company=<id>`, `--tenant=<id>`, `--interval-ms=<ms>` (os mesmos do financeiro e do fiscal). */
export function parseOperationsWorkerArgs(argv: readonly string[]): OperationsWorkerArgs {
  return parseFinanceWorkerArgs(argv);
}

/**
 * Requisição sintética da trilha das rotinas (sem sessão, sem IP): a trilha grava `actorKind: system` e o ator do sistema
 * que a rotina passa. Um lugar só para as rotinas da F5. FIX-F5-O3 (B4): o tipo mínimo que a trilha lê (`AuditRequest`), sem
 * cast nem objeto sem protótipo.
 */
export function workerAuditRequest(id: string): AuditRequest {
  return { id, ip: undefined, authenticated: false };
}

/**
 * FIX-F5-O3 (B6): a rodada do laço não se sobrepõe — se a anterior ainda roda quando o intervalo vence, a nova é pulada
 * (`'em_andamento'`) em vez de abrir outra rodada em paralelo. FIX-F5-O3b (B3): `onFirstSkip` é chamado UMA vez por rodada
 * longa (na primeira rodada pulada), não a cada intervalo — o log `tick_skipped` não enche enquanto a rodada demora.
 */
export function nonOverlappingTick<T>(tick: () => Promise<T>, options: { onFirstSkip?: () => void } = {}): () => Promise<T | 'em_andamento'> {
  let running = false;
  let skipped = false;
  return async () => {
    if (running) {
      if (!skipped) {
        skipped = true;
        options.onFirstSkip?.();
      }
      return 'em_andamento';
    }
    running = true;
    skipped = false;
    try {
      return await tick();
    } finally {
      running = false;
    }
  };
}

/* ------------------------------------------------------------------------------------------------
 * Saúde (cartão "Rotinas de estoque, caixa e OS"; junção em integrations/health/index.ts)
 * ---------------------------------------------------------------------------------------------- */

export const OPERATIONS_WORKER_HEALTH_PREFIX = 'worker:';

type JobState = { job: string; consecutiveFailures: number; lastSuccessAt: string | null; checkedAt: string | null };

function summarize(states: readonly JobState[], checkedAt: string): ProviderHealth | null {
  if (states.length === 0) return null;
  const worst = [...states].sort((left, right) => right.consecutiveFailures - left.consecutiveFailures || left.job.localeCompare(right.job))[0]!;
  const latest = states.map((state) => state.checkedAt).filter((at): at is string => at !== null).sort().at(-1) ?? checkedAt;
  if (worst.consecutiveFailures >= OPERATIONS_DEGRADE_AFTER_FAILURES) {
    return { status: 'degradado', checkedAt: latest, latencyMs: null, message: `A rotina "${worst.job}" falhou ${worst.consecutiveFailures} vezes seguidas.` };
  }
  if (worst.consecutiveFailures > 0) {
    return { status: 'ok', checkedAt: latest, latencyMs: null, message: `As rotinas rodam; "${worst.job}" falhou ${worst.consecutiveFailures} vez(es) e tenta de novo.` };
  }
  return { status: 'ok', checkedAt: latest, latencyMs: null, message: `${states.length} rotina(s) de estoque, caixa e ordem de serviço rodando sem falha.` };
}

/**
 * Fábrica do cartão de saúde das rotinas de operações. A saúde vem do BANCO (o worker grava `worker:<rotina>` por empresa em
 * `provider_health_checks` pela mesma função do financeiro, `postgresFinanceWorkerHealthSink`) e, no mesmo processo, da
 * memória do runtime. Mostra sempre a PIOR rotina; 3 falhas seguidas → `degradado`. Nada de rede.
 */
export function createOperationsWorkerHealthEntry(jobNames: () => readonly string[]): ProviderHealthEntryFactory {
  return (deps) => {
    const fromRows = (rows: readonly StoredProviderHealth[]): JobState[] => rows
      .filter((row) => row.providerId.startsWith(OPERATIONS_WORKER_HEALTH_PREFIX) && jobNames().includes(row.providerId.slice(OPERATIONS_WORKER_HEALTH_PREFIX.length)))
      .map((row) => ({ job: row.providerId.slice(OPERATIONS_WORKER_HEALTH_PREFIX.length), consecutiveFailures: row.consecutiveFailures, lastSuccessAt: row.lastSuccessAt, checkedAt: row.checkedAt }));
    return {
      id: 'rotinas-operacoes',
      name: 'Rotinas automáticas de estoque, caixa e ordem de serviço',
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
        return summarize([...byJob.values()], checkedAt)
          ?? { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'As rotinas de estoque, caixa e ordem de serviço ainda não rodaram nesta empresa.' };
      },
      fromStored(rows) {
        const health = summarize(fromRows(rows), new Date(0).toISOString());
        if (!health) return null;
        const states = fromRows(rows);
        const successes = states.map((state) => state.lastSuccessAt).filter((at): at is string => at !== null).sort();
        return { health, lastSuccessAt: successes.length === states.length ? (successes[0] ?? null) : (successes.at(-1) ?? null) };
      },
      nextAction(mode, health) {
        if (mode === 'desligado') return 'Nenhuma rotina de operações ligada.';
        if (health?.status === 'degradado') return 'Uma rotina de estoque, caixa ou ordem de serviço está falhando seguidas vezes nesta empresa; avise o suporte do DZ23.';
        if (!health || health.status === 'nao_configurado') return 'Confira se o worker de operações está rodando (npm run worker:operacoes).';
        return null;
      },
    };
  };
}
