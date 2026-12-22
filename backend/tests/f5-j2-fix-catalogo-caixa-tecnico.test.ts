import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS, type PresetProfileKey } from '../shared/src/access-control.js';
import * as history from './helpers/access-matrix-history.js';

/*
 * F5-J2-FIX: defeito achado pelo e2e da F5-J2. Os perfis prontos "Operador de caixa" e "Técnico" não viam o
 * catálogo de produtos (products: view):
 *  - o Caixa (SaleScreen) só mostra o leitor de código/catálogo com can("products", "view") — o operador de caixa
 *    não conseguia vender pelo leitor (plano F5, J2 Passo 2);
 *  - na OS, o campo "Serviço de mão de obra" busca em GET /api/catalog/items, que exige products: view — o técnico
 *    não conseguia apontar a mão de obra (plano F5, J2 Passo 4);
 *  - (extensão) o Estoquista: na contagem de inventário e na conferência do recebimento todo item aparecia como "Produto"
 *    (sem o nome) — com mais de um produto não dava para saber o que contar.
 * Correção: products [view] (só ver, sem "só os seus") nos três, a mesma concessão do vendedor. Nada mais muda na matriz.
 * F5-J2D (triagem I2): ver o catálogo não é ver custo — o servidor omite o custo cadastrado de quem não pode ver custo (R-F5-08;
 * operador de caixa e técnico recebem o catálogo sem custo). Prova em catalog-cost-visibility.test.ts.
 * A especificação está escrita à mão aqui.
 */
const PRODUCTS_VIEW = { resource: 'products', actions: ['view'], ownOnly: false };

function grant(key: PresetProfileKey, resource: string) {
  return PRESET_PROFILES[key].grants.find((item) => item.resource === resource);
}

describe('F5-J2-FIX: operador de caixa, técnico e estoquista veem o catálogo de produtos', () => {
  it.each(['operador_caixa', 'tecnico', 'estoquista'] as const)('"%s" tem products [view], sem "só os seus" e sem outras ações', (key) => {
    expect(grant(key, 'products')).toEqual(PRODUCTS_VIEW);
  });

  it('a concessão nova fica no fim da lista de cada um dos três perfis (recurso novo entra no fim)', () => {
    expect(PRESET_PROFILES.operador_caixa.grants.map((item) => item.resource)).toEqual(['pos', 'inventory', 'products']);
    expect(PRESET_PROFILES.tecnico.grants.map((item) => item.resource)).toEqual(['calendar', 'inventory', 'service_orders', 'products']);
    expect(PRESET_PROFILES.estoquista.grants.map((item) => item.resource)).toEqual(['inventory', 'purchases', 'products']);
  });

  it('o resto do quadro dos três perfis não muda (pos, agenda, estoque, compras, OS) e nenhum ganha fiscal', () => {
    expect(grant('operador_caixa', 'pos')).toEqual({ resource: 'pos', actions: ['view', 'create', 'edit'], ownOnly: true });
    expect(grant('operador_caixa', 'inventory')).toEqual({ resource: 'inventory', actions: ['view'], ownOnly: false });
    expect(grant('tecnico', 'calendar')).toEqual({ resource: 'calendar', actions: ['view', 'edit'], ownOnly: true });
    expect(grant('tecnico', 'inventory')).toEqual({ resource: 'inventory', actions: ['view'], ownOnly: false });
    expect(grant('tecnico', 'service_orders')).toEqual({ resource: 'service_orders', actions: ['view', 'edit'], ownOnly: true });
    expect(grant('estoquista', 'inventory')).toEqual({ resource: 'inventory', actions: ['view', 'create', 'edit'], ownOnly: false });
    expect(grant('estoquista', 'purchases')).toEqual({ resource: 'purchases', actions: ['view', 'create', 'edit'], ownOnly: false });
    for (const key of ['operador_caixa', 'tecnico', 'estoquista'] as const) {
      for (const resource of ['fiscal', 'fiscal_setup', 'fiscal_received', 'sales', 'customers']) {
        expect(grant(key, resource), `${key}.${resource}`).toBeUndefined();
      }
    }
  });

  it('a mesma concessão de catálogo do vendedor (ver o catálogo, sem custo para quem não vê custo: catalog-cost-visibility.test.ts)', () => {
    expect(grant('vendedor', 'products')).toEqual(PRODUCTS_VIEW);
    expect(grant('operador_caixa', 'products')).toEqual(grant('vendedor', 'products'));
    expect(grant('tecnico', 'products')).toEqual(grant('vendedor', 'products'));
    expect(grant('estoquista', 'products')).toEqual(grant('vendedor', 'products'));
  });

  it('o histórico registra exatamente as três concessões (ADDED_IN_F5J2FIX) e a matriz da F5-A1 é a atual sem elas', () => {
    expect(history.ADDED_IN_F5J2FIX).toEqual([
      { key: 'operador_caixa', resource: 'products', actions: ['view'], ownOnly: false },
      { key: 'tecnico', resource: 'products', actions: ['view'], ownOnly: false },
      { key: 'estoquista', resource: 'products', actions: ['view'], ownOnly: false },
    ]);
    // F6-A1: a troca de reports (CHANGED_IN_F6A1) é da 20261221000100, não da F5-J2-FIX.
    const now = history.presetGrantRowsBeforeF6(ACCESS_RESOURCES);
    const atF5A1 = history.presetGrantRowsAtF5A1(ACCESS_RESOURCES);
    expect(now.length - atF5A1.length).toBe(3);
    const differs = now.filter((row) => !atF5A1.some((old) => old.key === row.key && old.resource === row.resource
      && JSON.stringify(old.actions) === JSON.stringify(row.actions) && old.ownOnly === row.ownOnly));
    expect(differs).toEqual(history.ADDED_IN_F5J2FIX);
    // Contagens: só os três perfis ganham uma concessão; os outros 8 ficam iguais.
    const counts = new Map(history.presetGrantCountsWithin(ACCESS_RESOURCES));
    const countsAtF5A1 = new Map(history.presetGrantCountsAtF5A1(ACCESS_RESOURCES));
    for (const key of PRESET_PROFILE_KEYS) {
      const delta = key === 'operador_caixa' || key === 'tecnico' || key === 'estoquista' ? 1 : 0;
      expect(counts.get(key), key).toBe((countsAtF5A1.get(key) ?? 0) + delta);
    }
    expect(countsAtF5A1.get('operador_caixa')).toBe(2);
    expect(countsAtF5A1.get('tecnico')).toBe(3);
    expect(countsAtF5A1.get('estoquista')).toBe(2);
  });
});
