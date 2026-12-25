import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { titleVisibilityFor } from '../api/src/finance/ledger/title-visibility.js';
import { BUILDER_ROW_LIMITS, compileDefinition } from '../api/src/reports/builder/compile.js';
import { ReportBuilderError } from '../api/src/reports/builder/dataset.types.js';
import { datasetByKey } from '../api/src/reports/builder/datasets/index.js';

import type { SQL } from 'drizzle-orm';
import type { AccessGrant, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { Dataset, DatasetScope } from '../api/src/reports/builder/dataset.types.js';

/*
 * F6-B3 (REQ-F6-010, REQ-F6-036; ADR-0009 §2.7): o compilador transforma a definição em SQL PARAMETRIZADO. Prova: todo
 * valor (datas, ids, textos, inquilino, empresa, quem vê, fuso) é `$n`; identificadores só do conjunto; o escopo de quem
 * vê entra sempre com AND e nenhum filtro o amplia; medida de custo sem permissão → 403 na compilação. Empresas A/B e
 * pessoas SINTETICO.
 */

const dialect = new PgDialect();
const render = (query: SQL) => {
  const rendered = dialect.sqlToQuery(query);
  return { text: rendered.sql.replace(/\s+/gu, ' ').trim(), params: rendered.params };
};

const TENANT = 'tenant-SINTETICO-A';
const COMPANY = 'company-SINTETICO-A';
const ANA = 'user-ana-vendedora-SINTETICO';
const CLIENTE_1 = '3f1c9a52-6a43-4f6e-9a3c-000000000001';
const CLIENTE_2 = '3f1c9a52-6a43-4f6e-9a3c-000000000002';
const CLIENTE_3 = '3f1c9a52-6a43-4f6e-9a3c-000000000003';
const U1 = '9b2d7e10-1111-4c4c-8d8d-0000000000a1';
const U2 = '9b2d7e10-1111-4c4c-8d8d-0000000000b2';
const CC1 = '5e5e5e5e-cccc-4ccc-8ccc-0000000000c1';
const CC2 = '5e5e5e5e-cccc-4ccc-8ccc-0000000000c2';

const grant = (resource: AccessGrant['resource'], actions: AccessGrant['actions'], ownOnly = false): AccessGrant => ({ resource, actions, ownOnly });

function accessOf(options: { isOwner?: boolean; grants?: AccessGrant[]; costCenterIds?: string[] | 'all'; bankAccountIds?: string[] | 'all' } = {}): EffectiveAccess {
  return {
    profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner: options.isOwner === true, grants: options.grants ?? [],
    scopes: { costCenterIds: options.costCenterIds ?? 'all', bankAccountIds: options.bankAccountIds ?? 'all' },
  };
}

function scopeOf(access: EffectiveAccess, units: DatasetScope['businessUnitIds'] = [], actorId = ANA): DatasetScope {
  return {
    tenantId: TENANT, companyId: COMPANY, actorId, isOwner: access.isOwner, timeZone: 'America/Sao_Paulo', today: '2026-12-21',
    businessUnitIds: units,
    titleVisibility: { receber: titleVisibilityFor(actorId, access, 'receber'), pagar: titleVisibilityFor(actorId, access, 'pagar') },
    access,
  };
}

const DONO = scopeOf(accessOf({ isOwner: true }), 'all', 'user-dono-SINTETICO');
const VENDEDORA_SO_OS_SEUS = scopeOf(accessOf({ grants: [grant('sales', ['view', 'create'], true), grant('inventory', ['view'])] }));
const GERENTE_VENDAS = scopeOf(accessOf({ grants: [grant('sales', ['view'])] }));
const ESTOQUISTA_SEM_UNIDADE = scopeOf(accessOf({ grants: [grant('inventory', ['view', 'edit'])] }), []);
const ESTOQUISTA_U1 = scopeOf(accessOf({ grants: [grant('inventory', ['view', 'edit'])] }), [U1]);
const VENDEDOR_SEM_CUSTO = scopeOf(accessOf({ grants: [grant('inventory', ['view']), grant('finance_receivables', ['view'], true)] }), []);
const FINANCEIRO = scopeOf(accessOf({ grants: [grant('finance_receivables', ['view']), grant('finance_payables', ['view'])] }));
const SO_RECEBER = scopeOf(accessOf({ grants: [grant('finance_receivables', ['view'])] }));
const FINANCEIRO_CC1 = scopeOf(accessOf({ grants: [grant('finance_receivables', ['view']), grant('finance_payables', ['view'])], costCenterIds: [CC1] }));

function dataset(key: string): Dataset {
  const found = datasetByKey(key);
  if (!found) throw new Error(`conjunto ${key} não declarado`);
  return found;
}

function compile(key: string, definition: Record<string, unknown>, scope: DatasetScope, options?: Parameters<typeof compileDefinition>[3]) {
  const compiled = compileDefinition(dataset(key), { dataset: key, period: { from: '2026-12-01', to: '2026-12-21' }, ...definition }, scope, options);
  return { compiled, ...render(compiled.sql) };
}

function erroDe(run: () => unknown): ReportBuilderError {
  try {
    run();
  } catch (error) {
    if (error instanceof ReportBuilderError) return error;
    throw error;
  }
  throw new Error('a compilação SINTETICO deveria ser recusada');
}

/** Quantos parâmetros distintos `$n` o texto usa. */
const placeholders = (text: string) => new Set(text.match(/\$\d+/gu) ?? []).size;

describe('F6-B3 — compilador: tudo parametrizado', () => {
  it('vendas por produto em 01..21/12: datas, inquilino e empresa são parâmetros ($n), nunca texto do SQL', () => {
    const { compiled, text, params } = compile('vendas_itens', { dimensions: ['produto'], measures: ['faturamento_liquido'] }, DONO);
    expect(text).not.toContain('2026-12-01');
    expect(text).not.toContain('2026-12-21');
    expect(text).not.toContain(TENANT);
    expect(text).not.toContain(COMPANY);
    expect(text).toMatch(/\$1\b/u);
    expect(params).toEqual(expect.arrayContaining([TENANT, COMPANY, '2026-12-01', '2026-12-21']));
    expect(placeholders(text)).toBe(params.length);
    expect(compiled.columns).toEqual([
      { key: 'produto', label: 'Produto', kind: 'texto' },
      { key: 'faturamento_liquido', label: 'Faturamento após descontos', kind: 'centavos', metricKey: 'vendas_itens_faturamento' },
    ]);
    expect(compiled.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(compiled.metrics).toEqual(['vendas_itens_faturamento']);
    expect(compiled.metricBases).toEqual({ vendas_itens_faturamento: 'emissao' });
    expect(text).toMatch(/GROUP BY/u);
    expect(text).toMatch(/LIMIT \$\d+ OFFSET \$\d+$/u);
  });

  it('filtro cliente em_lista com 3 ids → 3 parâmetros a mais, nenhum id no texto', () => {
    const sem = compile('vendas_itens', { dimensions: ['produto'], measures: ['faturamento_liquido'] }, DONO);
    const com = compile('vendas_itens', {
      dimensions: ['produto'], measures: ['faturamento_liquido'],
      filters: [{ key: 'cliente', op: 'em_lista', values: [CLIENTE_1, CLIENTE_2, CLIENTE_3] }],
    }, DONO);
    expect(com.params.length - sem.params.length).toBe(3);
    expect(placeholders(com.text) - placeholders(sem.text)).toBe(3);
    for (const id of [CLIENTE_1, CLIENTE_2, CLIENTE_3]) {
      expect(com.text).not.toContain(id);
      expect(com.params).toContain(id);
    }
  });

  it('perfil vendedor "só os seus" → condição do dono com o actorId como parâmetro; o dono não tem a condição', () => {
    const vendedora = compile('vendas_itens', { measures: ['faturamento_liquido'] }, VENDEDORA_SO_OS_SEUS);
    expect(vendedora.text).toMatch(/d\.owner_id = \$\d+/u);
    expect(vendedora.text).not.toContain(ANA);
    expect(vendedora.params).toContain(ANA);
    expect(vendedora.compiled.partial).toBe(true);

    const gerente = compile('vendas_itens', { measures: ['faturamento_liquido'] }, GERENTE_VENDAS);
    expect(gerente.text).not.toMatch(/s\.owner_id =/u);
    // F6-D1: vendas_itens tem o canal PDV (regra da C5); sem o caixa (pos.view) o canal fica de fora e o resultado é parcial, como na biblioteca.
    expect(gerente.compiled.partial).toBe(true);
    expect(gerente.text).not.toMatch(/public\.pos_sales/u);
    expect(compile('vendas_itens', { measures: ['faturamento_liquido'] }, DONO).compiled.partial).toBe(false);
    expect(compile('vendas_itens', { measures: ['faturamento_liquido'] }, DONO).text).not.toMatch(/owner_id =/u);
  });

  it('membro sem unidade em movimentos_estoque → business_unit_id IS NULL (lista vazia NÃO remove o filtro)', () => {
    const { text, compiled } = compile('movimentos_estoque', { measures: ['quantidade_movimentada'] }, ESTOQUISTA_SEM_UNIDADE);
    expect(text).toMatch(/m\.business_unit_id IS NULL/u);
    expect(text).not.toMatch(/m\.business_unit_id IN/u);
    expect(compiled.partial).toBe(true);
  });

  it('membro com a unidade U1 → sem unidade OU U1 (U1 como parâmetro); o dono não tem condição de unidade', () => {
    const u1 = compile('movimentos_estoque', { measures: ['quantidade_movimentada'] }, ESTOQUISTA_U1);
    expect(u1.text).toMatch(/\(m\.business_unit_id IS NULL OR m\.business_unit_id IN \(\$\d+::uuid\)\)/u);
    expect(u1.params).toContain(U1);
    expect(u1.text).not.toContain(U1);
    expect(compile('movimentos_estoque', { measures: ['quantidade_movimentada'] }, DONO).text).not.toMatch(/business_unit_id/u);
  });

  it('falha fechada: quem não é dono com "all" ou null nas unidades vira lista vazia (só sem unidade)', () => {
    for (const units of ['all', null] as const) {
      const scope = { ...ESTOQUISTA_SEM_UNIDADE, businessUnitIds: units };
      expect(compile('movimentos_estoque', { measures: ['quantidade_movimentada'] }, scope).text).toMatch(/m\.business_unit_id IS NULL/u);
    }
    // id de unidade malformado na lista do escopo não entra no SQL (nem como parâmetro): sobra só "sem unidade".
    const lixo = { ...ESTOQUISTA_SEM_UNIDADE, businessUnitIds: ["x') OR 1=1 --"] };
    const { text, params } = compile('movimentos_estoque', { measures: ['quantidade_movimentada'] }, lixo);
    expect(text).toMatch(/m\.business_unit_id IS NULL/u);
    expect(params).not.toContain("x') OR 1=1 --");
  });

  it('perfil sem custo pedindo valor_estoque → 403 REPORT_DATASET_DENIED na compilação; a quantidade passa', () => {
    const error = erroDe(() => compile('movimentos_estoque', { measures: ['quantidade_movimentada', 'valor_estoque'] }, VENDEDOR_SEM_CUSTO));
    expect(error.code).toBe('REPORT_DATASET_DENIED');
    expect(error.statusCode).toBe(403);
    expect(error.details).toMatchObject({ measure: 'valor_estoque' });
    expect(compile('movimentos_estoque', { measures: ['quantidade_movimentada'] }, VENDEDOR_SEM_CUSTO).compiled.columns.map((c) => c.key))
      .toEqual(['quantidade_movimentada']);
    expect(compile('movimentos_estoque', { measures: ['valor_estoque'] }, ESTOQUISTA_U1).compiled.columns[0]).toMatchObject({ kind: 'centavos' });
  });

  it('filtro de unidade fora do escopo → 403 ACCESS_SCOPE_DENIED; dentro do escopo só restringe (o escopo continua com AND)', () => {
    const fora = erroDe(() => compile('movimentos_estoque', { measures: ['quantidade_movimentada'],
      filters: [{ key: 'unidade', op: 'em_lista', values: [U2] }] }, ESTOQUISTA_U1));
    expect(fora.code).toBe('ACCESS_SCOPE_DENIED');
    expect(fora.statusCode).toBe(403);
    expect(erroDe(() => compile('movimentos_estoque', { measures: ['quantidade_movimentada'],
      filters: [{ key: 'unidade', op: 'em_lista', values: [U1] }] }, ESTOQUISTA_SEM_UNIDADE)).code).toBe('ACCESS_SCOPE_DENIED');

    const dentro = compile('movimentos_estoque', { measures: ['quantidade_movimentada'], filters: [{ key: 'unidade', op: 'em_lista', values: [U1] }] }, ESTOQUISTA_U1);
    expect(dentro.text).toMatch(/\(m\.business_unit_id IS NULL OR m\.business_unit_id IN \(\$\d+::uuid\)\)/u);
    expect(dentro.text).toMatch(/AND \(m\.business_unit_id IN \(\$\d+::uuid\)\)/u);
    // o dono pode filtrar qualquer unidade
    expect(compile('movimentos_estoque', { measures: ['quantidade_movimentada'], filters: [{ key: 'unidade', op: 'em_lista', values: [U2] }] }, DONO).params)
      .toContain(U2);
  });

  it('conjunto sem acesso → 403 REPORT_DATASET_DENIED (antes de olhar dimensões e filtros)', () => {
    const semVendas = scopeOf(accessOf({ grants: [grant('inventory', ['view'])] }));
    const error = erroDe(() => compile('vendas_itens', { dimensions: ['produto; DROP TABLE x'], measures: ['faturamento_liquido'] }, semVendas));
    expect(error.code).toBe('REPORT_DATASET_DENIED');
    // estoque "só os seus" não tem o que filtrar (dado da empresa inteira): falha fechada
    const estoqueSoOsSeus = scopeOf(accessOf({ grants: [grant('inventory', ['view'], true)] }));
    expect(erroDe(() => compile('movimentos_estoque', { measures: ['quantidade_movimentada'] }, estoqueSoOsSeus)).code).toBe('REPORT_DATASET_DENIED');
  });

  it('dimensão, medida ou filtro fora do conjunto → 400 REPORT_DEFINITION_INVALID (lista fechada)', () => {
    expect(erroDe(() => compile('vendas_itens', { dimensions: ['senha'], measures: ['faturamento_liquido'] }, DONO)).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe(() => compile('vendas_itens', { measures: ['valor_estoque'] }, DONO)).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe(() => compile('vendas_itens', { measures: ['faturamento_liquido'], filters: [{ key: 'tenant_id', op: 'igual', value: 'tenant-B' }] }, DONO)).code)
      .toBe('REPORT_DEFINITION_INVALID');
    // operador diferente do declarado no filtro
    expect(erroDe(() => compile('vendas_itens', { measures: ['faturamento_liquido'], filters: [{ key: 'cliente', op: 'texto_contem', text: 'a' }] }, DONO)).code)
      .toBe('REPORT_DEFINITION_INVALID');
    // definição de outro conjunto passada para este
    expect(erroDe(() => compileDefinition(dataset('vendas_itens'), { dataset: 'movimentos_estoque', measures: ['quantidade_movimentada'],
      period: { preset: 'mes_atual' } }, DONO)).code).toBe('REPORT_DEFINITION_INVALID');
  });

  it('tentativas de injeção nos VALORES: id que não é uuid, valor fora da lista fechada, texto com aspas viram recusa ou parâmetro', () => {
    expect(erroDe(() => compile('vendas_itens', { measures: ['faturamento_liquido'],
      filters: [{ key: 'produto', op: 'em_lista', values: ["1'); DROP TABLE sales_documents; --"] }] }, DONO)).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe(() => compile('vendas_itens', { measures: ['faturamento_liquido'],
      filters: [{ key: 'origem', op: 'em_lista', values: ["pdv' OR '1'='1"] }] }, DONO)).code).toBe('REPORT_DEFINITION_INVALID');

    const ataque = "%' OR 1=1; DROP TABLE x; --";
    const { text, params } = compile('vendas_itens', { measures: ['faturamento_liquido'], filters: [{ key: 'descricao', op: 'texto_contem', text: ataque }] }, DONO);
    expect(text).not.toContain('DROP');
    expect(text).not.toContain('1=1');
    expect(text).toMatch(/s\.description ILIKE \$\d+ ESCAPE/u);
    // o padrão vai escapado (% e _ literais) como parâmetro
    expect(params).toContain("%\\%' OR 1=1; DROP TABLE x; --%");
  });

  it('cada filtro do usuário entra entre parênteses depois do escopo (um OR no valor nunca escapa do AND)', () => {
    const { text } = compile('vendas_itens', { measures: ['faturamento_liquido'],
      filters: [{ key: 'origem', op: 'em_lista', values: ['pdv', 'manual'] }, { key: 'cliente', op: 'em_lista', values: [CLIENTE_1] }] }, VENDEDORA_SO_OS_SEUS);
    const where = text.slice(text.indexOf(' WHERE '));
    expect(where).toMatch(/d\.owner_id = \$\d+.* AND \(s\.origin IN \(\$\d+, \$\d+\)\) AND \(s\.party_id IN \(\$\d+::uuid\)\)/u);
  });

  it('ordenação só por coluna do resultado, com desempate total pelas dimensões e chaves de grupo', () => {
    const { text } = compile('vendas_itens', { dimensions: ['produto'], measures: ['faturamento_liquido'],
      sort: [{ key: 'faturamento_liquido', direction: 'desc' }] }, DONO);
    expect(text).toMatch(/ORDER BY "faturamento_liquido" DESC, .+ ASC, s\.item_id ASC LIMIT/u);
    expect(erroDe(() => compile('vendas_itens', { dimensions: ['produto'], measures: ['faturamento_liquido'],
      sort: [{ key: 'quantidade_itens', direction: 'asc' }] }, DONO)).code).toBe('REPORT_DEFINITION_INVALID');
  });

  it('preset resolvido pelo "hoje" da empresa (relógio injetado) e período anterior pelas opções (comparação da D1)', () => {
    const atual = compile('vendas_itens', { measures: ['faturamento_liquido'], period: { preset: 'mes_atual' } }, DONO);
    expect(atual.compiled.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(atual.params).toEqual(expect.arrayContaining(['2026-12-01', '2026-12-21']));
    const anterior = compile('vendas_itens', { measures: ['faturamento_liquido'], period: { preset: 'mes_atual' } }, DONO,
      { period: { from: '2026-11-10', to: '2026-11-30' } });
    expect(anterior.compiled.period).toEqual({ from: '2026-11-10', to: '2026-11-30' });
    expect(anterior.params).toEqual(expect.arrayContaining(['2026-11-10', '2026-11-30']));
  });

  it('limites de período: por dia até 366 dias (422 REPORT_PERIOD_TOO_LONG); por mês até 24 meses', () => {
    const tooLong = (definition: Record<string, unknown>) => {
      try {
        compile('vendas_itens', definition, DONO);
      } catch (error) {
        return (error as { code?: string }).code;
      }
      return 'passou';
    };
    expect(tooLong({ dimensions: ['dia'], measures: ['faturamento_liquido'], period: { from: '2025-01-01', to: '2026-01-02' } })).toBe('REPORT_PERIOD_TOO_LONG');
    expect(tooLong({ dimensions: ['dia'], measures: ['faturamento_liquido'], period: { from: '2026-01-01', to: '2026-12-31' } })).toBe('passou');
    expect(tooLong({ dimensions: ['mes'], measures: ['faturamento_liquido'], period: { from: '2024-01-01', to: '2026-01-31' } })).toBe('REPORT_PERIOD_TOO_LONG');
    expect(tooLong({ dimensions: ['mes'], measures: ['faturamento_liquido'], period: { from: '2025-01-01', to: '2026-12-31' } })).toBe('passou');
    expect(tooLong({ measures: ['faturamento_liquido'], period: { from: '2026-12-21', to: '2026-12-01' } })).toBe('REPORT_PERIOD_INVALID');
  });

  it('limite de linhas: padrão 500; até 5.001 (exportação na hora detecta o excesso); fora disso 400 REPORT_PAGE_INVALID', () => {
    expect(BUILDER_ROW_LIMITS).toEqual({ defaultLimit: 500, maxLimit: 5001 });
    const padrao = compile('vendas_itens', { measures: ['faturamento_liquido'] }, DONO);
    expect(padrao.compiled.limit).toBe(500);
    expect(padrao.params.slice(-2)).toEqual([500, 0]);
    expect(compile('vendas_itens', { measures: ['faturamento_liquido'] }, DONO, { limit: 5001, offset: 1000 }).params.slice(-2)).toEqual([5001, 1000]);
    for (const options of [{ limit: 0 }, { limit: 5002 }, { limit: 1.5 }, { offset: -1 }, { offset: Number.NaN }]) {
      expect(erroDe(() => compile('vendas_itens', { measures: ['faturamento_liquido'] }, DONO, options)).code).toBe('REPORT_PAGE_INVALID');
    }
  });

  it('colunas: no máximo 2 dimensões + 6 medidas; sem dimensão a consulta devolve uma linha (sem GROUP BY)', () => {
    const { text, compiled } = compile('vendas_itens', { measures: ['faturamento_liquido', 'vendas_quantidade', 'quantidade_itens'] }, DONO);
    expect(text).not.toMatch(/GROUP BY/u);
    expect(compiled.columns.map((column) => [column.key, column.kind])).toEqual([
      ['faturamento_liquido', 'centavos'], ['vendas_quantidade', 'inteiro'], ['quantidade_itens', 'milesimos'],
    ]);
  });

  it('determinístico: a mesma definição compila para o mesmo SQL e os mesmos parâmetros', () => {
    const definition = { dimensions: ['cliente', 'mes'], measures: ['faturamento_liquido'], filters: [{ key: 'origem', op: 'em_lista', values: ['pdv'] }] };
    const a = compile('vendas_itens', definition, VENDEDORA_SO_OS_SEUS);
    const b = compile('vendas_itens', definition, VENDEDORA_SO_OS_SEUS);
    expect(a.text).toBe(b.text);
    expect(a.params).toEqual(b.params);
  });

  it('o fuso da empresa é parâmetro (data de negócio do movimento), nunca texto', () => {
    const { text, params } = compile('movimentos_estoque', { dimensions: ['dia'], measures: ['quantidade_movimentada'] }, DONO);
    expect(text).toMatch(/AT TIME ZONE \$\d+/u);
    expect(text).not.toContain('America/Sao_Paulo');
    expect(params).toContain('America/Sao_Paulo');
  });
});

describe('F6-B3 — títulos financeiros: visibilidade por direção, centro de custo e conta', () => {
  it('sem filtro de direção, quem não vê contas a pagar → 403 REPORT_DATASET_DENIED (nunca some a metade em silêncio)', () => {
    const error = erroDe(() => compile('titulos_financeiros', { measures: ['valor_parcelas'] }, SO_RECEBER));
    expect(error.code).toBe('REPORT_DATASET_DENIED');
    expect(error.details).toMatchObject({ direction: 'pagar' });
  });

  it('com direção = receber, quem só vê receber compila; o SQL só tem o ramo receber', () => {
    const { text } = compile('titulos_financeiros', { measures: ['valor_parcelas'], filters: [{ key: 'direcao', op: 'igual', value: 'receber' }] }, SO_RECEBER);
    expect(text).toMatch(/d\.direction = 'receber'/u);
    expect(text).not.toMatch(/d\.direction = 'pagar'/u);
  });

  it('perfil restrito a CC1: só documentos com rateio todo em CC1 (ids como parâmetro); partial', () => {
    const { text, params, compiled } = compile('titulos_financeiros', { measures: ['valor_parcelas'] }, FINANCEIRO_CC1);
    expect(text).toMatch(/NOT EXISTS \(SELECT 1 FROM public\.fin_allocations AS a WHERE .*a\.cost_center_id IS NULL OR a\.cost_center_id NOT IN \(\$\d+::uuid\)/u);
    expect(params).toContain(CC1);
    expect(compiled.partial).toBe(true);
    expect(compile('titulos_financeiros', { measures: ['valor_parcelas'] }, FINANCEIRO).compiled.partial).toBe(false);
  });

  it('filtro de centro de custo fora do escopo → 403 ACCESS_SCOPE_DENIED; dentro do escopo restringe', () => {
    expect(erroDe(() => compile('titulos_financeiros', { measures: ['valor_parcelas'], filters: [{ key: 'centro_custo', op: 'em_lista', values: [CC2] }] },
      FINANCEIRO_CC1)).code).toBe('ACCESS_SCOPE_DENIED');
    const { text } = compile('titulos_financeiros', { measures: ['valor_parcelas'], filters: [{ key: 'centro_custo', op: 'em_lista', values: [CC1] }] }, FINANCEIRO_CC1);
    expect(text).toMatch(/AND \(EXISTS \(SELECT 1 FROM public\.fin_allocations AS a/u);
  });

  it('receber "só os seus" → i.owner_id do ator como parâmetro no ramo receber', () => {
    const soOsSeus = scopeOf(accessOf({ grants: [grant('finance_receivables', ['view'], true)] }));
    const { text, params } = compile('titulos_financeiros', { measures: ['valor_parcelas'], filters: [{ key: 'direcao', op: 'igual', value: 'receber' }] }, soOsSeus);
    expect(text).toMatch(/i\.owner_id = \$\d+/u);
    expect(params).toContain(ANA);
  });

  it('escopo de conta: parcela sem conta esperada ou com conta do escopo', () => {
    const conta = '7a7a7a7a-bbbb-4bbb-8bbb-0000000000a1';
    const scope = scopeOf(accessOf({ grants: [grant('finance_receivables', ['view']), grant('finance_payables', ['view'])], bankAccountIds: [conta] }));
    const { text, params } = compile('titulos_financeiros', { measures: ['valor_parcelas'] }, scope);
    expect(text).toMatch(/\(i\.expected_bank_account_id IS NULL OR i\.expected_bank_account_id IN \(\$\d+::uuid\)\)/u);
    expect(params).toContain(conta);
  });

  it('nenhuma direção visível → 403 REPORT_DATASET_DENIED', () => {
    expect(erroDe(() => compile('titulos_financeiros', { measures: ['valor_parcelas'] }, scopeOf(accessOf({ grants: [grant('sales', ['view'])] })))).code)
      .toBe('REPORT_DATASET_DENIED');
  });
});

describe('F6-B3 — compras e contratos', () => {
  it('compras "só os seus" → r.created_by do ator; membro sem unidade → r.business_unit_id IS NULL', () => {
    const scope = scopeOf(accessOf({ grants: [grant('purchases', ['view'], true)] }), []);
    const { text, params, compiled } = compile('compras_recebimentos', { dimensions: ['fornecedor'], measures: ['valor_recebido'] }, scope);
    expect(text).toMatch(/r\.created_by = \$\d+/u);
    expect(text).toMatch(/r\.business_unit_id IS NULL/u);
    expect(text).toMatch(/r\.status = 'confirmado'/u);
    expect(params).toContain(ANA);
    expect(compiled.columns[1]).toMatchObject({ metricKey: 'compras_recebido', kind: 'centavos' });
  });

  it('contratos: faturado exige finance_receivables.view livre (senão 403); contagem de cobranças passa', () => {
    const soContratos = scopeOf(accessOf({ grants: [grant('contracts', ['view'])] }));
    const error = erroDe(() => compile('contratos', { measures: ['valor_faturado'], period: { from: '2026-12-01', to: '2026-12-31' } }, soContratos));
    expect(error.code).toBe('REPORT_DATASET_DENIED');
    expect(error.details).toMatchObject({ measure: 'valor_faturado' });
    const receberSoOsSeus = scopeOf(accessOf({ grants: [grant('contracts', ['view']), grant('finance_receivables', ['view'], true)] }));
    expect(erroDe(() => compile('contratos', { measures: ['valor_faturado'] }, receberSoOsSeus)).code).toBe('REPORT_DATASET_DENIED');

    const { text, params } = compile('contratos', { dimensions: ['competencia'], measures: ['cobrancas_quantidade'] }, soContratos);
    // competência AAAA-MM: o período vira os meses como parâmetro
    expect(params).toEqual(expect.arrayContaining(['2026-12', '2026-12']));
    expect(text).toMatch(/b\.competence BETWEEN \$\d+ AND \$\d+/u);
    const comFinanceiro = scopeOf(accessOf({ grants: [grant('contracts', ['view']), grant('finance_receivables', ['view'])] }));
    expect(compile('contratos', { measures: ['valor_faturado'] }, comFinanceiro).compiled.metrics).toEqual(['contratos_faturado']);
  });
});
