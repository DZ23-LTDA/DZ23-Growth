/**
 * F5-D4: rotina `reconsulta-tef` do worker de operações (`worker:operacoes`, criado pela B3), a cada minuto por empresa.
 *
 * Consulta na maquininha (só LEITURA, pela chave do DZ23) as cobranças `pendente`/`incerta` cuja próxima consulta venceu —
 * 1, 2 e 5 min depois da incerteza, depois a cada 5 min; aos 30 min grava o alerta (`pos.tef.alerta`) e passa a consultar a
 * cada 30 min — e grava o resultado pelo mesmo caminho da tela (`TefService.check`). Nada é cobrado nem desfeito aqui: só se
 * registra o que a maquininha já fez. Erro de uma cobrança não para as outras; no máximo 50 por rodada.
 * Terminou com cobrança aberta há mais de 30 min → `FinanceJobDegradedError` (a saúde degrada sem laço apertado: a marca de
 * frequência é mantida).
 *
 * Dados pelo papel dz23_app (DATABASE_URL, RLS da empresa da rodada e de todas as unidades dela); nenhum privilégio novo para
 * dz23_scheduler. Trilha como `sistema:reconsulta-tef` na transação de cada mudança. Sem provedor (TEF_PROVIDER=nenhum, o
 * padrão): não faz nada.
 *
 * Junção (`scheduler/operations-jobs.ts`, criado pela B3):
 *   import { tefRecheckOperationsJob } from '../pos/tef/tef-recheck.job.js';
 *   … acrescentar `tefRecheckOperationsJob` na lista de rotinas de operações.
 */
import { ConfigService } from '../../config/config.service.js';
import { transactionalFinanceAuditWriter } from '../../finance/pos-finance-ledger.service.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { createCardTerminalProvider } from './tef-simulator.adapter.js';
import { TEF_SYSTEM_ACTOR, TefService, postgresTefBackend } from './tef.service.js';

import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { TefEnvValues } from './tef-env.js';
import type { RecheckReport, TefAuditWriter } from './tef.service.js';
import type { TefScope } from './tef.types.js';

export const TEF_RECHECK_JOB = 'reconsulta-tef';
export const TEF_RECHECK_EVERY_MS = 60_000;

/** O que a rotina usa (o teste injeta um falso ou o serviço em memória). */
export interface TefRecheckRuntime {
  recheckDue(scope: TefScope, options: { audit: TefAuditWriter; checkpoint?: () => Promise<void> }): Promise<RecheckReport>;
  audit: TefAuditWriter;
}

/** Lê o ambiente validado sem depender de `config/env.ts` já conhecer as chaves do TEF (a junção do `env.ts` as acrescenta). */
export function tefEnvOf(raw: Readonly<Record<string, unknown>>): TefEnvValues {
  const provider = raw.TEF_PROVIDER;
  return {
    NODE_ENV: typeof raw.NODE_ENV === 'string' ? raw.NODE_ENV : undefined,
    TEF_PROVIDER: provider === 'simulador' ? 'simulador' : 'nenhum',
    TEF_SIMULATOR_URL: typeof raw.TEF_SIMULATOR_URL === 'string' ? raw.TEF_SIMULATOR_URL : undefined,
  };
}

export function defaultTefRecheckRuntime(ctx: FinanceJobContext): TefRecheckRuntime | null {
  const provider = createCardTerminalProvider(tefEnvOf(ConfigService.fromEnv().env));
  if (!provider) return null;
  const systemAudit = transactionalFinanceAuditWriter();
  const service = new TefService({ backend: postgresTefBackend(ctx.database), provider, now: () => ctx.now });
  const audit: TefAuditWriter = async (event, transaction) => {
    // Sem transação não grava (como as rotinas do financeiro): a mudança e a trilha vão juntas.
    if (!transaction) return;
    await systemAudit(event, transaction, { actorId: TEF_SYSTEM_ACTOR, access: 'system', via: 'pdv' });
  };
  return { recheckDue: (scope, options) => service.recheckDue(scope, options), audit };
}

export function createTefRecheckJob(build: (ctx: FinanceJobContext) => TefRecheckRuntime | null): FinanceJob {
  return {
    name: TEF_RECHECK_JOB,
    everyMs: TEF_RECHECK_EVERY_MS,
    async run(ctx) {
      let runtime: TefRecheckRuntime | null;
      try {
        runtime = build(ctx);
      } catch (error) {
        // Configuração perigosa (simulador em produção, URL fora do loopback): falha a rotina com o código.
        throw Object.assign(new Error('TEF_RECHECK_CONFIG_INVALID'), {
          code: error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'TEF_RECHECK_CONFIG_INVALID',
        });
      }
      if (!runtime) return { processed: 0, failed: 0 };
      const report = await runtime.recheckDue(ctx.scope, { audit: runtime.audit, checkpoint: ctx.checkpoint });
      if (report.checked > 0 || report.errors.length > 0) {
        ctx.logger.info({
          job: TEF_RECHECK_JOB, checked: report.checked, resolved: report.resolved, stillOpen: report.stillOpen, alerted: report.alerted,
          codes: [...new Set(report.errors)],
        }, 'reconsulta de cobranças no cartão');
      }
      if (report.overdue > 0) {
        throw new FinanceJobDegradedError('TEF_UNCERTAIN_OVERDUE',
          `${report.overdue} cobrança(s) no cartão sem resultado há mais de 30 minutos: confira na maquininha e no extrato da adquirente.`);
      }
      return { processed: report.resolved, failed: report.errors.length };
    },
  };
}

export const tefRecheckOperationsJob: FinanceJob = createTefRecheckJob(defaultTefRecheckRuntime);
