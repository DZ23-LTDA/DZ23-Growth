import { describe, expect, it } from 'vitest';

import {
  CatalogError,
  InMemoryCatalogRepository,
  contractItemReferences,
  pricingItemReferences,
  salesItemReferences,
} from '../api/src/catalog/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemoryContractsRepository } from '../api/src/recurring-contracts/index.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';

import type { CatalogItemInput } from '../api/src/catalog/index.js';

/*
 * F2-C3 (achado da auditoria da onda 1): o catálogo em memória (app de teste) passa a olhar as
 * MESMAS referências do Postgres (`FUTURE_ITEM_REFERENCES` em catalog.repository.ts): item numa
 * tabela de preço (mesmo de tabela excluída — a linha continua no banco), numa venda ou num
 * contrato é "em uso": `isReferenced` diz true e `softDelete` recusa com CATALOG_ITEM_IN_USE.
 * Sem fontes, só o kit conta (o comportamento de antes). Empresa B não enxerga uso da A.
 */
const scopeA = { tenantId: 'tenant-c3', companyId: 'empresa-a' };
const scopeB = { tenantId: 'tenant-c3', companyId: 'empresa-b' };
const PARTY = 'c3c3a000-0000-4000-8000-000000000001';
const actor = 'user-dono';

function product(sku: string): CatalogItemInput {
  return { type: 'produto', format: 'simples', name: `Produto ${sku}`, sku, unit: 'UN', salePriceCents: 1000, fiscal: {} };
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return error instanceof CatalogError ? error.code : `OUTRO: ${(error as Error).message}`;
  }
  return 'NO_ERROR';
}

function setup() {
  const pricing = new InMemoryPricingRepository();
  const sales = new InMemorySalesRepository();
  const contracts = new InMemoryContractsRepository();
  const catalog = new InMemoryCatalogRepository({
    references: [pricingItemReferences(pricing), salesItemReferences(sales), contractItemReferences(contracts)],
  });
  const create = (sku: string, scope = scopeA) => catalog.transaction((tx) => catalog.create(tx, scope, product(sku), actor));
  return { pricing, sales, contracts, catalog, create };
}

describe('catálogo em memória: referências iguais às do Postgres', () => {
  it('item em tabela de preço (inclusive de tabela excluída) está em uso', async () => {
    const { pricing, catalog, create } = setup();
    const item = await create('P1');
    const list = await pricing.transaction((tx) => pricing.createPriceList(tx, scopeA, { name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true, items: [{ itemId: item.id, priceCents: 900 }] }, actor));
    expect(await catalog.isReferenced(scopeA, item.id)).toBe(true);
    expect(await codeOf(catalog.transaction((tx) => catalog.softDelete(tx, scopeA, item.id, actor)))).toBe('CATALOG_ITEM_IN_USE');
    await pricing.transaction((tx) => pricing.softDeletePriceList(tx, scopeA, list.id, actor));
    expect(await catalog.isReferenced(scopeA, item.id)).toBe(true);
    // Outra empresa não vê o uso da A.
    expect(await catalog.isReferenced(scopeB, item.id)).toBe(false);
  });

  it('item numa venda está em uso', async () => {
    const { sales, catalog, create } = setup();
    const item = await create('V1');
    await sales.transaction((tx) => sales.create(tx, scopeA, {
      kind: 'orcamento', number: 1, partyId: PARTY, issueDate: '2026-12-02', ownerId: actor,
      items: [{ itemId: item.id, description: 'Produto V1', quantity: '1', unitPriceCents: 1000 }],
      discount: { type: 'valor', value: 0 }, freightCents: 0,
      installments: [{ number: 1, dueDate: '2026-12-30', amountCents: 1000, method: 'pix' }],
    }, actor));
    expect(await catalog.isReferenced(scopeA, item.id)).toBe(true);
    expect(await codeOf(catalog.transaction((tx) => catalog.softDelete(tx, scopeA, item.id, actor)))).toBe('CATALOG_ITEM_IN_USE');
  });

  it('item num contrato recorrente está em uso', async () => {
    const { contracts, catalog, create } = setup();
    const item = await create('C1');
    await contracts.transaction((tx) => contracts.create(tx, scopeA, {
      number: 1,
      partyId: PARTY,
      items: [{ itemId: item.id, description: 'Mensalidade', quantity: '1', unitPriceCents: 19_990 }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 },
      ownerId: actor,
    }, actor));
    expect(await catalog.isReferenced(scopeA, item.id)).toBe(true);
    expect(await codeOf(catalog.transaction((tx) => catalog.softDelete(tx, scopeA, item.id, actor)))).toBe('CATALOG_ITEM_IN_USE');
  });

  it('item sem uso continua podendo ser excluído; sem fontes, só o kit conta (como antes)', async () => {
    const { catalog, create } = setup();
    const loose = await create('L1');
    expect(await catalog.isReferenced(scopeA, loose.id)).toBe(false);
    await catalog.transaction((tx) => catalog.softDelete(tx, scopeA, loose.id, actor));
    expect(await catalog.get(scopeA, loose.id)).toBeNull();

    const plain = new InMemoryCatalogRepository();
    const item = await plain.transaction((tx) => plain.create(tx, scopeA, product('S1'), actor));
    expect(await plain.isReferenced(scopeA, item.id)).toBe(false);
  });
});
