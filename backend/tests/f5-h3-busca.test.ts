import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { buildSearchQuery } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';
import { SEARCH_CURRENT_PHASE, SEARCH_TYPES, SEARCH_TYPE_AVAILABLE_FROM, availableSearchTypes, parseSearchTypes } from '../api/src/search/search-text.js';

import type { SearchCandidate, SearchRepository, SearchRepositoryInput } from '../api/src/search/search.repository.js';
import type { SearchAccessPort } from '../api/src/search/search.service.js';
import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';

/*
 * F5-H3 (REQ-F5-110, 024): a busca global ganha a "ordem de serviço" (por número e cliente) e o produto passa a trazer o saldo.
 * Pedido de compra por número e fornecedor já existe (FIX-O7 lote A; `search-f5-compras.test.ts`). Tudo "nada anunciado sem
 * funcionar": o tipo novo vale a partir da F5 (a virada é da J1) e o saldo só aparece para quem vê o estoque da empresa, nos
 * depósitos que a pessoa enxerga. Sem banco (SQL renderizado e repositório falso); o Postgres real está em f5-h3.integration.test.ts.
 * Dados SINTETICOS.
 */
const TENANT = 'tenant-h3';
const COMPANY = 'company-a';
const UNIT_1 = 'd0000000-0000-4000-8000-000000000001';
const UNIT_2 = 'd0000000-0000-4000-8000-000000000002';

function accessFor(key: PresetProfileKey, grants?: AccessGrant[]): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `perfil-${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: grants ?? preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const ACCESS: Record<string, EffectiveAccess> = {
  'u-dono': accessFor('dono'),
  'u-gerente': accessFor('somente_leitura', [
    { resource: 'service_orders', actions: ['view'], ownOnly: false }, { resource: 'products', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions: ['view'], ownOnly: false },
  ]),
  // OS "só os seus" (técnico): só a OS em que é técnico ou vendedor.
  'u-tecnico': accessFor('somente_leitura', [{ resource: 'service_orders', actions: ['view'], ownOnly: true }]),
  // Estoque "só os seus": o saldo é da empresa inteira (sem dono por registro), então este perfil não o vê.
  'u-estoque-so-seus': accessFor('somente_leitura', [{ resource: 'products', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions: ['view'], ownOnly: true }]),
  'u-sem-estoque': accessFor('somente_leitura', [{ resource: 'products', actions: ['view'], ownOnly: false }]),
  'u-sem-nada': accessFor('somente_leitura', [{ resource: 'customers', actions: ['view'], ownOnly: false }]),
};
const port: SearchAccessPort = { effectiveFor: async ({ userId }) => ACCESS[userId] ?? null };

const os = (id: string, data: Record<string, unknown>): SearchCandidate => ({ type: 'service_order', id, data, createdBy: null });
const OS_ROWS: SearchCandidate[] = [
  os('os-1', { number: 'OS-000001', partyName: 'Maria Souza SINTETICO', status: 'em_execucao', ownerId: 'u-tecnico', businessUnitId: null }),
  os('os-2', { number: 'OS-000002', partyName: 'Maria Souza SINTETICO', status: 'aguardando_aceite', ownerId: 'u-outro', businessUnitId: UNIT_1 }),
  os('os-3', { number: 'OS-000003', partyName: 'Maria Souza SINTETICO', status: 'concluida', ownerId: 'u-outro', businessUnitId: UNIT_2 }),
];
const PRODUCT_ROWS: SearchCandidate[] = [
  { type: 'product', id: 'p-1', data: { name: 'Farinha SINTETICO', sku: 'FAR-1', itemType: 'produto', ownerId: 'u-dono', onHandMilli: 12_500 }, createdBy: null },
  { type: 'product', id: 'p-2', data: { name: 'Corte SINTETICO', sku: 'SRV-1', itemType: 'servico', ownerId: 'u-dono', onHandMilli: null }, createdBy: null },
  { type: 'product', id: 'p-3', data: { name: 'Pedra SINTETICO', sku: 'PED-1', itemType: 'produto', ownerId: 'u-dono', onHandMilli: 0 }, createdBy: null },
];

class MemoryRepository implements SearchRepository {
  readonly calls: SearchRepositoryInput[] = [];
  async search(input: SearchRepositoryInput): Promise<SearchCandidate[]> {
    this.calls.push(input);
    const asked = new Set(input.types.map((filter) => filter.type));
    return [...OS_ROWS, ...PRODUCT_ROWS].filter((row) => asked.has(row.type));
  }
}

function search(actorId: string, types: Array<(typeof SEARCH_TYPES)[number]>, options: { businessUnitIds?: string[]; phase?: 'F4' | 'F5' } = {}) {
  const repository = new MemoryRepository();
  // FIX-O15A (R4-M-01): sem contagem cega ativa (a porta é obrigatória; sem ela quem não aprova não vê saldo — fix-o15a-*).
  const service = new SearchService({ repository, access: port, phase: options.phase ?? 'F5', blindCounts: { companyBlindCounts: async () => [] } });
  return {
    repository,
    run: () => service.search({ tenantId: TENANT, companyId: COMPANY, actorId, query: 'sintetico', types, businessUnitIds: options.businessUnitIds ?? [] }),
  };
}
const ids = (results: Array<{ id: string }>) => results.map((result) => result.id).sort();

describe('F5-H3: tipo "ordem de serviço" na busca — fase', () => {
  it('existe, vale a partir da F5 e continua valendo na fase atual do produto (F6, virada da F6-J1)', () => {
    expect(SEARCH_TYPES).toContain('service_order');
    expect(SEARCH_TYPE_AVAILABLE_FROM.service_order).toBe('F5');
    expect(availableSearchTypes('F4')).not.toContain('service_order');
    expect(availableSearchTypes('F5')).toContain('service_order');
    expect(SEARCH_CURRENT_PHASE).toBe('F6');
    expect(parseSearchTypes('service_order,purchase')).toEqual(['service_order', 'purchase']);
  });

  it('na fase F4 o tipo nem é consultado; na F5 é', async () => {
    const before = search('u-dono', ['service_order'], { phase: 'F4' });
    expect((await before.run()).results).toEqual([]);
    expect(before.repository.calls).toEqual([]);
    const after = search('u-dono', ['service_order'], { phase: 'F5' });
    expect((await after.run()).results.length).toBeGreaterThan(0);
  });
});

describe('F5-H3: busca da ordem de serviço (número e cliente, com acesso)', () => {
  it('título com o número, subtítulo com o cliente e a situação, e link para a OS', async () => {
    const results = (await search('u-dono', ['service_order']).run()).results;
    expect(results.find((result) => result.id === 'os-1')).toEqual({
      type: 'service_order', id: 'os-1', title: 'Ordem de serviço OS-000001', subtitle: 'Maria Souza SINTETICO · Em execução', href: '/dashboard/ordens-de-servico?registro=os-1',
    });
    expect(results.find((result) => result.id === 'os-2')?.subtitle).toBe('Maria Souza SINTETICO · Aguardando aceite');
  });

  it('unidade de negócio: o dono vê todas; os outros, a OS sem unidade e a das suas unidades; lista vazia = só a sem unidade', async () => {
    const owner = search('u-dono', ['service_order'], { businessUnitIds: [] });
    expect(ids((await owner.run()).results)).toEqual(['os-1', 'os-2', 'os-3']);
    expect(owner.repository.calls[0]!.types[0]).not.toHaveProperty('businessUnitIds');

    const inUnit = search('u-gerente', ['service_order'], { businessUnitIds: [UNIT_1] });
    expect(ids((await inUnit.run()).results)).toEqual(['os-1', 'os-2']);
    expect(inUnit.repository.calls[0]!.types[0]).toMatchObject({ businessUnitIds: [UNIT_1] });

    const noUnit = search('u-gerente', ['service_order'], { businessUnitIds: [] });
    expect(ids((await noUnit.run()).results)).toEqual(['os-1']);
    // Lista vazia vai como lista (só sem unidade), nunca como "sem filtro".
    expect(noUnit.repository.calls[0]!.types[0]).toMatchObject({ businessUnitIds: [] });
  });

  it('"só os seus" (técnico) acha só a OS dele: filtro do banco pelo dono e conferência por registro', async () => {
    const own = search('u-tecnico', ['service_order'], { businessUnitIds: [UNIT_1, UNIT_2] });
    expect(ids((await own.run()).results)).toEqual(['os-1']);
    expect(own.repository.calls[0]!.types[0]).toMatchObject({ ownerId: 'u-tecnico' });
  });

  it('quem não vê ordens de serviço não recebe resultado nem dispara consulta', async () => {
    const none = search('u-sem-nada', ['service_order']);
    expect((await none.run()).results).toEqual([]);
    expect(none.repository.calls).toEqual([]);
  });
});

describe('F5-H3: produto com saldo na busca', () => {
  it('quem vê o estoque da empresa recebe o saldo (em mãos) no subtítulo; serviço não tem saldo; zero aparece como 0,000', async () => {
    const results = (await search('u-gerente', ['product']).run()).results;
    expect(results.find((result) => result.id === 'p-1')).toMatchObject({ title: 'Farinha SINTETICO', subtitle: 'FAR-1 · Saldo 12,500' });
    expect(results.find((result) => result.id === 'p-2')?.subtitle).toBe('SRV-1 · Serviço');
    expect(results.find((result) => result.id === 'p-3')?.subtitle).toBe('PED-1 · Saldo 0,000');
  });

  it('o saldo é pedido ao banco só para quem vê o estoque inteiro: dono (todas as unidades), gerente (as suas) ou nenhum', async () => {
    const owner = search('u-dono', ['product'], { businessUnitIds: [] });
    await owner.run();
    expect(owner.repository.calls[0]!.types[0]).toMatchObject({ stock: { allUnits: true, businessUnitIds: [] } });
    const manager = search('u-gerente', ['product'], { businessUnitIds: [UNIT_2, UNIT_1] });
    await manager.run();
    expect(manager.repository.calls[0]!.types[0]).toMatchObject({ stock: { allUnits: false, businessUnitIds: [UNIT_1, UNIT_2] } });
    // Lista vazia vai como lista (só os depósitos sem unidade), nunca como "sem filtro".
    const noUnit = search('u-gerente', ['product'], { businessUnitIds: [] });
    await noUnit.run();
    expect(noUnit.repository.calls[0]!.types[0]).toMatchObject({ stock: { allUnits: false, businessUnitIds: [] } });
    for (const actor of ['u-estoque-so-seus', 'u-sem-estoque']) {
      const without = search(actor, ['product']);
      await without.run();
      expect(without.repository.calls[0]!.types[0], actor).not.toHaveProperty('stock');
    }
  });

  it('sem permissão de ver o estoque da empresa, o saldo nunca aparece (mesmo que o banco mande)', async () => {
    for (const actor of ['u-estoque-so-seus', 'u-sem-estoque']) {
      const results = (await search(actor, ['product']).run()).results;
      expect(results.find((result) => result.id === 'p-1')?.subtitle, actor).toBe('FAR-1');
    }
  });

  it('nada anunciado sem funcionar: o saldo na busca vale a partir da F5; na fase F4 o servidor nem o pede ao banco', async () => {
    const before = search('u-gerente', ['product'], { phase: 'F4' });
    const results = (await before.run()).results;
    expect(results.find((result) => result.id === 'p-1')?.subtitle).toBe('FAR-1');
    expect(before.repository.calls[0]!.types[0]).not.toHaveProperty('stock');
  });
});

describe('F5-H3: SQL dos dois tipos', () => {
  const dialect = new PgDialect();
  const render = (types: SearchRepositoryInput['types']) => dialect.sqlToQuery(buildSearchQuery({
    tenantId: TENANT, companyId: COMPANY, term: 'os', compact: null, types, perTypeLimit: 5,
  }, { term: '%os%', compact: null }, 20));

  it('ordem de serviço: lê public.service_orders com o cliente em parties, ordem total por id, nunca workspace_records', () => {
    const { sql: text } = render([{ type: 'service_order' }]);
    expect(text).toContain('public.service_orders');
    expect(text).toContain('public.parties');
    expect(text).not.toContain('workspace_records');
    expect(text).toMatch(/ORDER BY o\.updated_at DESC, o\.id/u);
    expect(text).toContain("'service_order'::text AS type");
  });

  it('ordem de serviço: dono e unidades viram filtro do banco (técnico ou vendedor; lista vazia = só sem unidade)', () => {
    const own = render([{ type: 'service_order', ownerId: 'u-1', businessUnitIds: [UNIT_1] }]);
    expect(own.sql).toMatch(/o\.technician_member_id = \$\d+ OR o\.vendor_member_id = \$\d+/u);
    expect(own.sql).toMatch(/o\.business_unit_id IS NULL OR o\.business_unit_id::text = ANY/u);
    expect(own.params).toEqual(expect.arrayContaining(['u-1']));
    const noUnit = render([{ type: 'service_order', businessUnitIds: [] }]);
    expect(noUnit.sql).toContain('o.business_unit_id IS NULL');
    expect(noUnit.sql).not.toContain('ANY');
    const all = render([{ type: 'service_order' }]);
    expect(all.sql).not.toContain('business_unit_id IS NULL');
  });

  // H-12 (O9): as duas metades do título, cada uma com a sua asserção.
  it('ordem de serviço: o nome fantasia só entra na busca para cliente não anonimizado', () => {
    const { sql: text } = render([{ type: 'service_order' }]);
    expect(text).toContain('CASE WHEN pp.anonymized_at IS NULL THEN pp.trade_name END');
    // Nenhuma outra leitura do nome fantasia fora dessa condição.
    expect(text.match(/pp\.trade_name/gu)).toHaveLength(1);
  });

  it('ordem de serviço: o texto de busca usa o nome atual do cliente (pp.name, o anonimizado quando for o caso)', () => {
    const { sql: text } = render([{ type: 'service_order' }]);
    expect(text).toMatch(/search_normalize\(pg_catalog\.concat_ws\(' ', o\.number, pp\.name, CASE WHEN/u);
    expect(text).not.toMatch(/THEN pp\.name END/u);
  });

  it('produto sem `stock`: nenhuma leitura de saldo', () => {
    const { sql: text } = render([{ type: 'product' }]);
    expect(text).not.toContain('inventory_location_balances');
    expect(text).not.toContain('onHandMilli');
  });

  it('produto com `stock`: soma o saldo em mãos (em milésimos inteiros) dos depósitos da empresa, só dos que a pessoa enxerga', () => {
    const all = render([{ type: 'product', stock: { allUnits: true, businessUnitIds: [] } }]);
    expect(all.sql).toContain('public.inventory_location_balances');
    expect(all.sql).toContain('public.inventory_locations');
    expect(all.sql).toContain("'onHandMilli'");
    expect(all.sql).toMatch(/\* 1000\)::bigint/u);
    expect(all.sql).not.toContain('l.business_unit_id IS NULL');
    const units = render([{ type: 'product', stock: { allUnits: false, businessUnitIds: [UNIT_1] } }]);
    expect(units.sql).toMatch(/l\.business_unit_id IS NULL OR l\.business_unit_id::text = ANY/u);
    const none = render([{ type: 'product', stock: { allUnits: false, businessUnitIds: [] } }]);
    expect(none.sql).toContain('l.business_unit_id IS NULL');
    expect(none.sql).not.toContain('ANY');
    // Serviço não tem saldo.
    expect(all.sql).toMatch(/CASE WHEN i\.type = 'servico' THEN NULL/u);
  });
});
