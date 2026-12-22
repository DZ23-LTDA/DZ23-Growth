import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { defaultAuditBlindSource } from '../api/src/plugins/audit-trail.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance } from 'fastify';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { SearchAccessPort } from '../api/src/search/search.service.js';
import type { AccessGrant, EffectiveAccess } from '../shared/src/access-control.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O15A (R4-M-01 e R4-B-04 da revisão independente 4 da F5-J3) no Postgres REAL (banco descartável dz23_o15a; leituras como
 * dz23_app, com RLS forçado; sem migração nova). Com a contagem cega ABERTA de verdade em `inventory_counts`:
 *   R4-M-01 — a busca global (repositório do Postgres como porta das contagens) tira o saldo do produto em contagem de quem não
 *             aprova inventário (Estoquista) e marca `blindCount`; o produto fora da contagem, o dono e quem aprova seguem com
 *             saldo; depósito inteiro em contagem esconde todos; cancelada, o saldo volta; a contagem da empresa A não mexe na B.
 *   R4-B-04 — a fonte padrão da trilha (`defaultAuditBlindSource`) lê as mesmas contagens sob a RLS da empresa.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

function access(grants: AccessGrant[], isOwner = false): EffectiveAccess {
  return { profileId: 'teste', profileName: 'Teste', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}
const catalog: AccessGrant = { resource: 'products', actions: ['view'], ownOnly: false };
const PORTS: Record<string, SearchAccessPort> = {
  dono: { effectiveFor: async () => access([], true) },
  estoquista: { effectiveFor: async () => access([catalog, { resource: 'inventory', actions: ['view', 'create', 'edit'], ownOnly: false }]) },
  aprovador: { effectiveFor: async () => access([catalog, { resource: 'inventory', actions: ['view', 'approve'], ownOnly: false }]) },
};

describeWithDatabase('FIX-O15A: contagem cega na busca global e na fonte da trilha (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: EstoqueScope;
  let B: EstoqueScope;
  const ids: Record<string, string> = {};

  async function location(scope: EstoqueScope, code: string, isDefault = false): Promise<string> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, is_default_for_sales, created_by)
      VALUES ($1, $2, $3, $4, $5, 'teste:o15a') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, code, `Depósito ${code} SINTETICO`, isDefault])).rows[0]!.id;
  }

  async function openBlindCount(scope: EstoqueScope, locationId: string, productIds: string[] | null): Promise<string> {
    await adminCompanyScope(admin, scope);
    const key = `o15a-${randomUUID()}`;
    return (await admin.query<{ id: string }>(`INSERT INTO public.inventory_counts (tenant_id, company_id, location_id, blind, product_ids, snapshot_mark, idempotency_key, request_sha256, created_by)
      VALUES ($1, $2, $3, true, $4::uuid[], pg_catalog.pg_current_snapshot(), $5, $6, 'teste:o15a') RETURNING id::text AS id`,
    [scope.tenantId, scope.companyId, locationId, productIds, key, 'a'.repeat(64)])).rows[0]!.id;
  }

  async function cancelCount(scope: EstoqueScope, countId: string): Promise<void> {
    await adminCompanyScope(admin, scope);
    await admin.query(`UPDATE public.inventory_counts SET status = 'cancelada', version = version + 1, cancelled_at = now(), cancelled_by = 'teste:o15a',
      cancel_reason = 'Fim do teste SINTETICO' WHERE tenant_id = $1 AND company_id = $2 AND id = $3`, [scope.tenantId, scope.companyId, countId]);
  }

  const search = async (who: keyof typeof PORTS, scope: EstoqueScope, term: string) => {
    const repository = new PostgresSearchRepository(database);
    const response = await new SearchService({ repository, access: PORTS[who]!, phase: 'F5', blindCounts: repository })
      .search({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: `u-${who}`, query: term, types: ['product'], businessUnitIds: [] });
    return response.results[0];
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'o15a', 2);
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    ids.locA1 = await location(A, 'PRINCIPAL', true);
    ids.locA2 = await location(A, 'FUNDOS');
    ids.locB = await location(B, 'PRINCIPAL', true);
    ids.farinha = await createCatalogProduct(admin, A, { name: 'Farinha O15A' });
    ids.fermento = await createCatalogProduct(admin, A, { name: 'Fermento O15A' });
    ids.farinhaB = await createCatalogProduct(admin, B, { name: 'Farinha O15A' });
    const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
    const post = (scope: EstoqueScope, productId: string, locationId: string, qtyMilli: number) => database.withTenantScope({ ...scope, businessUnitIds: [] }, (tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'opening_balance', productId, locationId, lotId: null, qtyMilli, valueCents: qtyMilli,
      origin: { kind: 'estoque_manual', id: `o15a-${randomUUID()}` }, effectKey: `teste-o15a:${randomUUID()}`, reason: 'Saldo inicial SINTETICO',
    }]));
    await post(A, ids.farinha, ids.locA1, 3_000);
    await post(A, ids.farinha, ids.locA2, 37_000);
    await post(A, ids.fermento, ids.locA1, 4_250);
    await post(B, ids.farinhaB, ids.locB, 9_000);
  });

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('R4-M-01: sem contagem, o Estoquista vê o saldo da empresa na busca', async () => {
    expect(await search('estoquista', A, 'farinha o15a')).toMatchObject({ subtitle: expect.stringMatching(/Saldo 40,000$/u) });
    expect(await search('estoquista', A, 'farinha o15a')).not.toHaveProperty('blindCount');
  });

  it('R4-M-01: contagem cega do produto num depósito → o Estoquista não vê o saldo (nem o da empresa); dono e quem aprova veem; o outro produto segue', async () => {
    const count = await openBlindCount(A, ids.locA2!, [ids.farinha!]);
    const hidden = await search('estoquista', A, 'farinha o15a');
    expect(hidden).toMatchObject({ blindCount: true });
    expect(hidden!.subtitle).not.toMatch(/Saldo|40,000|37,000|3,000/u);
    expect(await search('estoquista', A, 'fermento o15a')).toMatchObject({ subtitle: expect.stringMatching(/Saldo 4,250$/u) });
    for (const who of ['dono', 'aprovador'] as const) {
      const seen = await search(who, A, 'farinha o15a');
      expect(seen, who).toMatchObject({ subtitle: expect.stringMatching(/Saldo 40,000$/u) });
      expect(seen, who).not.toHaveProperty('blindCount');
    }
    // A contagem da empresa A não esconde nada na B.
    expect(await search('estoquista', B, 'farinha o15a')).toMatchObject({ subtitle: expect.stringMatching(/Saldo 9,000$/u) });
    // A fonte da trilha lê a mesma contagem sob a RLS da empresa (R4-B-04).
    const source = defaultAuditBlindSource({ hasDecorator: () => true, database } as unknown as FastifyInstance)!;
    const blindA = await source(A);
    expect(blindA.active).toBe(true);
    expect(blindA.hidesCompany(ids.farinha!)).toBe(true);
    expect(blindA.hidesCompany(ids.fermento!)).toBe(false);
    expect((await source(B)).active).toBe(false);
    await cancelCount(A, count);
    expect(await search('estoquista', A, 'farinha o15a')).toMatchObject({ subtitle: expect.stringMatching(/Saldo 40,000$/u) });
    expect((await source(A)).active).toBe(false);
  });

  it('R4-M-01: depósito inteiro em contagem cega → nenhum produto da empresa mostra saldo ao Estoquista; cancelada, volta', async () => {
    const count = await openBlindCount(A, ids.locA1!, null);
    for (const term of ['farinha o15a', 'fermento o15a']) {
      const result = await search('estoquista', A, term);
      expect(result, term).toMatchObject({ blindCount: true });
      expect(result!.subtitle, term).not.toMatch(/Saldo/u);
    }
    await cancelCount(A, count);
    expect(await search('estoquista', A, 'fermento o15a')).toMatchObject({ subtitle: expect.stringMatching(/Saldo 4,250$/u) });
  });
});
