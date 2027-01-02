import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG, metricByKey } from '../api/src/reports/catalog/index.js';
import { COMPARADOS, FORA_DA_COMPARACAO } from './helpers/mesmo-numero.js';

/*
 * PEND-231: todo número de dinheiro e todo percentual do catálogo ou é comparado entre os lugares onde aparece, ou tem o motivo escrito e o
 * teste que o confere. Métrica nova sem uma das duas coisas reprova aqui, sem precisar de banco.
 */
const money = METRIC_CATALOG.filter((metric) => metric.unit === 'centavos' || metric.unit === 'pontos_base').map((metric) => metric.key).sort();

describe('PEND-231: o mesmo número em todo lugar, lista completa', () => {
  it('nenhum número de dinheiro fica fora da lista, sobra ou aparece nas duas', () => {
    expect([...Object.keys(COMPARADOS), ...Object.keys(FORA_DA_COMPARACAO)].sort()).toEqual(money);
  });

  it.each(Object.entries(FORA_DA_COMPARACAO))('%s: tem motivo e o teste citado o confere', (_key, { motivo, teste, cita }) => {
    expect(motivo.length).toBeGreaterThan(20);
    expect(readFileSync(new URL(`./${teste}`, import.meta.url), 'utf8')).toContain(cita);
  });

  it('imposto e comissão têm nome, definição e período próprios', () => {
    const tax = metricByKey('impostos_cobrados_cliente');
    expect([tax.label, tax.unit, tax.basis]).toEqual(['Impostos cobrados do cliente', 'centavos', 'emissao']);
    expect(tax.formula).toMatch(/Total cobrado nas vendas.*Faturamento/u);
    expect(tax.limitations.join(' ')).toMatch(/não é o imposto que a empresa vai pagar/iu);
    const commission = metricByKey('comissoes_previstas');
    expect([commission.label, commission.unit, commission.basis]).toEqual(['Comissões previstas', 'centavos', 'emissao']);
    expect(commission.limitations.join(' ')).toMatch(/não é o que já pode ser pago/iu);
    expect(commission.revealedBy).toEqual([{ resource: 'commissions', action: 'view' }]);
  });
});