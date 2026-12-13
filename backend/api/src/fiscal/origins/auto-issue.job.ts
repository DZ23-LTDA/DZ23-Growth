/**
 * F4-H2: rotina `emissao-automatica` do worker fiscal (`worker:fiscal`, `scheduler/fiscal.main.ts`).
 *
 * A cada 2 min, por empresa (lease e marca de frequência do runtime da F3), roda o consumidor `fiscal` do log contábil
 * (`FiscalAutoIssueConsumer`). Só emite onde o dono ligou a emissão automática, com a autorização permanente vigente gravada
 * em cada nota (regra 6). Sem as peças da emissão ligadas (`useFiscalAutoIssueRuntime`, chamado pelo `fiscal.main.ts`), não faz
 * nada. O log não leva nome, documento, chave de acesso nem valor de cliente.
 */
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';

import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { FiscalActorContext } from '../issuance/fiscal-document.types.js';
import type { FiscalAutoIssueConsumer } from './auto-issue.consumer.js';
import type { AutoIssueAudit } from './auto-issue.types.js';

export const FISCAL_AUTO_ISSUE_JOB = 'emissao-automatica';
export const FISCAL_AUTO_ISSUE_EVERY_MS = 2 * 60_000;

export interface FiscalAutoIssueJobRuntime {
  consumer: Pick<FiscalAutoIssueConsumer<unknown>, 'run'>;
  audit: AutoIssueAudit;
  issueAudit: FiscalActorContext['audit'];
}

/**
 * FIX-O18 (S1): o cursor parou num evento com erro. FIX-O19 (T1): falha "de saúde" (`FinanceJobDegradedError`) — o worker mantém a
 * marca de frequência e a próxima rodada vem em `FISCAL_AUTO_ISSUE_EVERY_MS`, não a cada tick.
 */
export class AutoIssueJobError extends FinanceJobDegradedError {
  declare readonly code: 'FISCAL_AUTO_ISSUE_RETRYING';

  constructor(failed: number) {
    super('FISCAL_AUTO_ISSUE_RETRYING', `A emissão automática parou em ${failed} evento(s) com erro e tenta de novo na próxima rodada.`);
    this.name = 'AutoIssueJobError';
  }
}

export function createFiscalAutoIssueJob(runtime: (ctx: FinanceJobContext) => Promise<FiscalAutoIssueJobRuntime | null>): FinanceJob {
  return {
    name: FISCAL_AUTO_ISSUE_JOB,
    everyMs: FISCAL_AUTO_ISSUE_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await built.consumer.run(ctx.scope, { audit: built.audit, issueAudit: built.issueAudit });
      // FIX-O18 (S1): o cursor parado por erro (passageiro do banco, ou ainda nas tentativas) deixa a rotina com falha na saúde
      // (o que a rodada conseguiu já ficou gravado). Parado só esperando a reconsulta de uma nota ("pode ter saído") não é falha.
      // FIX-O21 (Q1): só o cursor parado POR ERRO (`stoppedByError`); um erro que já virou pendência (cursor andou) somado a uma
      // parada em nota "processando" na mesma rodada não é falha, e o processado volta.
      if (report.stoppedByError) throw new AutoIssueJobError(report.failed);
      return { processed: report.processed, failed: report.failed };
    },
  };
}

type RuntimeFactory = (ctx: FinanceJobContext) => Promise<FiscalAutoIssueJobRuntime | null>;
const factory: { current: RuntimeFactory } = { current: async () => null };

/** Liga as peças da emissão ao worker (`fiscal.main.ts` chama antes da primeira rodada). */
export function useFiscalAutoIssueRuntime(next: RuntimeFactory): void {
  factory.current = next;
}

export const fiscalAutoIssueJob: FinanceJob = createFiscalAutoIssueJob((ctx) => factory.current(ctx));
