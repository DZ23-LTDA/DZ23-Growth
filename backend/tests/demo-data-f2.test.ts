import { describe, expect, it } from 'vitest';

import { BUSINESS_BRANCHES } from '../shared/src/business-branch.js';
import {
  DEMO_COUNTS,
  DEMO_DOMAIN_RESOURCES,
  DEMO_RECORD_TOTAL,
  DEMO_RESOURCES,
  DEMO_WORKSPACE_RESOURCES,
  demoFixturesFor,
  markDemoFixtures,
} from '../api/src/onboarding-missions/demo-fixtures.js';

import type { DemoFixture } from '../api/src/onboarding-missions/demo-fixtures.js';

/*
 * F2-I1: a demonstração grava no domínio novo (sem banco; a gravação em parties, catalog_items,
 * crm_opportunities e sales_documents com is_demo = true, o lote removível e o RLS entre empresas
 * estão em demo-data.integration.test.ts):
 *   - pessoas (clientes), itens do catálogo, oportunidades e 2 orçamentos — nenhuma venda, nenhum título;
 *   - tarefas continuam nos registros genéricos (não migraram na F2); compromisso não entra mais na demonstração (F5-L1:
 *     a agenda antiga não grava; a agenda nova é a tabela appointments);
 *   - nada vai para contacts, products ou deals (recursos antigos que a I3 fecha).
 */
const NOW = new Date('2026-12-02T12:00:00.000Z');
const of = (fixtures: readonly DemoFixture[], resource: DemoFixture['resource']) => fixtures.filter((fixture) => fixture.resource === resource);

describe('demonstração no domínio novo (F2-I1)', () => {
  it('recursos: pessoas, itens, oportunidades e orçamentos no domínio novo; só tarefas nos registros (sem compromisso)', () => {
    expect([...DEMO_DOMAIN_RESOURCES].sort()).toEqual(['catalog_items', 'crm_opportunities', 'parties', 'sales_quotes']);
    // F5-L1: compromisso não é mais gravado no JSON antigo de agenda (a agenda é a tabela appointments).
    expect([...DEMO_WORKSPACE_RESOURCES].sort()).toEqual(['tasks']);
    expect([...DEMO_RESOURCES].sort()).toEqual([...DEMO_DOMAIN_RESOURCES, ...DEMO_WORKSPACE_RESOURCES].sort());
    for (const legacy of ['contacts', 'products', 'deals', 'finance', 'pos-quotes']) expect(DEMO_RESOURCES as readonly string[]).not.toContain(legacy);
    expect(DEMO_COUNTS).toEqual({ parties: 5, catalog_items: 5, tasks: 3, crm_opportunities: 3, sales_quotes: 2 });
    expect(DEMO_RECORD_TOTAL).toBe(18);
  });

  it.each(BUSINESS_BRANCHES)('ramo %s: 18 registros; nenhuma venda e nenhum título', (branch) => {
    const fixtures = demoFixturesFor(branch, NOW);
    expect(fixtures).toHaveLength(DEMO_RECORD_TOTAL);
    for (const resource of DEMO_RESOURCES) expect(of(fixtures, resource), resource).toHaveLength(DEMO_COUNTS[resource]);
    for (const quote of of(fixtures, 'sales_quotes')) {
      expect(['rascunho', 'enviado']).toContain(quote.data.status);
      expect(quote.data).not.toHaveProperty('kind');
      expect(quote.data).not.toHaveProperty('installments');
    }
  });

  it('pessoas são clientes fictícios, sem documento nem telefone, com e-mail de domínio reservado', () => {
    for (const branch of [...BUSINESS_BRANCHES, undefined]) {
      const parties = of(demoFixturesFor(branch, NOW), 'parties');
      expect(parties.map((party) => party.data.name)).toEqual([1, 2, 3, 4, 5].map((n) => `Cliente Exemplo ${n}`));
      for (const party of parties) {
        expect(party.data).toMatchObject({ kind: 'pj', roles: ['customer'] });
        expect(String(party.data.email)).toMatch(/@example\.com$/u);
        for (const key of ['document', 'documentValue', 'cpf', 'cnpj', 'phone', 'mobile']) expect(party.data).not.toHaveProperty(key);
      }
    }
  });

  it('itens seguem o ramo (serviços só serviços; comércio e indústria só produtos; misto os dois) e o preço é em centavos', () => {
    const types = (branch: (typeof BUSINESS_BRANCHES)[number] | undefined) => new Set(of(demoFixturesFor(branch, NOW), 'catalog_items').map((item) => item.data.type));
    expect(types('servicos')).toEqual(new Set(['servico']));
    expect(types('comercio')).toEqual(new Set(['produto']));
    expect(types('industria')).toEqual(new Set(['produto']));
    expect(types('misto')).toEqual(new Set(['produto', 'servico']));
    expect(types(undefined)).toEqual(new Set(['produto', 'servico']));
    for (const item of of(demoFixturesFor('comercio', NOW), 'catalog_items')) {
      expect(Number.isSafeInteger(item.data.salePriceCents)).toBe(true);
      expect(item.data.salePriceCents as number).toBeGreaterThan(0);
      expect(String(item.data.name)).toMatch(/exemplo/iu);
    }
  });

  it('oportunidades e orçamentos apontam pessoas e itens da própria demonstração; linhas fecham ao centavo', () => {
    for (const branch of BUSINESS_BRANCHES) {
      const fixtures = demoFixturesFor(branch, NOW);
      const partyRefs = new Set(of(fixtures, 'parties').map((party) => party.data.ref));
      const itemRefs = new Set(of(fixtures, 'catalog_items').map((item) => item.data.ref));
      for (const opportunity of of(fixtures, 'crm_opportunities')) {
        expect(partyRefs.has(opportunity.data.partyRef)).toBe(true);
        expect(String(opportunity.data.title)).toMatch(/exemplo/iu);
        expect(Number.isSafeInteger(opportunity.data.valueCents)).toBe(true);
      }
      for (const quote of of(fixtures, 'sales_quotes')) {
        expect(partyRefs.has(quote.data.partyRef)).toBe(true);
        const lines = quote.data.lines as Array<{ itemRef: string; quantity: number; unitPriceCents: number }>;
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(itemRefs.has(line.itemRef)).toBe(true);
          expect(Number.isSafeInteger(line.quantity) && line.quantity > 0).toBe(true);
          expect(Number.isSafeInteger(line.unitPriceCents) && line.unitPriceCents > 0).toBe(true);
        }
      }
    }
  });

  it('sem CPF/CNPJ em lugar nenhum e a marcação só em markDemoFixtures', () => {
    const fixtures = demoFixturesFor('misto', NOW);
    for (const fixture of fixtures) {
      expect(JSON.stringify(fixture.data).replace(/[.\-/]/gu, '')).not.toMatch(/\d{11}/u);
      expect(fixture.data).not.toHaveProperty('__demo');
    }
    for (const fixture of markDemoFixtures(fixtures, 'lote-1')) expect(fixture.data).toMatchObject({ __demo: true, __demoBatchId: 'lote-1' });
  });
});
