/**
 * F3-F1: saúde das rotinas do financeiro (`worker:financeiro`, F2). O worker roda em outro processo,
 * então a saúde que a API mostra vem do BANCO: o worker grava uma linha `worker:<rotina>` por empresa em
 * `provider_health_checks` pela função `dz23_private.f3_record_finance_worker_health` (só o papel do
 * agendador executa; ver `postgresFinanceWorkerHealthSink`). No mesmo processo (desenvolvimento e
 * testes) também vale a memória do runtime (`financeWorkerJobHealth`, por rotina E empresa).
 * Regra: 3 ou mais falhas seguidas numa rotina → `degradado` (a conferência dos pagamentos, na primeira); mostra sempre a PIOR rotina. Nada de rede.
 */
import { sql } from 'drizzle-orm';

import { PAYMENTS_RECONCILIATION_JOB } from '../../../payments/reconciliation/payments-reconciliation.job.js';
import { FINANCE_JOBS } from '../../../scheduler/finance-jobs.js';
import { financeWorkerJobHealth } from '../../../scheduler/finance-worker.runtime.js';

import type { FinanceCompaniesClient, FinanceWorkerHealthRecord } from '../../../scheduler/finance-worker.runtime.js';
import type { ProviderHealth } from '../../provider-health.types.js';
import type { ProviderHealthEntryFactory, ProviderMode, StoredProviderHealth } from '../registry.js';

export const FINANCE_WORKER_HEALTH_PREFIX = 'worker:';
export const FINANCE_WORKER_DEGRADED_AFTER = 3;
/** Rotina diária que avisa diferença de dinheiro: esperar três dias esconderia a diferença. */
const DEGRADED_AFTER_BY_JOB: Readonly<Record<string, number>> = { [PAYMENTS_RECONCILIATION_JOB]: 1 };
const isDegraded = (state: JobState) => state.consecutiveFailures >= (DEGRADED_AFTER_BY_JOB[state.job] ?? FINANCE_WORKER_DEGRADED_AFTER);

type JobState = { job: string; consecutiveFailures: number; lastSuccessAt: string | null; checkedAt: string | null };

function summarize(states: readonly JobState[], checkedAt: string): { health: ProviderHealth; lastSuccessAt: string | null } | null {
  if (states.length === 0) return null;
  const worst = [...states].sort((left, right) => Number(isDegraded(right)) - Number(isDegraded(left)) || right.consecutiveFailures - left.consecutiveFailures || left.job.localeCompare(right.job))[0]!;
  const successes = states.map((state) => state.lastSuccessAt).filter((at): at is string => at !== null).sort();
  const lastSuccessAt = successes.length === states.length ? successes[0]! : (successes.at(-1) ?? null);
  const latest = states.map((state) => state.checkedAt).filter((at): at is string => at !== null).sort().at(-1) ?? checkedAt;
  if (isDegraded(worst)) {
    if (worst.job === PAYMENTS_RECONCILIATION_JOB) {
      return { health: { status: 'degradado', checkedAt: latest, latencyMs: null,
        message: 'A conferência dos pagamentos achou diferença entre o provedor, o sistema e o extrato, ou não conseguiu conferir tudo. Nada foi corrigido: veja a trilha.' }, lastSuccessAt };
    }
    return { health: { status: 'degradado', checkedAt: latest, latencyMs: null, message: `A rotina "${worst.job}" falhou ${worst.consecutiveFailures} vezes seguidas.` }, lastSuccessAt };
  }
  if (worst.consecutiveFailures > 0) {
    return { health: { status: 'ok', checkedAt: latest, latencyMs: null, message: `As rotinas rodam; "${worst.job}" falhou ${worst.consecutiveFailures} vez(es) e tenta de novo na próxima rodada.` }, lastSuccessAt };
  }
  return { health: { status: 'ok', checkedAt: latest, latencyMs: null, message: `${states.length} rotina(s) do financeiro rodando sem falha.` }, lastSuccessAt };
}

function fromRows(rows: readonly StoredProviderHealth[]): JobState[] {
  return rows
    .filter((row) => row.providerId.startsWith(FINANCE_WORKER_HEALTH_PREFIX))
    .map((row) => ({ job: row.providerId.slice(FINANCE_WORKER_HEALTH_PREFIX.length), consecutiveFailures: row.consecutiveFailures, lastSuccessAt: row.lastSuccessAt, checkedAt: row.checkedAt }));
}

export const financeWorkerHealthEntry: ProviderHealthEntryFactory = (deps) => {
  const jobs = deps.workerJobs ?? FINANCE_JOBS.map((job) => job.name);
  return {
    id: 'rotinas-financeiro',
    name: 'Rotinas automáticas do financeiro',
    group: 'financeiro',
    async mode(): Promise<ProviderMode> {
      return jobs.length === 0 ? 'desligado' : 'real';
    },
    async check(scope): Promise<ProviderHealth> {
      const checkedAt = (deps.now?.() ?? new Date()).toISOString();
      if (jobs.length === 0) return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Nenhuma rotina automática do financeiro ligada ainda.' };
      const byJob = new Map<string, JobState>();
      for (const state of fromRows((await deps.workerRows?.(scope)) ?? [])) byJob.set(state.job, state);
      // Mesmo processo: a memória do runtime (por rotina e empresa) vale quando é mais grave.
      for (const local of financeWorkerJobHealth(scope)) {
        const stored = byJob.get(local.job);
        if (!stored || local.consecutiveFailures > stored.consecutiveFailures) {
          byJob.set(local.job, { job: local.job, consecutiveFailures: local.consecutiveFailures, lastSuccessAt: local.lastSuccessAt, checkedAt: local.lastFailureAt ?? local.lastSuccessAt });
        }
      }
      const summary = summarize([...byJob.values()].filter((state) => jobs.includes(state.job)), checkedAt);
      return summary?.health ?? { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'As rotinas ainda não rodaram nesta empresa.' };
    },
    fromStored(rows) {
      return summarize(fromRows(rows).filter((state) => jobs.includes(state.job)), new Date(0).toISOString());
    },
    nextAction(mode, health) {
      if (mode === 'desligado') return 'As rotinas automáticas (recorrências, extratos, régua) chegam com as próximas entregas do financeiro.';
      if (health?.status === 'degradado') return 'Uma rotina está falhando seguidas vezes nesta empresa; avise o suporte do DZ23.';
      if (!health || health.status === 'nao_configurado') return 'Confira se o worker do financeiro está rodando (npm run worker:financeiro).';
      return null;
    },
  };
};

/**
 * Gravador para o `onHealth` do runtime: chama a função SECURITY DEFINER com o papel do agendador
 * (`DATABASE_SCHEDULER_URL`). A função confere a empresa do inquilino e conta as falhas seguidas no banco.
 */
export function postgresFinanceWorkerHealthSink(client: FinanceCompaniesClient): (record: FinanceWorkerHealthRecord) => Promise<void> {
  return async (record) => {
    await client.execute(sql`SELECT dz23_private.f3_record_finance_worker_health(${record.scope.tenantId}, ${record.scope.companyId}, ${record.job}, ${record.ok}, ${record.at.toISOString()}::timestamptz)`);
  };
}
