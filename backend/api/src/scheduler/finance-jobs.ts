/**
 * F3-F2: rotinas do worker do financeiro (`worker:financeiro`). ARQUIVO DE JUNÇÃO: cada tarefa da F3
 * que cria uma rotina entrega ao coordenador UMA linha (import + item na lista), por exemplo:
 *
 *   import { recurrencesFinanceJob } from '../finance/recurrences/recurrences.job.js';
 *   export const FINANCE_JOBS: readonly FinanceJob[] = [recurrencesFinanceJob];
 *
 * Nome em kebab-case e único (`recorrencias`, `open-finance-sync`, `dda-sync`,
 * `pix-automatico-agendamento`, `regua-cobranca`, `cobranca-reconsulta-pagamento`, `conferencia-pagamentos`); `everyMs` entre 1 min e 31 dias; a régua usa
 * `notBeforeHour: 8`. O runtime recusa rotina inválida ou repetida ao subir.
 */
import { openFinanceSyncFinanceJob } from '../banking/connections/open-finance-sync.job.js';
import { recurrencesFinanceJob } from '../finance/recurrences/recurrences.job.js';
import { chargeCancelRetryFinanceJob } from '../payments/webhooks/charge-cancel-retry.job.js';
import { paymentsReconciliationFinanceJob } from '../payments/reconciliation/payments-reconciliation.job.js';
import { paymentRecheckFinanceJob } from '../payments/webhooks/payment-recheck.job.js';
import { pixAutomaticoFinanceJob } from '../payments/mandates/mandate-charges.job.js';
import { batchRecheckFinanceJob } from '../payments/batches/batch-recheck.job.js';
import { ddaSyncFinanceJob } from '../banking/dda/dda-sync.job.js';
import { reguaCobrancaFinanceJob } from '../dunning/dunning.job.js';

import type { FinanceJob } from './finance-worker.runtime.js';
import { PRIVACY_JOBS } from './privacy-jobs.js';
import { statementPdfExpiryFinanceJob } from '../banking/statements/statement-pdf-expiry.job.js';

export const FINANCE_JOBS: readonly FinanceJob[] = [openFinanceSyncFinanceJob, recurrencesFinanceJob, chargeCancelRetryFinanceJob, pixAutomaticoFinanceJob,
  batchRecheckFinanceJob, ddaSyncFinanceJob, reguaCobrancaFinanceJob, paymentRecheckFinanceJob, paymentsReconciliationFinanceJob, statementPdfExpiryFinanceJob, ...PRIVACY_JOBS];
