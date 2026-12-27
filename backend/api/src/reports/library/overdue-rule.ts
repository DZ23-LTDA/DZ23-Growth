import { BANKING_DAY_RULE_SINCE } from '../../../../shared/src/finance.js';
import { overdueCutoff } from '../../finance/ledger/ledger.types.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';

/**
 * PEND-217: desde quando a inadimplência espera o próximo dia útil, como o resumo e o financeiro. A posição de antes desta data fica com a
 * regra em que o mês foi fechado (vencida já no dia seguinte ao vencimento): relatório de mês fechado não muda.
 */
export const OVERDUE_BANKING_DAY_SINCE: BusinessDate = BANKING_DAY_RULE_SINCE;

/** Último vencimento que já conta como vencido na posição `positionDate`. */
export function overdueThrough(positionDate: BusinessDate): BusinessDate {
  if (positionDate >= OVERDUE_BANKING_DAY_SINCE) return overdueCutoff(positionDate);
  return new Date(Date.parse(`${positionDate}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}