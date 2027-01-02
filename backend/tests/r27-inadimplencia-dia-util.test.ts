import { describe, expect, it } from 'vitest';

import { nextBankingDay } from '../shared/src/banking-calendar.js';
import { OVERDUE_NOTE } from '../shared/src/report-metric-texts.js';
import { overdueCutoff } from '../api/src/finance/ledger/ledger.types.js';
import { INDICATORS_METRICS } from '../api/src/reports/catalog/metrics/indicadores.metrics.js';
import { OVERDUE_BANKING_DAY_SINCE, overdueThrough } from '../api/src/reports/library/overdue-rule.js';

/*
 * PEND-217: a inadimplência dos indicadores usa o mesmo "vencido" do resumo e do financeiro (vencimento em dia sem expediente bancário
 * espera o próximo dia útil) nas posições a partir de 01/01/2027. A posição de antes fica com a regra em que o mês foi fechado.
 */
const day = (from: string, offset: number): string => new Date(Date.parse(`${from}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

describe('PEND-217: até que vencimento a parcela já conta como vencida', () => {
  it('posição de 2026: a véspera, como nos meses já fechados', () => {
    for (let offset = 0; offset < 365; offset += 1) expect(overdueThrough(day('2026-01-01', offset))).toBe(day('2025-12-31', offset));
  });

  it('posição de 2027 em diante: o corte do financeiro, dia a dia', () => {
    for (let offset = 0; offset < 730; offset += 1) {
      const position = day(OVERDUE_BANKING_DAY_SINCE, offset);
      const through = overdueThrough(position);
      expect(through).toBe(overdueCutoff(position));
      // O corte separa certo: o último vencido já passou do seu dia útil, e o dia seguinte ainda não.
      expect(nextBankingDay(through) < position).toBe(true);
      expect(nextBankingDay(day(through, 1)) < position).toBe(false);
    }
  });

  it('vencimento no sábado 02/01/2027: em dia até a segunda 04/01, vencido na terça 05/01', () => {
    expect(['2027-01-03', '2027-01-04', '2027-01-05'].map((position) => overdueThrough(position) >= '2027-01-02')).toEqual([false, false, true]);
  });

  it('a métrica diz a regra e a data em que ela começou', () => {
    expect(OVERDUE_NOTE).toMatch(/próximo dia útil.*01\/01\/2027/su);
    expect(INDICATORS_METRICS.find((metric) => metric.key === 'inadimplencia_bp')?.limitations).toContain(OVERDUE_NOTE);
  });
});