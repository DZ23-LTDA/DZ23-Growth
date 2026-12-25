import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PurchaseApprovalRuleService } from '../api/src/purchases/approvals/approval.service.js';
import { PostgresPurchaseOrderRepository } from '../api/src/purchases/orders/order.repository.js';
import { PurchaseOrderService } from '../api/src/purchases/orders/order.service.js';
import { PurchaseError } from '../api/src/purchases/purchases.errors.js';
import { postgresPurchaseBackend } from '../api/src/purchases/purchases.backend.js';
import { PurchaseQuotationService } from '../api/src/purchases/quotations/quotation.service.js';
import { validEnv } from './helpers/env.js';
import { undoLaterF5Migrations } from './helpers/f5-downs-posteriores.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { APPROVER, BUYER, BUYER_APPROVER, OWN_ONLY_BUYER, accessWith } from './helpers/purchase-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PurchaseActorContext, PurchaseOrderInput, PurchaseScope } from '../api/src/purchases/purchases.types.js';

/*
 * F5-C1 no Postgres real (banco descartável dz23_f5_c1; migrações até a 20261213000250), como dz23_app:
 *   - numeração PC-000001 sem buraco (a transação que desfaz devolve o número) e idempotência do pedido e da cotação
 *     (mesma chave e corpo → o mesmo; outro corpo → 409; duas conexões com a mesma chave → um registro);
 *   - alçada: quem criou não aprova a partir do valor (403); outra pessoa aprova; dois approve simultâneos → um evento;
 *   - transições proibidas, conteúdo fora do rascunho, versão, totais, fornecedor sem papel e condição de pagamento
 *     recusados pelo PRÓPRIO banco (gatilhos e CHECK), mesmo gravando direto como dz23_app;
 *   - histórico só inserção (UPDATE/DELETE recusados até para o dono); proposta de quem não foi convidado (FK);
 *   - isolamento: a empresa B não lê nem grava linha da A; "só os seus" no Postgres;
 *   - numeric(15,3) ↔ milésimos, numeric(10,4) ↔ ×10⁴ e bigint ↔ centavos sem perda; linha do tempo em ordem estável;
 *   - ciclo up → down → up da migração numa transação desfeita no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
/** Arquivo que some FALHA (FIX-F5-O1: antes virava '' e o ciclo podia "passar" sem migração). */
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = readSql(new URL('20261213000250_f5_compras.sql', scriptsDir));
const downSql = readSql(new URL('down/20261213000250_f5_compras.sql', scriptsDir));

const tenantId = randomUUID();
const A: PurchaseScope = { tenantId, companyId: randomUUID() };
const B: PurchaseScope = { tenantId, companyId: randomUUID() };
const ids = {
  supplierA: randomUUID(), supplierA2: randomUUID(), customerA: randomUUID(), supplierB: randomUUID(),
  productA: randomUUID(), productA2: randomUUID(), productB: randomUUID(), locationA: randomUUID(), locationB: randomUUID(), unitA: randomUUID(),
  locationUnitA: randomUUID(),
};
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const auditRequest = { id: 'req-f5-c1', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const APPEND_ONLY = ['purchase_order_events'] as const;
const PURCHASE_TABLES = ['purchase_order_lines', 'purchase_orders', 'purchase_quotation_proposals', 'purchase_quotation_suppliers', 'purchase_quotation_items',
  'purchase_quotations', 'purchase_approval_rules', 'purchase_sequences'] as const;

type PgFailure = { code?: string; hint?: string; message?: string; constraint?: string; cause?: PgFailure };
/** Recusa do banco (o erro do pg pode vir embrulhado pelo drizzle em `cause`): código, dica, mensagem e restrição. */
async function refusal(promise: Promise<unknown>): Promise<{ code?: string; hint?: string; message?: string; constraint?: string } | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    let current = error as PgFailure | undefined;
    for (let depth = 0; current && depth < 5; depth += 1) {
      if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) {
        return { code: current.code, ...(current.hint ? { hint: current.hint } : {}), ...(current.message ? { message: current.message } : {}),
          ...(current.constraint ? { constraint: current.constraint } : {}) };
      }
      current = current.cause;
    }
    throw error;
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof PurchaseError) return error.code;
    const code = (error as { code?: unknown } | undefined)?.code;
    return typeof code === 'string' ? code : `inesperado:${String(error)}`;
  }
}

describeWithDatabase('F5-C1: compras no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let second: DatabaseService;
  let auditService: AuditTrailService;

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' }));
  const now = () => new Date('2027-03-10T12:00:00.000Z');
  const ordersOn = (db: DatabaseService) => new PurchaseOrderService({ backend: postgresPurchaseBackend(db), now });
  const quotationsOn = (db: DatabaseService) => new PurchaseQuotationService({ backend: postgresPurchaseBackend(db), orders: ordersOn(db), now });
  const rulesOn = (db: DatabaseService) => new PurchaseApprovalRuleService({ backend: postgresPurchaseBackend(db) });
  const ctx = (scope: PurchaseScope, actorId: string, access: EffectiveAccess = BUYER_APPROVER, businessUnitIds: string[] = []): PurchaseActorContext => ({
    scope, actorId, access, businessUnitIds,
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  const orderInput = (over: Partial<PurchaseOrderInput> = {}): PurchaseOrderInput => ({
    supplierPartyId: ids.supplierA, locationId: ids.locationA, freightCents: 1000,
    lines: [{ productId: ids.productA, qtyMilli: 1500, unitPriceCents: 3333 }, { productId: ids.productA2, qtyMilli: 2000, unitPriceCents: 1000 }],
    ...over,
  });
  const key = (label: string) => `${label}-${randomUUID()}`;

  /** Transação do app com o escopo de sessão dado (o que o dz23_app pode definir à vontade); desfeita no fim. */
  async function asApp<T>(scope: PurchaseScope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    second = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-C1', 'active')", [tenantId, `tenant-f5c1-${tenantId}`]);
    for (const [label, scope] of [['a', A], ['b', B]] as const) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-C1', 'active', 'commerce')",
        [scope.companyId, scope.tenantId, `company-f5c1-${label}-${scope.companyId}`]);
    }
    // business_units tem RLS forçado sem política do migrador: grava com o escopo da empresa na transação.
    await admin.query('BEGIN');
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
    await admin.query("INSERT INTO business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, 'LOJA1', 'Loja 1 SINTETICO', 'ACTIVE', 'f5-c1', now(), now())",
      [ids.unitA, A.tenantId, A.companyId]);
    await admin.query('COMMIT');
    const party = (id: string, scope: PurchaseScope, roles: string[], name: string) => admin.query(
      "INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pj', $4::text[], $5, 'f5-c1', 'f5-c1', 'f5-c1')",
      [id, scope.tenantId, scope.companyId, roles, name]);
    await party(ids.supplierA, A, ['supplier'], 'Fornecedor A SINTETICO');
    await party(ids.supplierA2, A, ['supplier', 'customer'], 'Fornecedor A2 SINTETICO');
    await party(ids.customerA, A, ['customer'], 'Cliente A SINTETICO');
    await party(ids.supplierB, B, ['supplier'], 'Fornecedor B SINTETICO');
    const product = (id: string, scope: PurchaseScope, name: string, sku: string) => admin.query(
      "INSERT INTO catalog_items (id, tenant_id, company_id, type, name, sku, unit, owner_id) VALUES ($1, $2, $3, 'produto', $4, $5, 'UN', 'f5-c1')",
      [id, scope.tenantId, scope.companyId, name, sku]);
    await product(ids.productA, A, 'Parafuso SINTETICO', `PAR-${ids.productA.slice(0, 8)}`);
    await product(ids.productA2, A, 'Porca SINTETICO', `POR-${ids.productA2.slice(0, 8)}`);
    await product(ids.productB, B, 'Parafuso da B SINTETICO', `PAR-${ids.productB.slice(0, 8)}`);
    const location = (id: string, scope: PurchaseScope, unit: string | null, code: string) => admin.query(
      "INSERT INTO inventory_locations (id, tenant_id, company_id, business_unit_id, name, code, created_by) VALUES ($1, $2, $3, $4, 'Depósito SINTETICO', $5, 'f5-c1')",
      [id, scope.tenantId, scope.companyId, unit, code]);
    await location(ids.locationA, A, null, 'PRINCIPAL');
    await location(ids.locationUnitA, A, ids.unitA, 'LOJA1');
    await location(ids.locationB, B, null, 'PRINCIPAL');
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await second?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  /** Limpa como dono (o histórico recusa DELETE até do dono, então o gatilho sai só nesta transação). */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of APPEND_ONLY) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      for (const table of PURCHASE_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of PURCHASE_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of PURCHASE_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['inventory_locations', 'catalog_items', 'parties']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    await admin.query('BEGIN');
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
    await admin.query('DELETE FROM business_units WHERE tenant_id = $1', [tenantId]);
    await admin.query('COMMIT');
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  it('o app roda como dz23_app e o migrador como dz23_migrator', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
  });

  it('numeração PC-000001 sem buraco e idempotência do pedido (mesma chave → o mesmo; outro corpo → 409)', async () => {
    const service = ordersOn(database);
    const buyer = ctx(A, 'comprador-1', BUYER);
    const orderKey = key('pedido');
    const first = await service.create(buyer, orderInput(), orderKey);
    expect([first.order.number, first.order.totalCents, first.order.goodsCents, first.replayed]).toEqual(['PC-000001', 8000, 7000, false]);
    const again = await service.create(buyer, orderInput(), orderKey);
    expect([again.replayed, again.order.id]).toEqual([true, first.order.id]);
    expect(await codeOf(service.create(buyer, orderInput({ freightCents: 1 }), orderKey))).toBe('PURCHASE_ORDER_IDEMPOTENCY_CONFLICT');
    // A transação que desfaz devolve o número: o próximo pedido é o 2, não o 3.
    const repository = new PostgresPurchaseOrderRepository();
    await expect(database.withTenantScope(A, async (tx) => {
      expect(await repository.claimNumber(tx, A)).toBe(2);
      throw new Error('desfaz');
    })).rejects.toThrow('desfaz');
    expect((await service.create(buyer, orderInput(), key('pedido'))).order.number).toBe('PC-000002');
    const stored = await admin.query('SELECT next_value::int AS next FROM purchase_sequences WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]);
    expect(stored.rows).toEqual([{ next: 3 }]);
  });

  it('duas conexões com a mesma chave ao mesmo tempo criam UM pedido e não pulam número', async () => {
    const buyer = ctx(A, 'comprador-1', BUYER);
    const sameKey = key('pedido-corrida');
    const before = Number((await admin.query('SELECT next_value FROM purchase_sequences WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId])).rows[0].next_value);
    const results = await Promise.all([ordersOn(database).create(buyer, orderInput(), sameKey), ordersOn(second).create(buyer, orderInput(), sameKey)]);
    expect(new Set(results.map((result) => result.order.id)).size).toBe(1);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    const count = await admin.query('SELECT count(*)::int AS total FROM purchase_orders WHERE tenant_id = $1 AND company_id = $2 AND idempotency_key = $3', [A.tenantId, A.companyId, sameKey]);
    expect(count.rows[0].total).toBe(1);
    const after = Number((await admin.query('SELECT next_value FROM purchase_sequences WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId])).rows[0].next_value);
    expect(after).toBe(before + 1);
  });

  it('numeric(15,3) ↔ milésimos, numeric(10,4) ↔ ×10⁴ e bigint ↔ centavos sem perda; total da linha meio-par conferido pelo banco', async () => {
    const service = ordersOn(database);
    const { order } = await service.create(ctx(A, 'comprador-1', BUYER), orderInput({
      freightCents: 0,
      lines: [
        { productId: ids.productA, qtyMilli: 2000, unitPriceCents: 6000, purchaseUnit: 'CX', conversionFactor4: 120_000 },
        { productId: ids.productA2, qtyMilli: 999_999_999_999, unitPriceCents: 1, purchaseUnit: 'UN', conversionFactor4: 3333 },
        { productId: ids.productA, qtyMilli: 500, unitPriceCents: 5 },
      ],
    }), key('pedido-precisao'));
    const read = await service.get(ctx(A, 'comprador-1', BUYER), order.id);
    expect(read.lines.map((line) => [line.qtyMilli, line.conversionFactor4, line.unitPriceCents, line.lineTotalCents, line.purchaseUnit])).toEqual([
      [2000, 120_000, 6000, 12_000, 'CX'],
      [999_999_999_999, 3333, 1, 1_000_000_000, 'UN'],
      [500, 10_000, 5, 2, 'UN'],
    ]);
    const raw = await admin.query('SELECT qty::text AS qty, conversion_factor::text AS factor, line_total_cents::text AS total FROM purchase_order_lines WHERE order_id = $1 ORDER BY line_no', [order.id]);
    expect(raw.rows).toEqual([
      { qty: '2.000', factor: '12.0000', total: '12000' },
      { qty: '999999999.999', factor: '0.3333', total: '1000000000' },
      { qty: '0.500', factor: '1.0000', total: '2' },
    ]);
    expect(read.totalCents).toBe(1_000_012_002);
  });

  it('alçada: quem criou não aprova a partir do valor (403); outra pessoa aprova; a aprovação fica no histórico e na trilha', async () => {
    const saved = await rulesOn(database).save(ctx(A, 'dona'), { minTotalCents: 5000, requireDifferentApprover: true, active: true, expectedVersion: 0 });
    expect(saved).toMatchObject({ minTotalCents: 5000, version: 1 });
    const service = ordersOn(database);
    const manager = ctx(A, 'gerente-1', BUYER_APPROVER);
    const { order } = await service.create(manager, orderInput(), key('pedido-alcada'));
    expect(await service.submit(manager, order.id)).toMatchObject({ status: 'aguardando_aprovacao', differentApproverRequired: true });
    const preview = await service.preview(manager, order.id);
    expect(await codeOf(service.approve(manager, order.id, { previewHash: preview.previewHash, idempotencyKey: key('aprova') }))).toBe('PURCHASE_SELF_APPROVAL_FORBIDDEN');
    const approved = await service.approve(ctx(A, 'aprovador-1', APPROVER), order.id, { previewHash: preview.previewHash, idempotencyKey: key('aprova') });
    expect(approved.order).toMatchObject({ status: 'aprovado', approvedBy: 'aprovador-1', version: 3 });
    const events = await admin.query('SELECT kind, from_status, to_status FROM purchase_order_events WHERE order_id = $1 ORDER BY occurred_at, id', [order.id]);
    expect(events.rows.map((row) => row.kind).sort()).toEqual(['aprovado', 'criado', 'enviado']);
    const trail = await admin.query("SELECT count(*)::int AS total FROM audit_trail WHERE tenant_id = $1 AND action = 'purchases.order.approve' AND record_id = $2", [tenantId, order.id]);
    expect(trail.rows[0].total).toBe(1);
    // Volta a alçada ao padrão para os outros casos (sem alçada).
    await rulesOn(database).save(ctx(A, 'dona'), { minTotalCents: 5000, requireDifferentApprover: true, active: false, expectedVersion: 1 });
  });

  it('dois approve simultâneos (duas conexões) → um evento aprovado; o outro recebe 409', async () => {
    const manager = ctx(A, 'gerente-1', BUYER_APPROVER);
    const { order } = await ordersOn(database).create(manager, orderInput(), key('pedido-dois-approve'));
    await ordersOn(database).submit(manager, order.id);
    const preview = await ordersOn(database).preview(manager, order.id);
    const results = await Promise.allSettled([
      ordersOn(database).approve(manager, order.id, { previewHash: preview.previewHash, idempotencyKey: key('aprova-a') }),
      ordersOn(second).approve(ctx(A, 'aprovador-1', APPROVER), order.id, { previewHash: preview.previewHash, idempotencyKey: key('aprova-b') }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const failure = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect((failure.reason as PurchaseError).code).toBe('PURCHASE_ORDER_STATUS_INVALID');
    const events = await admin.query("SELECT count(*)::int AS total FROM purchase_order_events WHERE order_id = $1 AND kind = 'aprovado'", [order.id]);
    expect(events.rows[0].total).toBe(1);
  });

  it('cotação no Postgres: chave repetida → a mesma; outra chave/corpo → 409; duas escolhas simultâneas com a mesma chave → um pedido por fornecedor', async () => {
    const buyer = ctx(A, 'comprador-1', BUYER);
    const quotationKey = key('cotacao');
    const input = { items: [{ productId: ids.productA, qtyMilli: 10_000 }, { productId: ids.productA2, qtyMilli: 5000 }], supplierPartyIds: [ids.supplierA, ids.supplierA2], dueOn: '2027-03-20' };
    const created = await quotationsOn(database).create(buyer, input, quotationKey);
    expect((await quotationsOn(database).create(buyer, input, quotationKey)).quotation.id).toBe(created.quotation.id);
    expect(await codeOf(quotationsOn(database).create(buyer, { ...input, dueOn: '2027-03-21' }, quotationKey))).toBe('PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT');
    const id = created.quotation.id;
    await quotationsOn(database).recordProposal(buyer, id, ids.supplierA, [{ productId: ids.productA, unitPriceCents: 150, leadTimeDays: 5 }, { productId: ids.productA2, unitPriceCents: 90, leadTimeDays: 5 }], null);
    await quotationsOn(database).recordProposal(buyer, id, ids.supplierA2, [{ productId: ids.productA, unitPriceCents: 160, leadTimeDays: 2 }, { productId: ids.productA2, unitPriceCents: 80, leadTimeDays: 2 }], '28 dias');
    const choice = { choice: [{ productId: ids.productA, supplierPartyId: ids.supplierA }, { productId: ids.productA2, supplierPartyId: ids.supplierA2 }], locationId: ids.locationA };
    const chooseKey = key('escolha');
    const results = await Promise.all([quotationsOn(database).choose(buyer, id, choice, chooseKey), quotationsOn(second).choose(buyer, id, choice, chooseKey)]);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(results[0]!.orders.map((order) => order.id)).toEqual(results[1]!.orders.map((order) => order.id));
    const orders = await admin.query('SELECT supplier_party_id::text AS supplier, total_cents::int AS total FROM purchase_orders WHERE quotation_id = $1 ORDER BY sequence_number', [id]);
    // Os pedidos nascem na ordem do id do fornecedor (determinística); aqui os ids são sorteados, então a conferência segue essa ordem.
    const expected = [{ supplier: ids.supplierA, total: 1500 }, { supplier: ids.supplierA2, total: 400 }]
      .sort((left, right) => (left.supplier < right.supplier ? -1 : 1));
    expect(orders.rows).toEqual(expected);
    expect(await codeOf(quotationsOn(database).choose(buyer, id, { ...choice, choice: choice.choice.map((item) => ({ ...item, supplierPartyId: ids.supplierA })) }, key('escolha'))))
      .toBe('PURCHASE_QUOTATION_ALREADY_CHOSEN');
    // O banco recusa proposta depois de concluída e proposta de quem não foi convidado.
    const closed = await refusal(asApp(A, () => app.query(
      'INSERT INTO purchase_quotation_proposals (tenant_id, company_id, quotation_id, supplier_party_id, product_id, unit_price_cents, created_by) VALUES ($1, $2, $3, $4, $5, 1, \'x\')',
      [A.tenantId, A.companyId, id, ids.supplierA, ids.productA])));
    expect(closed).toMatchObject({ code: '23514', message: 'PURCHASE_QUOTATION_CLOSED' });
  });

  it('o banco recusa transição proibida, conteúdo fora do rascunho, versão errada, totais errados, fornecedor sem papel e condição inválida', async () => {
    const service = ordersOn(database);
    const buyer = ctx(A, 'comprador-1', BUYER);
    const draft = await service.create(buyer, orderInput(), key('pedido-banco'));
    const sent = await service.create(buyer, orderInput(), key('pedido-banco'));
    await service.submit(buyer, sent.order.id);
    const run = (sql: string, params: unknown[]) => refusal(asApp(A, () => app.query(sql, params)));

    expect(await run("UPDATE purchase_orders SET status = 'aprovado', approved_at = now(), approved_by = 'x', submitted_at = now(), submitted_by = 'x', version = version + 1 WHERE id = $1", [draft.order.id]))
      .toMatchObject({ code: '23514', message: 'PURCHASE_ORDER_TRANSITION_INVALID' });
    expect(await run("UPDATE purchase_orders SET status = 'recebido', version = version + 1 WHERE id = $1", [sent.order.id]))
      .toMatchObject({ code: '23514', message: 'PURCHASE_ORDER_TRANSITION_INVALID' });
    expect(await run('UPDATE purchase_orders SET notes = $2, version = version + 1 WHERE id = $1', [sent.order.id, 'mudou depois de enviado']))
      .toMatchObject({ code: '23514', message: 'PURCHASE_ORDER_NOT_EDITABLE' });
    expect(await run('UPDATE purchase_orders SET notes = $2 WHERE id = $1', [draft.order.id, 'sem subir a versão']))
      .toMatchObject({ code: '23514', message: 'PURCHASE_ORDER_VERSION_INVALID' });
    expect(await run('DELETE FROM purchase_order_lines WHERE order_id = $1', [sent.order.id]))
      .toMatchObject({ code: '23514', message: 'PURCHASE_ORDER_NOT_EDITABLE' });
    expect(await run("UPDATE purchase_order_lines SET received_qty = 1 WHERE order_id = $1", [sent.order.id]))
      .toMatchObject({ code: '23514', message: 'PURCHASE_ORDER_NOT_RECEIVABLE' });
    expect(await run('UPDATE purchase_order_lines SET qty = 9 WHERE order_id = $1', [draft.order.id]))
      .toMatchObject({ code: '42501' });
    expect(await run('UPDATE purchase_orders SET goods_cents = goods_cents + 1, version = version + 1 WHERE id = $1', [draft.order.id]))
      .toMatchObject({ code: '23514', constraint: 'purchase_orders_total_check' });
    expect(await run(`INSERT INTO purchase_order_lines (tenant_id, company_id, order_id, line_no, product_id, description, qty, purchase_unit, conversion_factor,
        unit_price_cents, line_total_cents, created_by) VALUES ($1, $2, $3, 9, $4, 'x', 1.500, 'UN', 1, 3333, 4999, 'x')`, [A.tenantId, A.companyId, draft.order.id, ids.productA]))
      .toMatchObject({ code: '23514', constraint: 'purchase_order_lines_total_check' });
    const insertOrder = (status: string, supplier: string, terms: string, location = ids.locationA) => run(`INSERT INTO purchase_orders (tenant_id, company_id, number, sequence_number, status,
        supplier_party_id, location_id, payment_terms, goods_cents, total_cents, idempotency_key, request_fingerprint, created_by, submitted_at, submitted_by,
        approved_at, approved_by) VALUES ($1, $2, 'PC-900001', 900001, $3, $4, $5, $6::jsonb, 0, 0, $7, $8, 'x', now(), 'x',
        CASE WHEN $3 = 'rascunho' THEN NULL ELSE now() END, CASE WHEN $3 = 'rascunho' THEN NULL ELSE 'x' END)`,
    [A.tenantId, A.companyId, status, supplier, location, terms, key('direto'), 'a'.repeat(64)]);
    expect(await insertOrder('aprovado', ids.supplierA, '[{"days":0,"percentPpm":1000000}]')).toMatchObject({ code: '23514', message: 'PURCHASE_ORDER_TRANSITION_INVALID' });
    expect(await insertOrder('rascunho', ids.customerA, '[{"days":0,"percentPpm":1000000}]')).toMatchObject({ code: '23514', message: 'PURCHASE_SUPPLIER_INVALID' });
    expect(await insertOrder('rascunho', ids.supplierA, '[{"days":30,"percentPpm":500000}]')).toMatchObject({ code: '23514', message: 'PURCHASE_TERMS_INVALID' });
    expect(await insertOrder('rascunho', ids.supplierB, '[{"days":0,"percentPpm":1000000}]')).toMatchObject({ code: '23514', message: 'PURCHASE_SUPPLIER_INVALID' });
    expect(await insertOrder('rascunho', ids.supplierA, '[{"days":0,"percentPpm":1000000}]', ids.locationB)).toMatchObject({ code: '23503', constraint: 'purchase_orders_location_fkey' });
    expect(await run("UPDATE purchase_orders SET number = 'PC-999999', version = version + 1 WHERE id = $1", [draft.order.id])).toMatchObject({ code: '42501' });
    expect((await service.get(buyer, draft.order.id)).status).toBe('rascunho');
  });

  it('histórico só inserção: UPDATE/DELETE recusados para o app e até para o dono', async () => {
    const { order } = await ordersOn(database).create(ctx(A, 'comprador-1', BUYER), orderInput(), key('pedido-historico'));
    const asAppUpdate = await refusal(asApp(A, () => app.query("UPDATE purchase_order_events SET kind = 'alterado' WHERE order_id = $1", [order.id])));
    const asAppDelete = await refusal(asApp(A, () => app.query('DELETE FROM purchase_order_events WHERE order_id = $1', [order.id])));
    expect(asAppUpdate).toMatchObject({ code: '42501' });
    expect(asAppDelete).toMatchObject({ code: '42501' });
    await admin.query('BEGIN');
    try {
      const ownerUpdate = await refusal(admin.query("UPDATE purchase_order_events SET kind = 'alterado' WHERE order_id = $1", [order.id]));
      expect(ownerUpdate).not.toBe('ok');
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      expect(await refusal(admin.query('TRUNCATE purchase_order_events'))).not.toBe('ok');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('isolamento: a empresa B não lê nem grava linha da A como dz23_app; o serviço da B não acha o pedido da A (404)', async () => {
    const { order } = await ordersOn(database).create(ctx(A, 'comprador-1', BUYER), orderInput(), key('pedido-isolamento'));
    const seen = await asApp(B, () => app.query<{ orders: string; lines: string; events: string }>(
      `SELECT (SELECT count(*) FROM purchase_orders WHERE company_id = $1) AS orders, (SELECT count(*) FROM purchase_order_lines WHERE company_id = $1) AS lines,
              (SELECT count(*) FROM purchase_order_events WHERE company_id = $1) AS events`, [A.companyId]));
    expect(seen.rows[0]).toEqual({ orders: '0', lines: '0', events: '0' });
    const forged = await refusal(asApp(B, () => app.query(
      "INSERT INTO purchase_order_events (tenant_id, company_id, order_id, kind, created_by) VALUES ($1, $2, $3, 'alterado', 'intruso')", [A.tenantId, A.companyId, order.id])));
    expect(forged).toMatchObject({ code: '42501' });
    const touched = await asApp(B, () => app.query("UPDATE purchase_orders SET notes = 'intruso', version = version + 1 WHERE id = $1", [order.id]));
    expect(touched.rowCount).toBe(0);
    expect(await codeOf(ordersOn(database).get(ctx(B, 'comprador-b', OWNER), order.id))).toBe('PURCHASE_ORDER_NOT_FOUND');
    // Referências de outra empresa: fornecedor e depósito da B num pedido da A → 422 (RLS: não existem para a A).
    expect(await codeOf(ordersOn(database).create(ctx(A, 'comprador-1', BUYER), orderInput({ supplierPartyId: ids.supplierB }), key('pedido-x')))).toBe('PURCHASE_SUPPLIER_INVALID');
    expect(await codeOf(ordersOn(database).create(ctx(A, 'comprador-1', BUYER), orderInput({ locationId: ids.locationB }), key('pedido-x')))).toBe('PURCHASE_LOCATION_INVALID');
  });

  it('"só os seus" e unidade de negócio no Postgres: lista e total do recorte; o pedido alheio é 404', async () => {
    const mine = await ordersOn(database).create(ctx(A, 'comprador-proprio', OWN_ONLY_BUYER), orderInput(), key('pedido-meu'));
    const unit = await ordersOn(database).create(ctx(A, 'comprador-loja', BUYER, [ids.unitA]), orderInput({ locationId: ids.locationUnitA }), key('pedido-loja'));
    expect(unit.order.businessUnitId).toBe(ids.unitA);
    const own = await ordersOn(database).list(ctx(A, 'comprador-proprio', OWN_ONLY_BUYER));
    expect([own.items.map((item) => item.id), own.total, own.partial]).toEqual([[mine.order.id], 1, true]);
    expect(await codeOf(ordersOn(database).get(ctx(A, 'comprador-proprio', OWN_ONLY_BUYER), unit.order.id))).toBe('PURCHASE_ORDER_NOT_FOUND');
    const noUnit = await ordersOn(database).list(ctx(A, 'comprador-sem-loja', BUYER), { limit: 100 });
    expect(noUnit.items.map((item) => item.id)).not.toContain(unit.order.id);
    expect(noUnit.items.map((item) => item.id)).toContain(mine.order.id);
    const withUnit = await ordersOn(database).list(ctx(A, 'comprador-loja', BUYER, [ids.unitA]), { limit: 100 });
    expect(withUnit.items.map((item) => item.id)).toContain(unit.order.id);
    expect(withUnit.total).toBe(noUnit.total + 1);
    // FIX-F5-O1: depósito de unidade fora do alcance responde igual ao inexistente (nada revela que ele existe).
    expect(await codeOf(ordersOn(database).create(ctx(A, 'comprador-sem-loja', BUYER), orderInput({ locationId: ids.locationUnitA }), key('pedido-y'))))
      .toBe('PURCHASE_LOCATION_INVALID');
    expect(await codeOf(ordersOn(database).create(ctx(A, 'comprador-sem-loja', BUYER), orderInput({ locationId: randomUUID() }), key('pedido-y'))))
      .toBe('PURCHASE_LOCATION_INVALID');
  });

  it('FIX-F5-O1 (M3): "ver" amplo + criar + editar só os seus não escolhe cotação alheia no Postgres (403) e nenhum pedido nasce', async () => {
    const buyer = ctx(A, 'comprador-1', BUYER);
    const created = await quotationsOn(database).create(buyer, { items: [{ productId: ids.productA, qtyMilli: 1000 }], supplierPartyIds: [ids.supplierA], dueOn: '2027-03-20' }, key('cotacao-m3'));
    await quotationsOn(database).recordProposal(buyer, created.quotation.id, ids.supplierA, [{ productId: ids.productA, unitPriceCents: 100, leadTimeDays: 1 }], null);
    const editOwnOnly = accessWith(['view', 'create'], { extra: [{ resource: 'purchases', actions: ['edit'], ownOnly: true }] });
    const choice = { choice: [{ productId: ids.productA, supplierPartyId: ids.supplierA }], locationId: ids.locationA };
    expect(await codeOf(quotationsOn(database).choose(ctx(A, 'comprador-2', editOwnOnly), created.quotation.id, choice, key('escolha-m3')))).toBe('ACCESS_OWN_ONLY');
    const stored = await admin.query('SELECT status, version, (SELECT count(*)::int FROM purchase_orders WHERE quotation_id = q.id) AS orders FROM purchase_quotations AS q WHERE id = $1', [created.quotation.id]);
    expect(stored.rows).toEqual([{ status: 'aberta', version: 2, orders: 0 }]);
    // Quem criou escolhe normalmente.
    expect((await quotationsOn(database).choose(buyer, created.quotation.id, choice, key('escolha-m3'))).orders).toHaveLength(1);
  });

  it('FIX-F5-O1: a chave é de quem envia no Postgres (índice por empresa, autor e chave): a mesma chave de outra pessoa cria o seu, sem 409', async () => {
    const shared = key('pedido-chave-de-quem-envia');
    const first = await ordersOn(database).create(ctx(A, 'comprador-a', OWN_ONLY_BUYER), orderInput(), shared);
    const second = await ordersOn(database).create(ctx(A, 'comprador-b', OWN_ONLY_BUYER), orderInput({ freightCents: 5 }), shared);
    expect([second.replayed, second.order.id === first.order.id]).toEqual([false, false]);
    expect((await ordersOn(database).create(ctx(A, 'comprador-a', OWN_ONLY_BUYER), orderInput(), shared)).order.id).toBe(first.order.id);
    const quotationKey = key('cotacao-chave-de-quem-envia');
    const input = { items: [{ productId: ids.productA, qtyMilli: 1000 }], supplierPartyIds: [ids.supplierA], dueOn: '2027-03-20' };
    const q1 = await quotationsOn(database).create(ctx(A, 'comprador-a', OWN_ONLY_BUYER), input, quotationKey);
    const q2 = await quotationsOn(database).create(ctx(A, 'comprador-b', OWN_ONLY_BUYER), { ...input, dueOn: '2027-03-21' }, quotationKey);
    expect([q2.replayed, q2.quotation.id === q1.quotation.id]).toEqual([false, false]);
    const rows = await admin.query('SELECT count(*)::int AS total FROM purchase_orders WHERE tenant_id = $1 AND idempotency_key = $2', [tenantId, shared]);
    expect(rows.rows[0].total).toBe(2);
  });

  it('FIX-F5-O1: o banco recusa número fora da sequência, chave acima de 128, origem legada gravada pelo app e aprovação no rascunho', async () => {
    const run = (sql: string, params: unknown[]) => refusal(asApp(A, () => app.query(sql, params)));
    const insert = (over: { number?: string; sequence?: number; idempotencyKey?: string; legacy?: string | null; approved?: boolean }) => run(
      `INSERT INTO purchase_orders (tenant_id, company_id, number, sequence_number, status, supplier_party_id, location_id, payment_terms, goods_cents, total_cents,
        idempotency_key, request_fingerprint, legacy_source, created_by, approved_at, approved_by)
       VALUES ($1, $2, $3, $4, 'rascunho', $5, $6, '[{"days":0,"percentPpm":1000000}]'::jsonb, 0, 0, $7, $8, $9, 'x',
               CASE WHEN $10::boolean THEN now() END, CASE WHEN $10::boolean THEN 'x' END)`,
      [A.tenantId, A.companyId, over.number ?? 'PC-800001', over.sequence ?? 800001, ids.supplierA, ids.locationA, over.idempotencyKey ?? key('direto'), 'b'.repeat(64),
        over.legacy ?? null, over.approved === true]);
    expect(await insert({ number: 'PC-800002', sequence: 800001 })).toMatchObject({ code: '23514', constraint: 'purchase_orders_number_check' });
    expect(await insert({ number: 'PC-0800001', sequence: 800001 })).toMatchObject({ code: '23514', constraint: 'purchase_orders_number_check' });
    expect(await insert({ number: 'PC-000012', sequence: 120 })).toMatchObject({ code: '23514', constraint: 'purchase_orders_number_check' });
    expect(await insert({ idempotencyKey: 'k'.repeat(129) })).toMatchObject({ code: '23514', constraint: 'purchase_orders_idempotency_check' });
    expect(await insert({ legacy: 'workspace_records:SINTETICO' })).toMatchObject({ code: '42501', message: 'PURCHASE_ORDER_LEGACY_SOURCE_FORBIDDEN' });
    expect(await insert({ approved: true })).toMatchObject({ code: '23514', constraint: 'purchase_orders_approved_check' });
    // Os mesmos valores válidos entram (a recusa é pela regra, não pelo resto da linha); 7 dígitos também valem.
    expect(await insert({ number: 'PC-1234567', sequence: 1_234_567, idempotencyKey: 'k'.repeat(128) })).toBe('ok');
    // O migrador (L1) grava a origem legada.
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
      const migrated = await refusal(admin.query(`INSERT INTO purchase_orders (tenant_id, company_id, number, sequence_number, status, supplier_party_id, location_id, payment_terms,
          goods_cents, total_cents, legacy_source, created_by) VALUES ($1, $2, 'PC-700001', 700001, 'rascunho', $3, $4, '[{"days":0,"percentPpm":1000000}]'::jsonb, 0, 0,
          'workspace_records:SINTETICO', 'migrador')`, [A.tenantId, A.companyId, ids.supplierA, ids.locationA]));
      expect(migrated).toBe('ok');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('linha do tempo em ordem estável: dois eventos no mesmo instante voltam sempre na mesma ordem', async () => {
    const service = ordersOn(database);
    const buyer = ctx(A, 'comprador-1', BUYER);
    const { order } = await service.create(buyer, orderInput(), key('pedido-ordem'));
    // O relógio do serviço é fixo: criado, alterado e enviado têm o mesmo occurred_at; o desempate é o id.
    await service.update(buyer, order.id, { notes: 'Entregar pela manhã' }, 1);
    await service.submit(buyer, order.id);
    const instants = await admin.query('SELECT count(DISTINCT occurred_at)::int AS total FROM purchase_order_events WHERE order_id = $1', [order.id]);
    expect(instants.rows[0].total).toBe(1);
    const first = await service.timeline(buyer, order.id);
    const second = await service.timeline(buyer, order.id);
    expect(first.map((event) => event.id)).toEqual(second.map((event) => event.id));
    const byDatabase = await admin.query('SELECT id::text AS id FROM purchase_order_events WHERE order_id = $1 ORDER BY occurred_at, id', [order.id]);
    expect(first.map((event) => event.id)).toEqual(byDatabase.rows.map((row) => row.id));
  });

  it('ciclo up → down → up da migração (numa transação desfeita no fim)', async () => {
    expect(upSql.length).toBeGreaterThan(1000);
    expect(downSql.length).toBeGreaterThan(100);
    // F5-C2: as tabelas do recebimento (purchase_receipt*, 20261213000500) são da migração seguinte e ficam fora da lista.
    // F5-C3 (junção O4): as da entrada por XML (purchase_xml_entries, purchase_supplier_product_links, 20261213000700) também.
    // F5-C5 (junção O6): as da devolução de compra (purchase_returns, purchase_return_lines, 20261213000900) também.
    const tables = async () => (await admin.query<{ name: string }>(
      "SELECT c.relname AS name FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE 'purchase\\_%' ESCAPE '\\' AND c.relname NOT LIKE 'purchase\\_receipt%' ESCAPE '\\' AND c.relname NOT IN ('purchase_returns', 'purchase_return_lines', 'purchase_xml_entries', 'purchase_supplier_product_links', 'purchase_cost_alerts', 'purchase_note_receipt_dismissals') ORDER BY 1",
    )).rows.map((row) => row.name);
    const all = ['purchase_approval_rules', 'purchase_order_events', 'purchase_order_lines', 'purchase_orders', 'purchase_quotation_items', 'purchase_quotation_proposals',
      'purchase_quotation_suppliers', 'purchase_quotations', 'purchase_sequences'];
    expect(await tables()).toEqual(all);
    // FIX-F5-O1: fora de transação explícita o down recusa sem mudar nada (um erro no meio não deixa nada pela metade).
    // FIX-F5-O2 (item 9): "fora de transação" = comando a comando (o marcador numa transação, o resto noutra), sem relógio.
    expect(await runDownStatementByStatement(admin, downSql)).toMatchObject({ code: 'P0001', message: 'DZ23_F5_COMPRAS_DOWN_NOT_IN_TRANSACTION' });
    expect(await tables()).toEqual(all);
    // Com dado, o down recusa e nada muda.
    await admin.query('BEGIN');
    try {
      expect(await refusal(admin.query(downSql))).toMatchObject({ code: 'P0001', message: expect.stringMatching(/^DZ23_F5_COMPRAS_DOWN_HAS_ROWS:\d+$/u) });
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await tables()).toEqual(all);
    await admin.query('BEGIN');
    try {
      // Junção F5 onda 3 (F5-C2): os recebimentos (20261213000500) apontam FKs para o pedido e a linha do pedido; o down/
      // deles roda antes do da C1, nesta transação desfeita.
      // Junção O4: a entrada por XML (20261213000700, C3) aponta para o recebimento e sai antes dele.
      expect(await undoLaterF5Migrations(admin, '000250')).toEqual(['20261222000870_f6_custo_compra_2027.sql', '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', '20261213001500_f5_nota_x_recebimento_manual.sql', '20261213000900_f5_devolucao_compra.sql', '20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql', '20261213000500_f5_recebimentos.sql']);
      // O down vale para o banco inteiro: nesta transação (desfeita no fim) as tabelas de compras ficam vazias.
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of [...APPEND_ONLY, ...PURCHASE_TABLES]) await admin.query(`DELETE FROM ${table}`);
      for (const table of APPEND_ONLY) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query(downSql);
      expect(await tables()).toEqual([]);
      const functions = await admin.query("SELECT count(*)::int AS total FROM pg_proc WHERE proname IN ('purchase_order_guard', 'purchase_order_line_guard', 'purchase_quotation_guard', 'purchase_approval_rule_guard')");
      expect(functions.rows[0].total).toBe(0);
      await admin.query(upSql);
      expect(await tables()).toEqual(all);
      const rls = await admin.query("SELECT count(*)::int AS total FROM pg_class WHERE relname = ANY($1::text[]) AND relrowsecurity AND relforcerowsecurity", [all]);
      expect(rls.rows[0].total).toBe(9);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await tables()).toEqual(all);
    const kept = await admin.query('SELECT count(*)::int AS total FROM purchase_orders WHERE tenant_id = $1', [tenantId]);
    expect(kept.rows[0].total).toBeGreaterThan(0);
  });
});
