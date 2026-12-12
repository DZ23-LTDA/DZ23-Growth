/**
 * F4-H2: rotina `emissao-automatica` do worker fiscal (`worker:fiscal`, `scheduler/fiscal.main.ts`).
 *
 * A cada 2 min, por empresa (lease e marca de frequência do runtime da F3), roda o consumidor `fiscal` do log contábil
 * (`FiscalAutoIssueConsumer`). Só emite onde o dono ligou a emissão automática, com a autorização permanente vigente gravada
 * em cada nota (regra 6). Sem as peças da emissão ligadas (`useFiscalAutoIssueRuntime`, chamado pelo `fiscal.main.ts`), não faz
 * nada. O log não leva nome, documento, chave de acesso nem valor de cliente.
 */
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

export function createFiscalAutoIssueJob(runtime: (ctx: FinanceJobContext) => Promise<FiscalAutoIssueJobRuntime | null>): FinanceJob {
  return {
    name: FISCAL_AUTO_ISSUE_JOB,
    everyMs: FISCAL_AUTO_ISSUE_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await built.consumer.run(ctx.scope, { audit: built.audit, issueAudit: built.issueAudit });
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
