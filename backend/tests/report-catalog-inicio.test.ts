import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { CUSTOMER_HEALTH_METRICS, INICIO_METRICS } from '../api/src/reports/catalog/metrics/inicio.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { DashboardService } from '../api/src/dashboard/dashboard.service.js';

/*
 * F6-I2 (REQ-F6-040, REQ-F6-038): as métricas do Início (e da Inteligência operacional) no catálogo, com origem, fórmula e
 * limitações, SEM mudar o cálculo; e a pontuação da saúde do cliente, sempre como estimativa.
 */
const OWN = [...INICIO_METRICS, ...CUSTOMER_HEALTH_METRICS];
const byKey = new Map(OWN.map((metric) => [metric.key, metric]));

describe('F6-I2: métricas do Início no catálogo', () => {
  it('as chaves são exatamente as que o Início devolve hoje', async () => {
    const service = new DashboardService({ listAll: async () => [] });
    const summary = await service.summary({ tenantId: 't-SINTETICO', companyId: 'c-SINTETICO', from: new Date('2026-12-01T03:00:00Z'), to: new Date('2026-12-21T15:00:00Z'),
      timezone: 'America/Sao_Paulo', page: 1, pageSize: 10 });
    expect(INICIO_METRICS.map((metric) => metric.key).sort()).toEqual(summary.metrics.map((metric) => metric.key).sort());
    expect(INICIO_METRICS).toHaveLength(6);
  });

  it('o catálogo inteiro com elas passa no validateCatalog (chaves e rótulos únicos)', () => {
    const others = METRIC_CATALOG.filter((metric) => !byKey.has(metric.key));
    expect(validateCatalog([...others, ...OWN])).toEqual([]);
  });

  it('dinheiro que entrou é "Recebido" (caixa), nunca "Receita"; em aberto é posição', () => {
    expect(byKey.get('revenue_received')).toMatchObject({ unit: 'centavos', basis: 'caixa' });
    expect(byKey.get('revenue_received')!.label).toMatch(/^Recebido/u);
    expect(OWN.map((metric) => metric.label).join(' ')).not.toMatch(/receita/iu);
    expect(byKey.get('receivables_open')).toMatchObject({ unit: 'centavos', basis: 'posicao' });
  });

  it('cada métrica é revelada pelo recurso da fonte dela', () => {
    expect(Object.fromEntries(INICIO_METRICS.map((metric) => [metric.key, metric.revealedBy.map((item) => item.resource)]))).toEqual({
      contacts_created: ['customers'], open_deals: ['sales'], revenue_received: ['finance_receivables'],
      receivables_open: ['finance_receivables'], tasks_open: ['tasks'], automations_configured: ['settings'],
    });
  });

  it('a saúde do cliente é estimativa, com a limitação do atendimento escrita', () => {
    const health = byKey.get('saude_cliente_pontuacao')!;
    expect(health.estimate).toBe(true);
    expect(health.limitations.join(' ')).toMatch(/Estimativa.*NPS/u);
    expect(INICIO_METRICS.every((metric) => metric.estimate === false)).toBe(true);
  });
});
