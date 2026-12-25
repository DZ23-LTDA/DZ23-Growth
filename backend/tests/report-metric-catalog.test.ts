import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG, metricByKey, ReportCatalogError } from '../api/src/reports/catalog/index.js';
import { SEMANTIC_RULE_EXCEPTIONS, validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { metricBasesOf, type MetricDefinition } from '../shared/src/report-metric.types.js';

/*
 * F6-A3 (REQ-F6-024, REQ-F6-025; GOAL §9: faturamento, receita, recebido, contas a receber, lucro, margem, saldo e CMV
 * NÃO são sinônimos; "DRE gerencial" nunca é contábil). O catálogo é a fonte de "Sobre esta métrica": toda métrica diz
 * origem, fórmula, base de período (uma só), atualização e limitações. Fixtures com o rótulo SINTETICO.
 */

function metric(overrides: Partial<MetricDefinition> = {}): MetricDefinition {
  return {
    key: 'sintetico_faturamento_liquido',
    label: 'Faturamento líquido (SINTETICO)',
    unit: 'centavos',
    basis: 'emissao',
    origin: { tables: ['sales_orders'], columns: ['total_cents', 'confirmed_at'] },
    formula: 'Soma do total das vendas confirmadas no período, menos as canceladas (SINTETICO).',
    refresh: 'tempo_real_na_consulta',
    limitations: ['Vendas da F2 não têm unidade de negócio: o número é da empresa inteira (SINTETICO).'],
    revealedBy: [{ resource: 'sales', action: 'view' }],
    estimate: false,
    domain: 'vendas',
    ...overrides,
  };
}

describe('validateCatalog: métrica válida', () => {
  it('uma métrica completa não tem erro', () => {
    expect(validateCatalog([metric()])).toEqual([]);
  });

  it('as bases semânticas certas passam (Receita/competência, Recebido/caixa, Saldo/posição, DRE gerencial)', () => {
    const catalog = [
      metric(),
      metric({ key: 'sintetico_receita_liquida', label: 'Receita líquida (SINTETICO)', basis: 'competencia', domain: 'financeiro' }),
      metric({ key: 'sintetico_recebido', label: 'Recebido no período (SINTETICO)', basis: 'caixa', domain: 'financeiro' }),
      metric({ key: 'sintetico_saldo_bancario', label: 'Saldo bancário na data (SINTETICO)', basis: 'posicao', domain: 'financeiro' }),
      metric({ key: 'sintetico_resultado_dre', label: 'Resultado da DRE gerencial (SINTETICO)', basis: 'competencia', domain: 'financeiro' }),
      metric({ key: 'sintetico_cmv', label: 'CMV (SINTETICO)', basis: 'movimento', domain: 'estoque' }),
      metric({ key: 'sintetico_contas_a_receber', label: 'Contas a receber em aberto (SINTETICO)', basis: 'posicao', domain: 'financeiro' }),
      metric({
        key: 'sintetico_saude_cliente',
        label: 'Saúde do cliente (SINTETICO)',
        unit: 'pontos_base',
        estimate: true,
        limitations: ['Estimativa: atendimento medido pelo prazo de resposta das conversas (SINTETICO).'],
        domain: 'clientes',
      }),
      metric({ key: 'sintetico_sem_limitacao', label: 'Pedidos emitidos (SINTETICO)', unit: 'contagem', limitations: ['Nenhuma conhecida.'] }),
    ];
    expect(validateCatalog(catalog)).toEqual([]);
  });
});

describe('validateCatalog: catálogo de exemplo inválido (plano A3, passo 1)', () => {
  it('os 4 erros do plano aparecem, cada um nomeando a métrica', () => {
    const catalog = [
      metric({ key: 'sintetico_receita_caixa', label: 'Receita recebida (SINTETICO)', basis: 'caixa' }),
      metric({ key: 'sintetico_duplicado_a', label: 'Ticket médio (SINTETICO)' }),
      metric({ key: 'sintetico_duplicado_b', label: 'Ticket médio (SINTETICO)' }),
      metric({ key: 'sintetico_estimativa', label: 'Saúde estimada (SINTETICO)', estimate: true, limitations: ['Usa dados do Inbox (SINTETICO).'] }),
      metric({ key: 'sintetico_dre_contabil', label: 'DRE contábil (SINTETICO)', basis: 'competencia' }),
    ];
    const errors = validateCatalog(catalog);
    const message = errors.join('\n');
    expect(message).toMatch(/sintetico_receita_caixa.*"Receita".*competencia/u);
    expect(message).toMatch(/sintetico_duplicado_b.*rótulo repetido/u);
    expect(message).toMatch(/sintetico_estimativa.*estimativa/iu);
    expect(message).toMatch(/sintetico_dre_contabil.*contábil/u);
    expect(errors).toHaveLength(4);
  });

  it.each([
    ['chave fora do padrão', metric({ key: 'Faturamento-Liquido' }), /chave/u],
    ['chave curta demais', metric({ key: 'ab' }), /chave/u],
    ['fórmula vazia', metric({ formula: '  ' }), /fórmula/u],
    ['sem tabelas de origem', metric({ origin: { tables: [], columns: ['x'] } }), /origem/u],
    ['coluna de origem em branco', metric({ origin: { tables: ['sales_orders'], columns: ['total_cents', ' '] } }), /origem/u],
    ['sem limitações', metric({ limitations: [] }), /limitações/u],
    ['limitação em branco', metric({ limitations: [' '] }), /limitações/u],
    ['sem permissão que revela', metric({ revealedBy: [] }), /permissão/u],
    ['sem domínio', metric({ domain: '' }), /domínio/u],
    ['rótulo vazio', metric({ label: ' ' }), /rótulo/u],
    ['Faturamento fora da emissão', metric({ label: 'Faturamento do caixa (SINTETICO)', basis: 'caixa' }), /"Faturamento".*emissao/u],
    ['Recebido fora do caixa', metric({ label: 'Valor recebido (SINTETICO)', basis: 'competencia' }), /"Recebido".*caixa/u],
    ['Saldo fora da posição', metric({ label: 'Saldo do mês (SINTETICO)', basis: 'movimento' }), /"Saldo".*posicao/u],
    ['CMV fora do movimento', metric({ label: 'CMV do mês (SINTETICO)', basis: 'competencia' }), /"CMV".*movimento/u],
    ['Contas a receber fora da posição', metric({ label: 'Contas a receber (SINTETICO)', basis: 'caixa' }), /"Contas a receber".*posicao/u],
  ])('%s → erro', (_label, invalid, pattern) => {
    const errors = validateCatalog([invalid]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join('\n')).toMatch(pattern);
  });

  it('origem sem colunas é aceita (métrica que vem de serviço; ADR-0009 §2.2 exige só as tabelas)', () => {
    expect(validateCatalog([metric({ origin: { tables: ['fin_ledger_entries'], columns: [] } })])).toEqual([]);
  });

  it('FIX-F6-W1: a lista de colunas é obrigatória (pode ser vazia): ausente em tempo de execução é recusada', () => {
    const semColunas = { tables: ['fin_ledger_entries'] } as unknown as MetricDefinition['origin'];
    expect(validateCatalog([metric({ origin: semColunas })]).join('\n')).toMatch(/origem com colunas/u);
  });

  it('a lista de exceções nomeadas às regras de rótulo está vazia (A3)', () => {
    expect(SEMANTIC_RULE_EXCEPTIONS).toEqual([]);
  });

  it('chave repetida é erro', () => {
    const errors = validateCatalog([metric(), metric({ label: 'Outro rótulo (SINTETICO)' })]);
    expect(errors.join('\n')).toMatch(/sintetico_faturamento_liquido.*chave repetida/u);
  });

  it('unidade, base e atualização fora da lista fechada são erro (dado vindo de JSON)', () => {
    const raw = JSON.parse(JSON.stringify(metric())) as Record<string, unknown>;
    raw.unit = 'reais';
    raw.basis = 'mista';
    raw.refresh = 'quando_der';
    raw.revealedBy = [{ resource: 'sales', action: 'edit' }];
    const errors = validateCatalog([raw as unknown as MetricDefinition]).join('\n');
    expect(errors).toMatch(/unidade/u);
    expect(errors).toMatch(/base de período/u);
    expect(errors).toMatch(/atualização/u);
    expect(errors).toMatch(/permissão/u);
  });
});

describe('decisões do coordenador R-F6-02 a R-F6-05 (conflitos achados pela ADR-0009, §6 A-01 a A-04)', () => {
  it('R-F6-02: "Receita" é proibida só com base caixa; competência e posição são aceitas', () => {
    const recorrente = metric({
      key: 'sintetico_receita_recorrente_mensal', label: 'Receita recorrente mensal contratada (SINTETICO)', basis: 'posicao', domain: 'contratos',
    });
    expect(validateCatalog([recorrente])).toEqual([]);
    const errors = validateCatalog([metric({ key: 'sintetico_receita_caixa', label: 'Receita do mês (SINTETICO)', basis: 'caixa' })]).join('\n');
    expect(errors).toMatch(/sintetico_receita_caixa.*"Receita".*caixa.*Recebimento/u);
    // A proibição vale para qualquer base permitida: uma métrica "Receita" que aceita caixa também é recusada.
    expect(validateCatalog([metric({
      key: 'sintetico_receita_duas_bases', label: 'Receita gerencial (SINTETICO)', basis: 'competencia', allowedBases: ['competencia', 'caixa'],
    })]).join('\n')).toMatch(/"Receita"/u);
  });

  it('R-F6-03: "Recebido/Recebimento" exige caixa só em métrica de dinheiro; "Entradas de mercadoria" por movimento passa', () => {
    expect(validateCatalog([
      metric({ key: 'sintetico_compras_entradas', label: 'Entradas de mercadoria (SINTETICO)', basis: 'movimento', domain: 'compras' }),
      metric({ key: 'sintetico_recebimentos', label: 'Recebimentos do período (SINTETICO)', basis: 'caixa', domain: 'financeiro' }),
      metric({ key: 'sintetico_qtd_recebida', label: 'Quantidade recebida (SINTETICO)', unit: 'milesimos', basis: 'movimento', domain: 'compras' }),
    ])).toEqual([]);
    const errors = validateCatalog([
      metric({ key: 'sintetico_compras_recebido', label: 'Valor recebido de compras (SINTETICO)', basis: 'movimento', domain: 'compras' }),
      metric({ key: 'sintetico_recebimento_comp', label: 'Recebimento por competência (SINTETICO)', basis: 'competencia' }),
    ]).join('\n');
    expect(errors).toMatch(/sintetico_compras_recebido.*"Recebido".*caixa/u);
    expect(errors).toMatch(/sintetico_recebimento_comp.*"Recebido".*caixa/u);
  });

  it('R-F6-04: lista de bases permitidas (dre_resultado em competência e caixa); base única continua válida', () => {
    const dreResultado = metric({
      key: 'sintetico_dre_resultado', label: 'Resultado da DRE gerencial (SINTETICO)', basis: 'competencia', allowedBases: ['competencia', 'caixa'], domain: 'financeiro',
    });
    expect(validateCatalog([dreResultado, metric()])).toEqual([]);
    expect(metricBasesOf(dreResultado)).toEqual(['competencia', 'caixa']);
    expect(metricBasesOf(metric())).toEqual(['emissao']);
  });

  it.each([
    ['lista vazia', { allowedBases: [] }, /bases permitidas/u],
    ['base padrão fora da lista', { basis: 'emissao' as const, allowedBases: ['caixa' as const] }, /bases permitidas/u],
    ['base repetida', { allowedBases: ['emissao' as const, 'emissao' as const] }, /bases permitidas/u],
    ['base desconhecida', { allowedBases: JSON.parse('["emissao","mista"]') as ['emissao'] }, /bases permitidas/u],
    ['lista em métrica composta', { basis: 'composta' as const, allowedBases: ['emissao' as const] }, /bases permitidas/u],
  ])('R-F6-04: bases permitidas inválidas (%s) → erro', (_label, overrides, pattern) => {
    expect(validateCatalog([metric(overrides)]).join('\n')).toMatch(pattern);
  });

  const faturamento = metric({ key: 'sintetico_faturamento', label: 'Faturamento (SINTETICO)', basis: 'emissao', origin: { tables: ['sales_documents'], columns: ['total_cents'] } });
  const cmv = metric({
    key: 'sintetico_cmv', label: 'CMV (SINTETICO)', basis: 'movimento', domain: 'cmv', origin: { tables: ['inventory_stock_movements'], columns: ['value_cents'] },
  });
  const margem = metric({
    key: 'sintetico_margem_bruta_gerencial_bp',
    label: 'Margem bruta gerencial (SINTETICO)',
    unit: 'pontos_base',
    basis: 'composta',
    components: [{ metricKey: 'sintetico_faturamento', basis: 'emissao' }, { metricKey: 'sintetico_cmv', basis: 'movimento' }],
    origin: { tables: ['sales_documents', 'inventory_stock_movements'], columns: ['total_cents', 'value_cents'] },
    formula: '(faturamento − CMV) ÷ faturamento, em pontos-base (SINTETICO).',
    limitations: ['Composta: faturamento pela emissão da venda e CMV pelo movimento do estoque; não é margem contábil (SINTETICO).'],
    domain: 'indicadores',
  });

  it('R-F6-05: métrica composta com componentes válidos do catálogo, bases em origem e limitações', () => {
    expect(validateCatalog([faturamento, cmv, margem])).toEqual([]);
    expect(metricBasesOf(margem)).toEqual(['emissao', 'movimento']);
  });

  it.each([
    ['sem componentes', { components: [] }, /componentes/u],
    ['componente que não existe', { components: [{ metricKey: 'sintetico_faturamento', basis: 'emissao' as const }, { metricKey: 'nao_existe', basis: 'movimento' as const }] }, /nao_existe.*não existe/u],
    ['componente em base que ele não permite', { components: [{ metricKey: 'sintetico_faturamento', basis: 'caixa' as const }, { metricKey: 'sintetico_cmv', basis: 'movimento' as const }] }, /sintetico_faturamento.*caixa/u],
    ['componente que aponta para si mesma', { components: [{ metricKey: 'sintetico_margem_bruta_gerencial_bp', basis: 'emissao' as const }, { metricKey: 'sintetico_cmv', basis: 'movimento' as const }] }, /ela mesma/u],
    ['tabelas do componente fora da origem', { origin: { tables: ['sales_documents'], columns: [] } }, /inventory_stock_movements.*origem/u],
    ['base do componente fora das limitações', { limitations: ['Faturamento pela emissão (SINTETICO).'] }, /movimento.*limitações/u],
    ['componentes sem base composta', { basis: 'emissao' as const }, /componentes.*composta/u],
  ])('R-F6-05: composta inválida (%s) → erro', (_label, overrides, pattern) => {
    expect(validateCatalog([faturamento, cmv, { ...margem, ...overrides }]).join('\n')).toMatch(pattern);
  });

  it('R-F6-05: componente inválido invalida a composta', () => {
    const cmvInvalido = { ...cmv, formula: '' };
    expect(validateCatalog([faturamento, cmvInvalido, margem]).join('\n')).toMatch(/sintetico_margem_bruta_gerencial_bp.*sintetico_cmv.*inválid/u);
  });
});

describe('METRIC_CATALOG real e metricByKey', () => {
  it('o catálogo real é válido (vazio na A3; cada tarefa acrescenta as suas métricas pela junção)', () => {
    expect(validateCatalog(METRIC_CATALOG)).toEqual([]);
    expect(Object.isFrozen(METRIC_CATALOG)).toBe(true);
  });

  it('metricByKey de chave que não existe → REPORT_METRIC_NOT_FOUND', () => {
    let caught: unknown;
    try {
      metricByKey('nao_existe');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReportCatalogError);
    expect((caught as ReportCatalogError).code).toBe('REPORT_METRIC_NOT_FOUND');
    expect((caught as ReportCatalogError).message).toMatch(/métrica/u);
  });
});
