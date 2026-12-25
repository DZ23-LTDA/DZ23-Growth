import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { titleVisibilityFor } from '../api/src/finance/ledger/title-visibility.js';
import { compileDefinition } from '../api/src/reports/builder/compile.js';
import { datasetByKey } from '../api/src/reports/builder/datasets/index.js';

import type { AccessGrant, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatasetScope } from '../api/src/reports/builder/dataset.types.js';

/*
 * FIX-F6-W4 (leitura própria, ponto 3): o construtor mostrava mais que a fonte em dois conjuntos.
 * - contratos.valor_faturado: a biblioteca (C3, R-F6-11) exige contas a receber da empresa inteira; o construtor só olhava o
 *   "só os seus" e entregava o total a quem tem centro de custo ou conta restritos;
 * - movimentos_estoque: durante a contagem cega (FIX-O11A), quem não aprova inventário não vê a quantidade do produto em
 *   contagem; o construtor somava os movimentos dele, o que dá o saldo esperado. A prova com dados está em
 *   `f6-construtor-contagem-cega.integration.test.ts`.
 */
const CC1 = '5e5e5e5e-cccc-4ccc-8ccc-0000000000c1';
const grant = (resource: AccessGrant['resource'], actions: AccessGrant['actions'], ownOnly = false): AccessGrant => ({ resource, actions, ownOnly });

function scopeOf(grants: AccessGrant[], scopes: Partial<EffectiveAccess['scopes']> = {}, isOwner = false): DatasetScope {
  const access: EffectiveAccess = { profileId: 'p-SINTETICO', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { costCenterIds: 'all', bankAccountIds: 'all', ...scopes } };
  return {
    tenantId: 'tenant-SINTETICO', companyId: 'empresa-SINTETICO', actorId: 'u-1', isOwner, timeZone: 'America/Sao_Paulo', today: '2026-12-21', businessUnitIds: isOwner ? 'all' : [],
    titleVisibility: { receber: titleVisibilityFor('u-1', access, 'receber'), pagar: titleVisibilityFor('u-1', access, 'pagar') }, access,
  };
}
const compile = (key: string, measure: string, scope: DatasetScope) =>
  compileDefinition(datasetByKey(key)!, { dataset: key, measures: [measure], period: { from: '2026-12-01', to: '2026-12-31' } }, scope);
const texto = (key: string, measure: string, scope: DatasetScope) => new PgDialect().sqlToQuery(compile(key, measure, scope).sql).sql;

describe('FIX-F6-W4: contratos.valor_faturado exige contas a receber da empresa inteira', () => {
  const grants = [grant('contracts', ['view']), grant('finance_receivables', ['view'])];

  it.each([['centro de custo', { costCenterIds: [CC1] }], ['conta', { bankAccountIds: [CC1] }], ['nenhum centro', { costCenterIds: [] }]] as const)('%s restrito → 403 REPORT_DATASET_DENIED', (_nome, scopes) => {
    const scope = scopeOf(grants, { ...scopes } as Partial<EffectiveAccess['scopes']>);
    expect(() => compile('contratos', 'valor_faturado', scope)).toThrowError(expect.objectContaining({ code: 'REPORT_DATASET_DENIED', statusCode: 403 }));
    // A contagem de cobranças continua: não é dinheiro do contas a receber.
    expect(compile('contratos', 'cobrancas_quantidade', scope).metrics).toEqual(['contratos_cobrancas_quantidade']);
  });

  it('sem restrição e o dono → continua', () => {
    expect(compile('contratos', 'valor_faturado', scopeOf(grants)).metrics).toEqual(['contratos_faturado']);
    expect(compile('contratos', 'valor_faturado', scopeOf([], {}, true)).metrics).toEqual(['contratos_faturado']);
  });
});

describe('FIX-F6-W4: movimentos_estoque respeita a contagem cega', () => {
  it('quem não aprova inventário → o produto em contagem cega ativa fica fora; quem aprova e o dono → sem corte', () => {
    const semAprovar = texto('movimentos_estoque', 'quantidade_movimentada', scopeOf([grant('inventory', ['view', 'edit'])]));
    expect(semAprovar).toMatch(/NOT EXISTS \(SELECT 1 FROM public\.inventory_counts/u);
    for (const scope of [scopeOf([grant('inventory', ['view', 'approve'])]), scopeOf([], {}, true)]) {
      expect(texto('movimentos_estoque', 'quantidade_movimentada', scope)).not.toContain('inventory_counts');
    }
  });

  it('R-F6-86: o sinal pergunta só se há contagem cega ativa na empresa (sim ou não, sem produto); quem aprova e o dono não perguntam', () => {
    const dataset = datasetByKey('movimentos_estoque')!;
    const query = new PgDialect().sqlToQuery(dataset.blindCount!(scopeOf([grant('inventory', ['view', 'edit'])]))!);
    expect(query.sql).toMatch(/^EXISTS \(SELECT 1 FROM public\.inventory_counts/u);
    expect(query.sql).not.toMatch(/product/u);
    expect(query.params).toEqual(['tenant-SINTETICO', 'empresa-SINTETICO']);
    for (const scope of [scopeOf([grant('inventory', ['view', 'approve'])]), scopeOf([], {}, true)]) expect(dataset.blindCount!(scope)).toBeNull();
  });

  it('a limitação diz que o produto em contagem fica fora', () => {
    expect(datasetByKey('movimentos_estoque')!.limitations.join(' ')).toMatch(/contagem cega/iu);
  });
});
