import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { MEASURE_AGGREGATES, FILTER_KINDS } from '../api/src/reports/builder/dataset.types.js';
import { REPORT_DATASETS, datasetByKey } from '../api/src/reports/builder/datasets/index.js';
import { COLUMN_KINDS } from '../api/src/reports/types.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { DatasetScope } from '../api/src/reports/builder/dataset.types.js';

/*
 * F6-B3 (REQ-F6-010; ADR-0009 §2.7): os conjuntos de dados declarados. Cada medida aponta para uma métrica do catálogo:
 * a B3 declara a CHAVE e a tarefa da biblioteca (C1, C3, C5) entrega a métrica; aqui o teste usa um catálogo de TESTE com
 * essas chaves (SINTETICO), validado pelo mesmo `validateCatalog` da A3 — as métricas sem dona estão listadas no README
 * da B3 como pedido ao coordenador.
 */

const BUILDER_DIR = fileURLToPath(new URL('../api/src/reports/builder/', import.meta.url));

function metrica(key: string, label: string, unit: MetricDefinition['unit'], basis: MetricDefinition['basis'], domain: string, tables: string[],
  revealedBy: string): MetricDefinition {
  return {
    key, label, unit, basis, origin: { tables, columns: [] }, formula: `SINTETICO: fórmula de teste de ${label}.`, refresh: 'tempo_real_na_consulta',
    limitations: ['SINTETICO: catálogo de teste da B3; a métrica real é entregue pela tarefa da biblioteca.'],
    revealedBy: [{ resource: revealedBy, action: 'view' }], estimate: false, domain,
  };
}

/** Catálogo de TESTE com as chaves que os conjuntos usam (unidade e base esperadas de cada uma). */
const CATALOGO_TESTE_B3: readonly MetricDefinition[] = [
  // C5 (vendas)
  metrica('vendas_itens_faturamento', 'Faturamento dos itens vendidos', 'centavos', 'emissao', 'vendas', ['sales_documents', 'sales_document_items'], 'sales'),
  metrica('vendas_quantidade', 'Quantidade de vendas', 'contagem', 'emissao', 'vendas', ['sales_documents'], 'sales'),
  // sem dona entre as C* (pedido no README): quantidade vendida por item
  metrica('vendas_itens_quantidade', 'Quantidade vendida dos itens', 'milesimos', 'emissao', 'vendas', ['sales_document_items'], 'sales'),
  // sem dona: títulos do conjunto titulos_financeiros
  metrica('titulos_valor', 'Valor das parcelas', 'centavos', 'competencia', 'financeiro', ['fin_installments', 'fin_documents'], 'finance_receivables'),
  metrica('titulos_em_aberto', 'Em aberto das parcelas', 'centavos', 'competencia', 'financeiro', ['fin_installments', 'fin_documents'], 'finance_receivables'),
  metrica('titulos_quantidade', 'Quantidade de parcelas', 'contagem', 'competencia', 'financeiro', ['fin_installments'], 'finance_receivables'),
  // sem dona: movimentos do razão de estoque
  metrica('estoque_quantidade_movimentada', 'Quantidade movimentada no estoque', 'milesimos', 'movimento', 'estoque', ['inventory_stock_movements'], 'inventory'),
  metrica('estoque_valor_movimentado', 'Valor movimentado no estoque', 'centavos', 'movimento', 'estoque', ['inventory_stock_movements'], 'inventory'),
  // C1 (compras) — rótulo "Entradas de mercadoria" (R-F6-03)
  metrica('compras_recebido', 'Entradas de mercadoria', 'centavos', 'movimento', 'compras', ['purchase_receipts', 'purchase_receipt_lines'], 'purchases'),
  // sem dona: quantidade e contagem de recebimentos
  metrica('compras_quantidade_recebida', 'Quantidade de mercadoria que entrou', 'milesimos', 'movimento', 'compras', ['purchase_receipt_lines'], 'purchases'),
  metrica('compras_recebimentos_quantidade', 'Entradas de mercadoria confirmadas', 'contagem', 'movimento', 'compras', ['purchase_receipts'], 'purchases'),
  // C3 (contratos)
  metrica('contratos_faturado', 'Faturado dos contratos', 'centavos', 'competencia', 'contratos', ['sales_contract_billings', 'sales_contracts'], 'contracts'),
  // sem dona: contagem de cobranças
  metrica('contratos_cobrancas_quantidade', 'Cobranças geradas dos contratos', 'contagem', 'competencia', 'contratos', ['sales_contract_billings'], 'contracts'),
];

const UNIDADE_DA_COLUNA: Record<string, MetricDefinition['unit']> = { centavos: 'centavos', milesimos: 'milesimos', inteiro: 'contagem' };
const MODULOS_DO_MENU = ['vendas', 'financeiro', 'estoque', 'compras', 'contratos'];

const DONO: DatasetScope = {
  tenantId: 'tenant-SINTETICO-A', companyId: 'company-SINTETICO-A', actorId: 'user-dono-SINTETICO', isOwner: true, timeZone: 'America/Sao_Paulo',
  today: '2026-12-21', businessUnitIds: 'all', titleVisibility: { receber: { costCenterIds: 'all', bankAccountIds: 'all' },
    pagar: { costCenterIds: 'all', bankAccountIds: 'all' } },
  access: { profileId: 'p', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { costCenterIds: 'all', bankAccountIds: 'all' } },
};

describe('F6-B3 — conjuntos de dados declarados', () => {
  it('os cinco conjuntos da F6, sem chave repetida no índice', () => {
    const keys = REPORT_DATASETS.map((dataset) => dataset.key);
    expect(keys).toEqual(['vendas_itens', 'titulos_financeiros', 'movimentos_estoque', 'compras_recebimentos', 'contratos']);
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.isFrozen(REPORT_DATASETS)).toBe(true);
  });

  it('datasetByKey só acha chave declarada (nada de protótipo nem texto livre)', () => {
    expect(datasetByKey('vendas_itens')?.key).toBe('vendas_itens');
    for (const key of ['nao_existe', '__proto__', 'constructor', 'toString', 'vendas_itens; drop', '']) expect(datasetByKey(key)).toBeUndefined();
  });

  it('R-F6-86: a medida por item diz o que desconta ("após descontos") e avisa que as devoluções não saem; a chave guardada não muda', () => {
    const dataset = datasetByKey('vendas_itens')!;
    expect(dataset.measures.find((measure) => measure.key === 'faturamento_liquido')).toMatchObject({ label: 'Faturamento após descontos', metricKey: 'vendas_itens_faturamento' });
    expect(dataset.measures.map((measure) => measure.label).join(' ')).not.toMatch(/líquido/iu);
    expect(dataset.limitations.join(' ')).toMatch(/as devoluções NÃO estão descontadas/u);
  });

  it('o catálogo de teste passa no validateCatalog da A3', () => {
    expect(validateCatalog(CATALOGO_TESTE_B3)).toEqual([]);
  });

  for (const dataset of REPORT_DATASETS) {
    describe(dataset.key, () => {
      it('chaves no formato de lista fechada, únicas entre dimensões, medidas e filtros', () => {
        expect(dataset.key).toMatch(/^[a-z_]{3,60}$/u);
        const columns = [...dataset.dimensions.map((d) => d.key), ...dataset.measures.map((m) => m.key)];
        expect(new Set(columns).size).toBe(columns.length);
        const filters = dataset.filters.map((f) => f.key);
        expect(new Set(filters).size).toBe(filters.length);
        for (const key of [...columns, ...filters]) expect(key).toMatch(/^[a-z][a-z0-9_]{1,59}$/u);
        expect(dataset.label.trim()).not.toBe('');
        expect(MODULOS_DO_MENU).toContain(dataset.module);
        expect(dataset.limitations.length).toBeGreaterThan(0);
      });

      it('toda medida tem metricKey do catálogo de teste, com a mesma unidade e a base do conjunto', () => {
        expect(dataset.measures.length).toBeGreaterThan(0);
        for (const measure of dataset.measures) {
          const metric = CATALOGO_TESTE_B3.find((item) => item.key === measure.metricKey);
          expect(metric, `${dataset.key}.${measure.key} → ${measure.metricKey}`).toBeDefined();
          expect(metric?.unit).toBe(UNIDADE_DA_COLUNA[measure.kind]);
          expect(metric?.basis).toBe(dataset.periodBasis);
          expect(COLUMN_KINDS).toContain(measure.kind);
          expect(MEASURE_AGGREGATES).toContain(measure.aggregate.fn);
        }
      });

      it('todo filtro tem tipo de lista fechada; lista fechada declara os valores aceitos', () => {
        for (const filter of dataset.filters) {
          expect(FILTER_KINDS).toContain(filter.kind);
          if (filter.valueType === 'lista_fechada') expect(filter.allowedValues?.length).toBeGreaterThan(0);
          if (filter.kind === 'intervalo_data') expect(filter.valueType).toBe('data');
          if (filter.kind === 'texto_contem') expect(filter.valueType).toBe('texto');
        }
      });

      it('tem acesso declarado: o dono abre; quem não tem nenhuma concessão não abre', () => {
        expect(dataset.access(DONO.actorId, DONO.access)).toEqual({ allowed: true });
        const ninguem = { ...DONO.access, isOwner: false, grants: [] };
        expect(dataset.access('user-sem-nada-SINTETICO', ninguem).allowed).toBe(false);
      });

      it('a base tem inquilino e empresa como parâmetros (o compilador só acrescenta AND)', () => {
        const rendered = new PgDialect().sqlToQuery(dataset.base(DONO, { from: '2026-12-01', to: '2026-12-31' }));
        const text = rendered.sql.replace(/\s+/gu, ' ');
        expect(text).toMatch(/^FROM public\./u);
        expect(text).toMatch(/ WHERE \w+\.tenant_id = \$\d+ AND \w+\.company_id = \$\d+/u);
        expect(rendered.params).toEqual(expect.arrayContaining(['tenant-SINTETICO-A', 'company-SINTETICO-A']));
        expect(text).not.toContain('tenant-SINTETICO-A');
      });

      it('dimensões sem parâmetro (o fuso entra só na base): o GROUP BY repete a mesma expressão', () => {
        for (const dimension of dataset.dimensions) {
          expect(new PgDialect().sqlToQuery(dimension.sql).params, `${dataset.key}.${dimension.key}`).toEqual([]);
        }
      });
    });
  }

  it('nenhum sql.raw nem interpolação de texto em SQL nas pastas do construtor (identificadores só do conjunto)', () => {
    const files = [...readdirSync(BUILDER_DIR).filter((name) => name.endsWith('.ts')).map((name) => join(BUILDER_DIR, name)),
      ...readdirSync(join(BUILDER_DIR, 'datasets')).filter((name) => name.endsWith('.ts')).map((name) => join(BUILDER_DIR, 'datasets', name))];
    expect(files.length).toBeGreaterThanOrEqual(9);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/sql\.raw\s*\(/u);
      expect(source, file).not.toMatch(/\.unsafe\s*\(/u);
      expect(source, file).not.toMatch(/sql\.placeholder\s*\(/u);
    }
  });
});
