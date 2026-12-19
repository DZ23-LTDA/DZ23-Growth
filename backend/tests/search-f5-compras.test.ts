import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { PostgresMissionsRepository } from '../api/src/onboarding-missions/missions.repository.js';
import { buildSearchQuery } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../api/src/database/index.js';
import type { SearchCandidate, SearchRepository, SearchRepositoryInput } from '../api/src/search/search.repository.js';
import type { SearchAccessPort } from '../api/src/search/search.service.js';
import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';

/*
 * FIX-O7 lote A (P-a, servidor): a busca global de compras e a missão "Registre sua primeira compra" passam a ler o pedido de
 * compra da F5 (`purchase_orders`), não o registro antigo (`workspace_records`, recurso `purchases`).
 *   - busca `purchase`: número e fornecedor do pedido; empresa da sessão; unidade de negócio (o dono vê todas; os outros, o
 *     pedido sem unidade e o das suas unidades; lista vazia = só o sem unidade); "só os seus" pelo criador (`created_by`);
 *     ORDER BY ... id; abre `/dashboard/compras?registro=<id do pedido>`;
 *   - missão: existe pedido de compra da empresa (o registro antigo continua valendo até a L1).
 * Sem banco (SQL renderizado e repositório falso); o Postgres real está em f5-acesso-cruzado.integration.test.ts.
 */
const TENANT = 'tenant-fixo7';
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
  'u-comprador': accessFor('comprador'),
  // Compras "só os seus" (perfil personalizado): só os pedidos que a pessoa criou.
  'u-so-seus': accessFor('somente_leitura', [{ resource: 'purchases', actions: ['view', 'create'], ownOnly: true }]),
  'u-sem-compras': accessFor('somente_leitura', [{ resource: 'customers', actions: ['view'], ownOnly: false }]),
};
const port: SearchAccessPort = { effectiveFor: async ({ userId }) => ACCESS[userId] ?? null };

const order = (id: string, data: Record<string, unknown>): SearchCandidate => ({ type: 'purchase', id, data, createdBy: typeof data.ownerId === 'string' ? data.ownerId : null });
const ROWS: SearchCandidate[] = [
  order('po-sem-unidade', { number: 'PC-000001', supplier: 'Distribuidora Joia SINTETICO', ownerId: 'u-comprador', businessUnitId: null, status: 'rascunho' }),
  order('po-unidade-1', { number: 'PC-000002', supplier: 'Distribuidora Joia SINTETICO', ownerId: 'u-so-seus', businessUnitId: UNIT_1, status: 'aprovado' }),
  order('po-unidade-2', { number: 'PC-000003', supplier: 'Distribuidora Joia SINTETICO', ownerId: 'u-comprador', businessUnitId: UNIT_2, status: 'aprovado' }),
];

class MemoryRepository implements SearchRepository {
  readonly calls: SearchRepositoryInput[] = [];
  async search(input: SearchRepositoryInput): Promise<SearchCandidate[]> {
    this.calls.push(input);
    const asked = new Set(input.types.map((filter) => filter.type));
    return ROWS.filter((row) => asked.has(row.type));
  }
}

function search(actorId: string, businessUnitIds: string[] = []) {
  const repository = new MemoryRepository();
  const service = new SearchService({ repository, access: port, phase: 'F5' });
  return {
    repository,
    run: () => service.search({ tenantId: TENANT, companyId: COMPANY, actorId, query: 'joia', types: ['purchase'], businessUnitIds }),
  };
}

const ids = (results: Array<{ id: string }>) => results.map((result) => result.id).sort();

describe('FIX-O7 (P-a): busca global de compras pelo pedido de compra da F5', () => {
  it('título "Compra PC-…", subtítulo o fornecedor e link para o pedido novo', async () => {
    const { run } = search('u-dono');
    const results = (await run()).results;
    expect(results.find((result) => result.id === 'po-sem-unidade')).toEqual({
      type: 'purchase', id: 'po-sem-unidade', title: 'Compra PC-000001', subtitle: 'Distribuidora Joia SINTETICO', href: '/dashboard/compras?registro=po-sem-unidade',
    });
  });

  it('unidade de negócio: o dono vê todas (sem recorte); quem é da U1 vê a sem unidade e a da U1; sem unidade só a sem unidade', async () => {
    const owner = search('u-dono', []);
    expect(ids((await owner.run()).results)).toEqual(['po-sem-unidade', 'po-unidade-1', 'po-unidade-2']);
    expect(owner.repository.calls[0]!.types[0]).not.toHaveProperty('businessUnitIds');

    const inUnit = search('u-comprador', [UNIT_1]);
    expect(ids((await inUnit.run()).results)).toEqual(['po-sem-unidade', 'po-unidade-1']);
    expect(inUnit.repository.calls[0]!.types[0]).toMatchObject({ businessUnitIds: [UNIT_1] });

    const noUnit = search('u-comprador', []);
    expect(ids((await noUnit.run()).results)).toEqual(['po-sem-unidade']);
    // Lista vazia vai como lista (só sem unidade), nunca como "sem filtro".
    expect(noUnit.repository.calls[0]!.types[0]).toMatchObject({ businessUnitIds: [] });
  });

  it('"só os seus" acha só o pedido que criou (filtro do banco pelo criador e conferência por registro); sem compras: nem consulta', async () => {
    const own = search('u-so-seus', [UNIT_1, UNIT_2]);
    expect(ids((await own.run()).results)).toEqual(['po-unidade-1']);
    expect(own.repository.calls[0]!.types[0]).toMatchObject({ ownerId: 'u-so-seus' });

    const none = search('u-sem-compras');
    expect((await none.run()).results).toEqual([]);
    expect(none.repository.calls).toEqual([]);
  });
});

describe('FIX-O7 (P-a): SQL do tipo purchase', () => {
  const dialect = new PgDialect();
  const render = (types: SearchRepositoryInput['types']) => dialect.sqlToQuery(buildSearchQuery({
    tenantId: TENANT, companyId: COMPANY, term: 'pc', compact: null, types, perTypeLimit: 5,
  }, { term: '%pc%', compact: null }, 20));

  it('lê public.purchase_orders (com o fornecedor em parties), nunca workspace_records; ordem total por id', () => {
    const { sql: text } = render([{ type: 'purchase' }]);
    expect(text).toContain('public.purchase_orders');
    expect(text).toContain('public.parties');
    expect(text).not.toContain('workspace_records');
    expect(text).toMatch(/ORDER BY o\.updated_at DESC, o\.id/u);
  });

  it('criador e unidades viram filtro do banco (lista vazia = só sem unidade)', () => {
    const own = render([{ type: 'purchase', ownerId: 'u-1', businessUnitIds: [UNIT_1] }]);
    expect(own.sql).toContain('o.created_by = $');
    expect(own.sql).toMatch(/o\.business_unit_id IS NULL OR o\.business_unit_id::text = ANY/u);
    expect(own.params).toEqual(expect.arrayContaining(['u-1']));
    const noUnit = render([{ type: 'purchase', businessUnitIds: [] }]);
    expect(noUnit.sql).toContain('o.business_unit_id IS NULL');
    expect(noUnit.sql).not.toContain('ANY');
    const all = render([{ type: 'purchase' }]);
    expect(all.sql).not.toContain('business_unit_id IS NULL');
  });
});

describe('FIX-O7 (P-a): missão "Registre sua primeira compra"', () => {
  it('o fato has_purchase conta o pedido de compra da F5 (purchase_orders); desde a L1, o registro antigo não conta mais', async () => {
    const seen: SQL[] = [];
    const database = {
      withTenantScope: async (_scope: unknown, work: (tx: { execute: (query: SQL) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) => work({
        execute: async (query: SQL) => {
          seen.push(query);
          return { rows: [{ has_purchase: true, dismissed: [], disabled_modules: [] }] };
        },
      }),
    } as unknown as DatabaseService;
    const context = await new PostgresMissionsRepository(database).loadContext({ tenantId: TENANT, companyId: COMPANY, businessUnitIds: [] });
    expect(context.facts.hasPurchase).toBe(true);
    const text = new PgDialect().sqlToQuery(seen[0]!).sql;
    const fact = text.slice(text.lastIndexOf('public.purchase_orders') - 200, text.indexOf('AS has_purchase'));
    expect(text).toContain('public.purchase_orders');
    expect(fact).toMatch(/purchase_orders[\s\S]*tenant_id[\s\S]*company_id/u);
    // Junção O9 (F5-L1): a L1 migrou os pedidos abertos do JSON e recusa escrita no recurso antigo; ele deixou de contar.
    expect(text).not.toMatch(/resource = 'purchases'/u);
    expect(text).not.toContain('real_records');
  });
});
