/**
 * F3-B8: rotina `recorrencias` do worker do financeiro (`worker:financeiro`).
 *
 * A cada hora por empresa (marca de frequência do runtime), gera os títulos das recorrências ativas cuja
 * próxima data, menos os dias de antecedência, já chegou (hoje em Brasília). Cada recorrência numa
 * transação própria: ocorrência → título (FinanceLedgerService, origem 'recorrencia') → próxima data; erro
 * de uma não para as outras e entra no relatório só pelo código.
 *
 * Dados pelo papel dz23_app (DATABASE_URL, RLS da empresa da rodada): nenhum privilégio novo para
 * dz23_scheduler. Trilha como sistema (`sistema:recorrencias`) na transação de cada título.
 *
 * Junção (`scheduler/finance-jobs.ts`, coordenador):
 *   import { recurrencesFinanceJob } from '../finance/recurrences/recurrences.job.js';
 *   export const FINANCE_JOBS: readonly FinanceJob[] = [openFinanceSyncFinanceJob, recurrencesFinanceJob];
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { workerGenerationGate } from '../../billing/index.js';
import { ConfigService } from '../../config/config.service.js';
import { RECURRENCE_SYSTEM_ACTOR, RecurrencesService, postgresRecurrencesBackend } from './recurrences.service.js';

import type { FastifyRequest } from 'fastify';
import type { GenerationGate } from '../../billing/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { RecurrenceSystemAudit } from './recurrences.service.js';

export const RECURRENCES_JOB = 'recorrencias';
export const RECURRENCES_EVERY_MS = 60 * 60 * 1000;

export type RecurrencesJobRuntime = {
  /** Só a geração (o tipo da transação não importa aqui). */
  service: { generateDue: RecurrencesService['generateDue'] };
  audit: RecurrenceSystemAudit;
  /** A assinatura da empresa decide se a rotina gera. */
  generation?: GenerationGate;
};

/** Serviço no Postgres do worker (conexão do app) e a trilha como sistema, na empresa da rodada. */
export function defaultRecurrencesRuntime(ctx: FinanceJobContext, config: ConfigService = ConfigService.fromEnv(),
  generation: GenerationGate = workerGenerationGate(config, ctx.database)): RecurrencesJobRuntime {
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  // A trilha pede uma requisição: o worker usa uma sintética, sem sessão (actorKind: system).
  const systemRequest = { id: `worker:${RECURRENCES_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const service = new RecurrencesService({ backend: postgresRecurrencesBackend(ctx.database), now: () => ctx.now });
  return {
    service,
    generation,
    audit: (event, transaction) => recordAuditMaybeInForeignTransaction(trail, systemRequest,
      { ...event, scope: ctx.scope, actorKind: 'system', actorId: RECURRENCE_SYSTEM_ACTOR }, transaction),
  };
}

export function createRecurrencesJob(build: (ctx: FinanceJobContext) => RecurrencesJobRuntime): FinanceJob {
  return {
    name: RECURRENCES_JOB,
    everyMs: RECURRENCES_EVERY_MS,
    async run(ctx) {
      const runtime = build(ctx);
      // F3-FUSO: "hoje" da empresa (a geração vira o dia na meia-noite LOCAL dela).
      const report = await runtime.service.generateDue(ctx.scope, { now: ctx.now, timeZone: ctx.timeZone, audit: runtime.audit, checkpoint: ctx.checkpoint, generation: runtime.generation });
      if (report.failed > 0) {
        // Só códigos e contagens (nada de nome, valor ou mensagem de banco).
        ctx.logger.warn({ job: RECURRENCES_JOB, companyId: ctx.scope.companyId, failed: report.failed, codes: [...new Set(report.errors)].slice(0, 10) },
          'recorrências com falha ao gerar o título; a próxima rodada tenta de novo');
      }
      return { processed: report.processed, failed: report.failed };
    },
  };
}

export const recurrencesFinanceJob: FinanceJob = createRecurrencesJob((ctx) => defaultRecurrencesRuntime(ctx));
