import { describe, expect, it } from 'vitest';

import { metricBasesOf } from '../shared/src/report-metric.types.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { INDICATORS_METRICS } from '../api/src/reports/catalog/metrics/indicadores.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';

/*
 * F6-C6 (REQ-F6-025, REQ-F6-038; GOAL §9 "saldo, fluxo de caixa, faturamento, receita, contas a receber, lucro e margem não
 * são sinônimos"; ADR-0009 §2.3): o catálogo INTEIRO (todas as métricas entregues até a C6) passa no `validateCatalog`, e
 * os conceitos que o GOAL proíbe confundir são chaves, rótulos, origens e bases DIFERENTES.
 *
 * Antes da junção as métricas da C6 ainda não estão no `METRIC_CATALOG`; depois, já estão (sem duplicar).
 */

const CATALOG: readonly MetricDefinition[] = [...METRIC_CATALOG, ...INDICATORS_METRICS.filter((metric) => !METRIC_CATALOG.some((existing) => existing.key === metric.key))];
const byKey = (key: string): MetricDefinition => {
  const metric = CATALOG.find((item) => item.key === key);
  if (!metric) throw new Error(`métrica ${key} ausente no catálogo`);
  return metric;
};

/** O conceito do GOAL §9 → a métrica do catálogo que o representa e a base que ele exige. */
const CONCEPTS = [
  { concept: 'faturamento', key: 'faturamento', bases: ['emissao'], label: /^Faturamento$/u },
  { concept: 'receita', key: 'dre_receita_bruta', bases: ['competencia'], label: /Receita/u },
  { concept: 'recebido', key: 'fluxo_entradas_realizadas', bases: ['caixa'], label: /Entradas realizadas/u },
  { concept: 'lucro/resultado', key: 'dre_resultado', bases: ['competencia', 'caixa'], label: /Resultado da DRE gerencial/u },
  { concept: 'margem', key: 'margem_bruta_gerencial_bp', bases: ['emissao', 'movimento'], label: /Margem bruta gerencial/u },
  { concept: 'saldo', key: 'saldo_contas', bases: ['posicao'], label: /Saldo/u },
  { concept: 'CMV', key: 'cmv', bases: ['movimento'], label: /CMV/u },
] as const;

const tablesOf = (metric: MetricDefinition): string => [...metric.origin.tables].sort().join(',');
const basesOf = (metric: MetricDefinition): string => [...metricBasesOf(metric)].sort().join(',');

describe('F6-C6: semântica do catálogo inteiro (GOAL §9)', () => {
  it('o catálogo inteiro passa no validateCatalog, com as métricas novas dos indicadores', () => {
    expect(validateCatalog(CATALOG)).toEqual([]);
    for (const metric of INDICATORS_METRICS) expect(CATALOG.filter((item) => item.key === metric.key)).toHaveLength(1);
    expect(INDICATORS_METRICS.map((metric) => metric.key)).toEqual(['margem_bruta_gerencial_bp', 'margem_mercadoria_bp', 'inadimplencia_bp', 'pmr_dias', 'pmp_dias', 'giro_estoque', 'cobertura_dias']);
  });

  it('faturamento, receita, recebido, lucro/resultado, margem, saldo e CMV são chaves e rótulos distintos, cada um com a sua base', () => {
    const metrics = CONCEPTS.map((item) => byKey(item.key));
    expect(new Set(metrics.map((metric) => metric.key)).size).toBe(CONCEPTS.length);
    expect(new Set(metrics.map((metric) => metric.label.toLocaleLowerCase('pt-BR'))).size).toBe(CONCEPTS.length);
    for (const item of CONCEPTS) {
      const metric = byKey(item.key);
      expect(metric.label, item.concept).toMatch(item.label);
      expect(basesOf(metric), item.concept).toBe([...item.bases].sort().join(','));
    }
  });

  it('dois conceitos nunca têm a mesma origem E a mesma base (não são o mesmo número com nome trocado)', () => {
    for (const [index, left] of CONCEPTS.entries()) {
      for (const right of CONCEPTS.slice(index + 1)) {
        const a = byKey(left.key);
        const b = byKey(right.key);
        const same = tablesOf(a) === tablesOf(b) && basesOf(a) === basesOf(b) && a.formula === b.formula;
        expect(same, `${left.concept} × ${right.concept}`).toBe(false);
      }
    }
  });

  it('faturamento não é receita nem recebido; receita nunca em caixa; recebido sempre em caixa', () => {
    expect(metricBasesOf(byKey('faturamento'))).not.toContain('competencia');
    expect(metricBasesOf(byKey('faturamento'))).not.toContain('caixa');
    for (const metric of CATALOG.filter((item) => /\breceitas?\b/iu.test(item.label))) expect(metricBasesOf(metric), metric.key).not.toContain('caixa');
    for (const metric of CATALOG.filter((item) => /\breceb(?:id[oa]s?|imentos?)\b/iu.test(item.label) && item.unit === 'centavos')) {
      expect(metricBasesOf(metric), metric.key).toEqual(['caixa']);
    }
  });

  it('margem bruta é composta de faturamento (emissão) e CMV (movimento) — nunca sobre recebido', () => {
    const margin = byKey('margem_bruta_gerencial_bp');
    expect(margin.basis).toBe('composta');
    expect(margin.components).toEqual([{ metricKey: 'faturamento_liquido_devolucoes', basis: 'emissao' }, { metricKey: 'cmv', basis: 'movimento' }]);
    expect(margin.unit).toBe('pontos_base');
    expect(margin.formula).not.toMatch(/receb/iu);
    expect(margin.limitations.join(' ')).toMatch(/não contábil/u);
  });

  it('"contas a receber" e "contas a pagar": quando aparecem no rótulo, só como posição; nenhum outro conceito usa esse nome', () => {
    for (const metric of CATALOG.filter((item) => /\bcontas?\s+a\s+(receber|pagar)\b/iu.test(item.label))) {
      expect(metricBasesOf(metric), metric.key).toEqual(['posicao']);
    }
    for (const item of CONCEPTS) expect(byKey(item.key).label).not.toMatch(/contas?\s+a\s+(receber|pagar)/iu);
  });

  it('nenhum rótulo usa "lucro" sem ser o resultado da DRE; DRE nunca é "contábil"', () => {
    for (const metric of CATALOG.filter((item) => /\blucros?\b/iu.test(item.label))) expect(metric.key).toBe('dre_resultado');
    for (const metric of CATALOG.filter((item) => item.domain === 'indicadores')) expect(metric.label).not.toMatch(/lucro/iu);
    for (const metric of CATALOG.filter((item) => /\bDRE\b/u.test(item.label))) expect(metric.label).not.toMatch(/cont[aá]bil/iu);
  });

  it('saldo só em posição; CMV só em movimento; faturamento só em emissão (o catálogo inteiro)', () => {
    for (const metric of CATALOG.filter((item) => /\bsaldos?\b/iu.test(item.label))) expect(metricBasesOf(metric), metric.key).toEqual(['posicao']);
    for (const metric of CATALOG.filter((item) => /\bCMV\b/u.test(item.label))) expect(metricBasesOf(metric), metric.key).toEqual(['movimento']);
    for (const metric of CATALOG.filter((item) => /\bfaturamentos?\b/iu.test(item.label))) expect(metricBasesOf(metric), metric.key).toEqual(['emissao']);
  });

  it('percentuais dos indicadores em pontos-base e prazos em dias inteiros; nenhuma métrica da C6 é estimativa', () => {
    expect(byKey('inadimplencia_bp').unit).toBe('pontos_base');
    expect(byKey('pmr_dias').unit).toBe('dias');
    expect(byKey('pmp_dias').unit).toBe('dias');
    for (const metric of INDICATORS_METRICS) expect(metric.estimate).toBe(false);
  });
});

/** Tudo o que a tela mostra em "Sobre esta métrica". */
const helpOf = (key: string): string => [byKey(key).formula, ...byKey(key).limitations].join(' ');

describe('F6-FIX-CATALOGO (R-F6-84): a explicação diz o que o número é', () => {
  it.each([
    ['pmr_dias', /só contam as baixas em que houve dinheiro de fato.*devolução, retenção na nota e outras baixas sem dinheiro ficam fora/iu],
    ['pmp_dias', /só contam as baixas em que houve dinheiro de fato.*devolução, retenção na nota e outras baixas sem dinheiro ficam fora/iu],
    ['automations_configured', /conta só o cadastro: execuções, histórico de auditoria e recibos de evento ficam fora/iu],
    ['estoque_quantidade_movimentada', /movimentos antigos, sem depósito, não somam: o saldo deles já entrou na abertura/iu],
    ['vendas_itens_faturamento', /soma dos itens vendidos, sem frete e outros custos/iu],
    ['vendas_itens_faturamento', /as devoluções não estão descontadas/iu],
    ['operacional_faturas_periodo', /parcela cancelada e parcela renegociada também contam.*as parcelas antigas e as novas/iu],
    ['operacional_produtos_ativos', /produtos, serviços e kits/iu],
    ['estoque_custo_medio_exibido', /em reais, com 2 a 4 casas/iu],
    ['movimentacoes_estoque_entradas', /estorno manual e estorno de produção contam em ajustes/iu],
    ['movimentacoes_estoque_ajustes', /estorno manual e estorno de produção/iu],
    ['estoque_valor_movimentado', /o construtor recusa a medida e o relatório da biblioteca não mostra o valor/iu],
    ['dre_receita_bruta', /categoria que tem linha própria sai da linha do grupo/iu],
    ['contratos_cobrancas_quantidade', /cobrança de contrato excluído não contam/iu],
  ])('%s', (key, text) => {
    expect(helpOf(key)).toMatch(text);
  });

  it('"Novos clientes" é o nome no catálogo, igual ao da tela e do CSV do Início', () => {
    expect(byKey('contacts_created').label).toBe('Novos clientes');
  });

  it('o faturamento da venda continua com frete; o por item é outra métrica, sem frete, na mesma base', () => {
    expect(byKey('faturamento').formula).toMatch(/com frete e outros custos/u);
    expect([byKey('faturamento').basis, byKey('vendas_itens_faturamento').basis]).toEqual(['emissao', 'emissao']);
  });
});
