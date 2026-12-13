/**
 * F4-D4: motor do worker fiscal (`worker:fiscal`). Reaproveita o runtime do worker do financeiro da F3
 * (`finance-worker.runtime.ts`): por rotina e empresa, lease de execução com renovação (`SchedulerLeaseCoordinator`),
 * marca de frequência no mesmo `scheduler_leases`, fuso da empresa, erro de uma (rotina, empresa) sem parar as outras e
 * relatório só com códigos e contagens. As rotinas fiscais ficam em `fiscal-jobs.ts` (junção: cada tarefa da F4 com
 * rotina entrega a linha).
 *
 * As chaves de lease levam o nome da rotina (`finance:reconsulta-fiscal:<inquilino>:<empresa>`); os nomes das rotinas
 * fiscais não colidem com os do financeiro (o runtime recusa nome repetido na mesma lista, e as listas são separadas).
 */
import { FinanceWorkerRuntime, parseFinanceWorkerArgs } from './finance-worker.runtime.js';

import type { FinanceJob, FinanceWorkerArgs, FinanceWorkerDeps } from './finance-worker.runtime.js';

export type FiscalJob = FinanceJob;
export type FiscalWorkerDeps = FinanceWorkerDeps;
export type FiscalWorkerArgs = FinanceWorkerArgs;

export class FiscalWorkerRuntime extends FinanceWorkerRuntime {}

/** `--once`, `--force`, `--job=<nome>`, `--company=<id>`, `--tenant=<id>`, `--interval-ms=<ms>` (os mesmos do financeiro). */
export function parseFiscalWorkerArgs(argv: readonly string[]): FiscalWorkerArgs {
  return parseFinanceWorkerArgs(argv);
}
