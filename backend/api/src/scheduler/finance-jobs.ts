/**
 * F3-F2: rotinas do worker do financeiro (`worker:financeiro`). ARQUIVO DE JUNÇÃO: cada tarefa da F3
 * que cria uma rotina entrega ao coordenador UMA linha (import + item na lista), por exemplo:
 *
 *   import { recurrencesFinanceJob } from '../finance/recurrences/recurrences.job.js';
 *   export const FINANCE_JOBS: readonly FinanceJob[] = [recurrencesFinanceJob];
 *
 * Nome em kebab-case e único (`recorrencias`, `open-finance-sync`, `dda-sync`,
 * `pix-automatico-agendamento`, `regua-cobranca`); `everyMs` entre 1 min e 31 dias; a régua usa
 * `notBeforeHour: 8`. O runtime recusa rotina inválida ou repetida ao subir.
 */
import { openFinanceSyncFinanceJob } from '../banking/connections/open-finance-sync.job.js';

import type { FinanceJob } from './finance-worker.runtime.js';

export const FINANCE_JOBS: readonly FinanceJob[] = [openFinanceSyncFinanceJob];
