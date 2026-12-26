import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AuditTrailService, AuditViewAccess, DrizzleAuditTrailQueryRepository, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, reconcileCompanyInventory } from '../api/src/inventory/ledger/index.js';
import { defaultAuditBlindSource } from '../api/src/plugins/audit-trail.js';
import { handleExportAuditTrail, handleListAuditTrail, handleRecordHistory } from '../api/src/routes/audit-trail/audit-trail.handlers.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuditBlindSource } from '../api/src/audit-trail/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { AuditTrailRouteDependencies } from '../api/src/routes/audit-trail/audit-trail.handlers.js';
import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O16A (T-O15-01 da triagem O15; R5-B-01 da revisão independente 5) no Postgres REAL (banco descartável dz23_o16a; leituras
 * como dz23_app, com RLS forçado; sem migração nova). Com a contagem cega ABERTA de verdade em `inventory_counts`:
 *   1. a conferência diária (`reconcileCompanyInventory` com o retrato do Postgres) grava na trilha os níveis de quantidade SEM
 *      número no resumo, com `found`/`expected`/`difference` no campo estruturado;
 *   2. a leitura da trilha (lista, histórico do registro e CSV, repositórios do Postgres e a fonte padrão das contagens) tira do
 *      Contador (audit.view + estoque inteiro, sem aprovar inventário) `found`/`expected`/`difference` e o "diverge em N" dos
 *      registros antigos do produto em contagem, com `blindCount: true`; o produto fora da contagem, o dono e quem aprova seguem
 *      com os números; erro ao ler as contagens → oculto (falha fechada); cancelada a contagem, volta.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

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
  'u-contador': accessFor('contador'),
  'u-aprovador': accessFor('somente_leitura', [
    { resource: 'audit', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions: ['view', 'approve'], ownOnly: false },
  ]),
};

type Item = { id: string; resource: string; recordId: string | null; summary: string; changes: Record<string, [unknown, unknown]> | null; blindCount?: boolean };
const QTY_KEYS = ['found', 'expected', 'difference'] as const;

describeWithDatabase('FIX-O16A: a conferência de saldo na trilha durante a contagem cega (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let trail: AuditTrailService;
  let A: EstoqueScope;
  const ids: Record<string, string> = {};

  async function location(scope: EstoqueScope, code: string, isDefault = false): Promise<string> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, is_default_for_sales, created_by)
      VALUES ($1, $2, $3, $4, $5, 'teste:o16a') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, code, `Depósito ${code} SINTETICO`, isDefault])).rows[0]!.id;
  }

  async function openBlindCount(scope: EstoqueScope, locationId: string, productIds: string[] | null): Promise<string> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string }>(`INSERT INTO public.inventory_counts (tenant_id, company_id, location_id, blind, product_ids, snapshot_mark, idempotency_key, request_sha256, created_by)
      VALUES ($1, $2, $3, true, $4::uuid[], pg_catalog.pg_current_snapshot(), $5, $6, 'teste:o16a') RETURNING id::text AS id`,
    [scope.tenantId, scope.companyId, locationId, productIds, `o16a-${randomUUID()}`, 'b'.repeat(64)])).rows[0]!.id;
  }

  async function cancelCount(scope: EstoqueScope, countId: string): Promise<void> {
    await adminCompanyScope(admin, scope);
    await admin.query(`UPDATE public.inventory_counts SET status = 'cancelada', version = version + 1, cancelled_at = now(), cancelled_by = 'teste:o16a',
      cancel_reason = 'Fim do teste SINTETICO' WHERE tenant_id = $1 AND company_id = $2 AND id = $3`, [scope.tenantId, scope.companyId, countId]);
  }

  /** Divergência de verdade: saída legada (sem depósito) pelo migrador, como a F2 gravava — a empresa muda, os depósitos não. */
  async function legacyOutput(scope: EstoqueScope, productId: string, before: string, after: string): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      await admin.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, effect_key, reason, created_by)
        VALUES ($1, $2, $3, $4, 'output', -1, $5::numeric, $6::numeric, $7, 'Saída legada SINTETICO', 'teste:o16a')`,
      [randomUUID(), scope.tenantId, scope.companyId, productId, before, after, `legado-o16a-${randomUUID()}`]);
      await admin.query('UPDATE public.inventory_item_stock SET stock = $4::numeric WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
        [scope.tenantId, scope.companyId, productId, after]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  function request(actorId: string, extra: Record<string, unknown> = {}): FastifyRequest {
    return {
      id: `req-${actorId}`, authenticated: true, actor: { id: actorId, tenantId: A.tenantId, companyId: A.companyId },
      membershipContext: { tenantId: A.tenantId, companyId: A.companyId }, query: {}, params: {}, method: 'GET', log: { warn: () => undefined },
      ...extra,
    } as unknown as FastifyRequest;
  }

  const realBlindSource = (): AuditBlindSource => defaultAuditBlindSource({ hasDecorator: () => true, database } as unknown as FastifyInstance)!;

  function dependencies(blindSource: AuditBlindSource | undefined = realBlindSource()): AuditTrailRouteDependencies {
    return {
      auditTrail: { record: async () => undefined } as unknown as AuditTrailRouteDependencies['auditTrail'],
      queryRepository: new DrizzleAuditTrailQueryRepository(database),
      access: new AuditViewAccess({ forRequest: async (req: FastifyRequest) => ACCESS[req.actor!.id]! }, blindSource),
      now: () => new Date(Date.now() + 60_000),
      recordRepository: new DrizzleAuditTrailRepository(database),
      authorizeRecord: async (_request, resource, recordId) => ({ tenantId: A.tenantId, companyId: A.companyId, resource, id: recordId }),
      actorNames: async (actorIds) => new Map(actorIds.map((id) => [id, null])),
      anonymizedSubjects: async () => new Set<string>(),
      teamChatOrigins: async () => new Set<string>(),
    };
  }

  async function reconciliationItems(actorId: string, blindSource?: AuditBlindSource): Promise<Item[]> {
    const response = await handleListAuditTrail(request(actorId), dependencies(blindSource)) as unknown as { data: { items: Item[] } };
    return response.data.items.filter((item) => item.resource === 'inventory_item_stock');
  }
  const ofProduct = (items: Item[], productId: string) => items.filter((item) => item.recordId === productId);

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: 'sal-de-integracao-da-fix-o16a-com-32-caracteres', nodeEnv: 'test' });
    A = (await createTenantWithCompanies(admin, 'o16a', 1)).scopes[0]!;
    ids.main = await location(A, 'PRINCIPAL', true);
    ids.back = await location(A, 'FUNDOS');
    ids.farinha = await createCatalogProduct(admin, A, { name: 'Farinha O16A' });
    ids.fermento = await createCatalogProduct(admin, A, { name: 'Fermento O16A' });
    const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
    const post = (productId: string, locationId: string, qtyMilli: number) => database.withTenantScope({ ...A, businessUnitIds: [] }, (tx) => ledger.post(tx, A, 'teste', [{
      kind: 'opening_balance', productId, locationId, lotId: null, qtyMilli, valueCents: qtyMilli,
      origin: { kind: 'estoque_manual', id: `o16a-${randomUUID()}` }, effectKey: `teste-o16a:${randomUUID()}`, reason: 'Saldo inicial SINTETICO',
    }]));
    await post(ids.farinha, ids.main, 3_000);
    await post(ids.farinha, ids.back, 37_000);
    await post(ids.fermento, ids.main, 4_250);
    await legacyOutput(A, ids.farinha, '40.000', '39.000');
    await legacyOutput(A, ids.fermento, '4.250', '3.250');
    // Registros ANTIGOS (formato de antes da FIX-O16A), gravados como a rotina gravava: "diverge em N" no resumo.
    for (const [productId, found] of [[ids.farinha, '37.000'], [ids.fermento, '4.250']] as const) {
      await trail.record({ id: 'worker:conferencia-estoque', ip: undefined, authenticated: false }, {
        scope: A, actorKind: 'system', actorId: 'sistema:conferencia-estoque', action: 'inventory.reconciliation.divergent', resource: 'inventory_item_stock',
        recordId: productId, summary: `Conferência do estoque: deposito_x_razao diverge em ${found}. Nada foi corrigido.`,
        after: { level: 'deposito_x_razao', productId, locationId: ids.main, lotId: null, found, expected: '0.000', difference: found },
      });
    }
  });

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('a rotina (retrato do Postgres) grava os níveis de quantidade sem número no resumo e com found/expected/difference', async () => {
    const report = await reconcileCompanyInventory(new PostgresInventoryReconciliationSource(database), (scope, event) => trail.record(
      { id: 'worker:conferencia-estoque', ip: undefined, authenticated: false }, { ...event, scope, actorKind: 'system', actorId: 'sistema:conferencia-estoque' }), A);
    expect(report.divergences.map((divergence) => [divergence.productId, divergence.level]).sort()).toEqual([
      [ids.farinha, 'empresa_x_depositos'], [ids.farinha, 'empresa_x_razao_quantidade'], [ids.fermento, 'empresa_x_depositos'], [ids.fermento, 'empresa_x_razao_quantidade'],
    ].sort());
    await adminCompanyScope(admin, A);
    const stored = (await admin.query<{ summary: string; changes: Record<string, [unknown, unknown]> }>(
      `SELECT summary, changes FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND resource = 'inventory_item_stock' AND summary NOT LIKE '%diverge em%'
        ORDER BY occurred_at, id`, [A.tenantId, A.companyId])).rows;
    expect(stored).toHaveLength(4);
    for (const row of stored) {
      expect(row.summary).toMatch(/^Conferência do estoque: empresa_x_(depositos|razao_quantidade) — a quantidade não bate\. Nada foi corrigido\.$/u);
      expect(row.summary).not.toMatch(/\d/u);
      for (const key of QTY_KEYS) expect(row.changes, key).toHaveProperty(key);
    }
  });

  it('sem contagem cega, o Contador lê a conferência como gravada', async () => {
    const items = await reconciliationItems('u-contador');
    expect(items).toHaveLength(6);
    for (const item of items) {
      expect(item, item.id).not.toHaveProperty('blindCount');
      for (const key of QTY_KEYS) expect(item.changes, `${item.id} ${key}`).toHaveProperty(key);
    }
    expect(items.map((item) => item.summary)).toContain('Conferência do estoque: deposito_x_razao diverge em 37.000. Nada foi corrigido.');
  });

  it('contagem cega da farinha no depósito FUNDOS: o Contador não vê found/expected/difference nem "diverge em N" da farinha (lista, histórico e CSV); o fermento segue', async () => {
    const count = await openBlindCount(A, ids.back!, [ids.farinha!]);
    try {
      const items = await reconciliationItems('u-contador');
      const farinha = ofProduct(items, ids.farinha!);
      expect(farinha).toHaveLength(3);
      for (const item of farinha) {
        expect(item.blindCount, item.id).toBe(true);
        expect(item.summary, item.id).not.toMatch(/\d|diverge em/u);
        for (const key of QTY_KEYS) expect(item.changes, `${item.id} ${key}`).not.toHaveProperty(key);
        expect(item.changes, item.id).toHaveProperty('productId');
      }
      expect(farinha.map((item) => item.summary)).toContain('Conferência do estoque: deposito_x_razao — a quantidade não bate. Nada foi corrigido.');
      // O produto fora da contagem: como gravado.
      const fermento = ofProduct(items, ids.fermento!);
      expect(fermento).toHaveLength(3);
      for (const item of fermento) {
        expect(item, item.id).not.toHaveProperty('blindCount');
        for (const key of QTY_KEYS) expect(item.changes, `${item.id} ${key}`).toHaveProperty(key);
      }
      expect(fermento.map((item) => item.summary)).toContain('Conferência do estoque: deposito_x_razao diverge em 4.250. Nada foi corrigido.');

      // Histórico do registro (recordId = produto), lido do Postgres.
      const history = await handleRecordHistory(request('u-contador', { params: { resource: 'inventory_item_stock', recordId: ids.farinha } }), dependencies()) as unknown as { data: { items: Item[] } };
      expect(history.data.items).toHaveLength(3);
      for (const item of history.data.items) {
        expect(item.blindCount, item.id).toBe(true);
        expect(item.summary, item.id).not.toMatch(/\d/u);
        for (const key of QTY_KEYS) expect(item.changes, `${item.id} ${key}`).not.toHaveProperty(key);
      }

      // CSV (o resumo).
      let sent: unknown;
      const reply = { header() { return reply; }, send(body: unknown) { sent = body; return reply; } } as unknown as FastifyReply;
      await handleExportAuditTrail(request('u-contador'), reply, dependencies());
      let csv = '';
      for await (const chunk of sent as AsyncIterable<string>) csv += chunk;
      expect(csv).not.toContain('diverge em 37.000');
      expect(csv).toContain('deposito_x_razao — a quantidade não bate. Nada foi corrigido.');
      expect(csv).toContain('diverge em 4.250');

      // O dono e quem aprova inventário veem os números.
      for (const actor of ['u-dono', 'u-aprovador']) {
        const seen = ofProduct(await reconciliationItems(actor), ids.farinha!);
        for (const item of seen) {
          expect(item, `${actor} ${item.id}`).not.toHaveProperty('blindCount');
          for (const key of QTY_KEYS) expect(item.changes, `${actor} ${item.id} ${key}`).toHaveProperty(key);
        }
        expect(seen.map((item) => item.summary), actor).toContain('Conferência do estoque: deposito_x_razao diverge em 37.000. Nada foi corrigido.');
      }

      // Falha FECHADA: erro ao ler as contagens → nenhum número da conferência para o Contador (nem do fermento).
      const broken: AuditBlindSource = async () => { throw new Error('banco fora SINTETICO'); };
      for (const item of await reconciliationItems('u-contador', broken)) {
        expect(item.blindCount, item.id).toBe(true);
        expect(item.summary, item.id).not.toMatch(/\d/u);
        for (const key of QTY_KEYS) expect(item.changes, `${item.id} ${key}`).not.toHaveProperty(key);
      }
    } finally {
      await cancelCount(A, count);
    }
    // Cancelada a contagem: volta como gravado.
    for (const item of ofProduct(await reconciliationItems('u-contador'), ids.farinha!)) {
      expect(item, item.id).not.toHaveProperty('blindCount');
      for (const key of QTY_KEYS) expect(item.changes, `${item.id} ${key}`).toHaveProperty(key);
    }
  });

  it('depósito inteiro em contagem cega: a conferência de TODOS os produtos sai sem os números para o Contador', async () => {
    const count = await openBlindCount(A, ids.main!, null);
    try {
      const items = await reconciliationItems('u-contador');
      expect(items).toHaveLength(6);
      for (const item of items) {
        expect(item.blindCount, item.id).toBe(true);
        expect(item.summary, item.id).not.toMatch(/\d/u);
        for (const key of QTY_KEYS) expect(item.changes, `${item.id} ${key}`).not.toHaveProperty(key);
      }
    } finally {
      await cancelCount(A, count);
    }
  });
});
