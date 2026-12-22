import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { buildOriginDraft } from '../api/src/fiscal/origins/origin-composer.js';
import { postgresFiscalOriginSources } from '../api/src/fiscal/origins/origin-sources.js';
import { createSaleOriginReader } from '../api/src/fiscal/origins/sale-origin.reader.js';
import { FiscalProfileService, defaultOperationRuleId, postgresFiscalProfileBackend } from '../api/src/fiscal/profile/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { createPostgresSalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { ServiceOrderBillingError, createServiceOrderBillingService, salesServiceBillingPort } from '../api/src/service-orders/billing/index.js';
import { createPostgresServiceOrderExecution, createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { Establishment } from '../api/src/establishments/establishment.types.js';
import type { ServiceOrderBillingOperationRulesPort } from '../api/src/service-orders/billing/index.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';

/*
 * F5-J2-FIX (natureza da operação da peça) no Postgres real (banco descartável dz23_f5_j2os, como dz23_app, RLS forçado):
 * regras padrão REAIS da C2 (duas normais de NF-e) lidas pela porta do faturamento sobre o `FiscalProfileService`;
 *   - o defeito: a venda da OS faturada sem a natureza (como antes) faz a NF-e da peça parar em "Há mais de uma regra de
 *     operação de NF-e: escolha a natureza de operação na venda" (o compositor REAL da nota, `buildOriginDraft`);
 *   - a correção: faturada com a natureza escolhida, a coluna `fiscal_operation_nature` grava o nome (e
 *     `fiscal_operation_rule_id` só na OS sem serviço), e o compositor da NF-e E o da NFS-e não acusam falta de regra;
 *   - regra de outra empresa (B) → 422 sem revelar; nada gravado.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const MEMBERS = ['dono-1', 'tecnico-1', 'financeiro-1'];

type Scope = { tenantId: string; companyId: string };
type Gap = { code: string; message: string };

describeWithDatabase('F5-J2-FIX: natureza da operação da peça na venda da OS (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const clock = { at: new Date('2026-12-14T13:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  let scopeA: Scope;
  let scopeB: Scope;
  const customerA = randomUUID();
  let location = '';
  let piece = '';
  let service = '';
  let module: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  let billing: ReturnType<typeof createServiceOrderBillingService<DatabaseTransaction>>;
  /** O faturamento como era antes da correção (sem a porta das regras): a venda nasce sem natureza. */
  let billingBefore: ReturnType<typeof createServiceOrderBillingService<DatabaseTransaction>>;
  let profiles: FiscalProfileService<DatabaseTransaction>;
  let seq = 0;
  const key = (label: string) => `chave-j2os-${label}-${++seq}-${randomUUID().slice(0, 8)}`;
  const ctx = (actor = 'dono-1', scope?: Scope) => serviceOrderContext(scope ?? scopeA, actor);
  const ledger = new StockLedgerService<DatabaseTransaction>(new PostgresStockLedgerRepository());

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'j2os', 2);
    [scopeA, scopeB] = created.scopes as [Scope, Scope];
    for (const scope of [scopeA, scopeB]) {
      for (const member of MEMBERS) {
        await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
          [randomUUID(), scope.tenantId, scope.companyId, member]);
      }
    }
    await database.withTenantScope(scopeA, (tx) => provisionFinanceDefaults(tx, scopeA));
    await database.withTenantScope(scopeA, (tx) => tx.execute(sql`
      INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES (${customerA}::uuid, ${scopeA.tenantId}, ${scopeA.companyId}, 'pj', ARRAY['customer'], 'Cliente SINTETICO J2-OS', 'dono-1', 'dono-1', 'dono-1')`));
    location = (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'Depósito SINTETICO J2-OS', 'teste:j2os') RETURNING id::text AS id",
      [scopeA.tenantId, scopeA.companyId, `J2-${randomUUID().slice(0, 6).toUpperCase()}`])).rows[0]!.id;
    piece = await createCatalogProduct(admin, scopeA, { name: 'Rolamento SINTETICO J2-OS', type: 'produto', salePrice: '25.00' });
    service = await createCatalogProduct(admin, scopeA, { name: 'Revisão SINTETICO J2-OS', type: 'servico', salePrice: '150.00' });
    await database.withTenantScope(scopeA, (tx) => ledger.post(tx, scopeA, 'teste:j2os', [{
      kind: 'entry', productId: piece, locationId: location, lotId: null, qtyMilli: 10_000, valueCents: 10_000,
      origin: { kind: 'teste', id: randomUUID() }, effectKey: `teste:j2os:${randomUUID()}`, reason: 'Estoque SINTETICO',
    }]));
    const now = () => clock.now();
    module = createServiceOrderModule<DatabaseTransaction>({
      backend: postgresServiceOrderBackend(database, { execution: createPostgresServiceOrderExecution({ now }) }), storage: new MemoryServiceOrderStorage(), clock,
    });
    const sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database, { now }),
      commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: createPostgresSalesInventoryAdapter({ now }), today: () => '2026-12-14',
    });
    // As regras padrão REAIS da C2 nas duas empresas ("Criar as regras padrão" da tela fiscal).
    // O banco grava `recorded_at` com a hora REAL; o "como conhecido em" da leitura usa a hora real também (a data de negócio da
    // vigência continua a da venda, 14/12/2026, que o faturamento passa).
    profiles = new FiscalProfileService({ backend: postgresFiscalProfileBackend(database), clock: { now: () => new Date() } });
    for (const scope of [scopeA, scopeB]) await profiles.installDefaultOperationRules({ scope, actorId: 'dono-1', audit: async () => undefined });
    const operationRules: ServiceOrderBillingOperationRulesPort = { list: (scope, date) => profiles.listOperationRules(scope, date) };
    billing = createServiceOrderBillingService<DatabaseTransaction>({ module, sales: salesServiceBillingPort<DatabaseTransaction>(sales), clock, operationRules });
    billingBefore = createServiceOrderBillingService<DatabaseTransaction>({ module, sales: salesServiceBillingPort<DatabaseTransaction>(sales), clock });
    for (const scope of [scopeA, scopeB]) await module.orders.updateSettings(ctx('dono-1', scope), { acceptanceRequired: false });
  }, 120_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  const mixed = (): ServiceOrderItemInput[] => [
    { kind: 'peca', productId: piece, description: 'Rolamento SINTETICO', qtyMilli: 1000, unitPriceCents: 2500, locationId: location },
    { kind: 'servico', productId: service, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 15_000 },
  ];

  async function concluded(items: ServiceOrderItemInput[] = mixed()) {
    const { order } = await module.orders.open(ctx(), { customerPartyId: customerA, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO', items }, key('abrir'));
    for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await module.orders.transition(ctx(), order.id, to);
    return module.orders.get(ctx(), order.id);
  }

  async function saleColumns(saleId: string) {
    await adminCompanyScope(admin, scopeA);
    return (await admin.query<{ nature: string | null; rule_id: string | null }>(
      'SELECT fiscal_operation_nature AS nature, fiscal_operation_rule_id::text AS rule_id FROM public.sales_documents WHERE id = $1::uuid', [saleId])).rows[0];
  }

  /** Estabelecimento completo (o que interessa aqui é só a regra de operação). */
  const establishment: Establishment = {
    id: randomUUID(), companyId: 'empresa', isHeadOffice: true, name: 'Matriz SINTETICO', cnpj: '11222333000181', stateRegistration: 'ISENTO', stateRegistrationUf: 'SP',
    municipalRegistration: null, cityIbge: '3550308', uf: 'SP', address: { street: 'Rua SINTETICO', number: '1', district: 'Centro', postalCode: '01001000', complement: null },
    timeZone: 'America/Sao_Paulo', active: true, missingFiscalData: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };

  /** Lacunas que o compositor REAL da nota acusa para o modelo, lendo a venda pelo leitor REAL de origem `venda`. */
  async function noteGaps(saleId: string, type: 'nfe' | 'nfse'): Promise<Gap[]> {
    const snapshot = await database.withTenantScope(scopeA, (tx) => createSaleOriginReader(postgresFiscalOriginSources(database))
      .read(tx, scopeA, { kind: 'venda', id: saleId }, { actorId: 'financeiro-1' }));
    const deps = { establishment: async () => establishment, operationRules: (scope: Scope, factDate: string) => profiles.listOperationRules(scope, factDate) };
    try {
      await buildOriginDraft(deps, scopeA, snapshot, type, establishment.id);
      return [];
    } catch (error) {
      return ((error as { details?: { gaps?: Gap[] } }).details?.gaps ?? []).map((gap) => ({ code: gap.code, message: gap.message }));
    }
  }
  const ruleGaps = (gaps: Gap[]) => gaps.filter((gap) => gap.code === 'OPERATION_RULE_MISSING').map((gap) => gap.message);

  it('o defeito: venda da OS sem natureza (como antes) → a NF-e da peça para em "Há mais de uma regra de operação de NF-e"', async () => {
    const order = await concluded();
    const preview = await billingBefore.preview(ctx('financeiro-1'), order.id);
    const result = await billingBefore.bill(ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('antes') });
    expect(await saleColumns(result.sale.id)).toEqual({ nature: null, rule_id: null });
    expect(ruleGaps(await noteGaps(result.sale.id, 'nfe'))).toEqual(['Há mais de uma regra de operação de NF-e: escolha a natureza de operação na venda.']);
  });

  it('a correção: faturada com a natureza escolhida, a venda grava o nome e a NF-e e a NFS-e não acusam falta de regra', async () => {
    const order = await concluded();
    const producao = defaultOperationRuleId(scopeA, 'venda_producao_propria');
    const plain = await billing.preview(ctx('financeiro-1'), order.id);
    expect(plain.productFiscalOperation).toMatchObject({ required: true, chosen: null });
    expect(plain.productFiscalOperation!.options.map((option) => option.name)).toEqual(['Venda de mercadoria', 'Venda de produção própria']);
    const preview = await billing.preview(ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: producao });
    const result = await billing.bill(ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar'), fiscalOperationRuleId: producao });
    expect(await saleColumns(result.sale.id)).toEqual({ nature: 'Venda de produção própria', rule_id: null });
    expect(ruleGaps(await noteGaps(result.sale.id, 'nfe'))).toEqual([]);
    expect(ruleGaps(await noteGaps(result.sale.id, 'nfse'))).toEqual([]);
  });

  it('OS só com peça: a venda grava a regra (id) e o nome; a NF-e não acusa falta de regra', async () => {
    const order = await concluded([mixed()[0]!]);
    const mercadoria = defaultOperationRuleId(scopeA, 'venda_mercadoria');
    const preview = await billing.preview(ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: mercadoria });
    const result = await billing.bill(ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('peca'), fiscalOperationRuleId: mercadoria });
    expect(await saleColumns(result.sale.id)).toEqual({ nature: 'Venda de mercadoria', rule_id: mercadoria });
    expect(ruleGaps(await noteGaps(result.sale.id, 'nfe'))).toEqual([]);
  });

  it('regra da empresa B → 422 SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID (sem revelar); nada gravado e a OS segue concluída', async () => {
    const order = await concluded();
    const foreign = defaultOperationRuleId(scopeB, 'venda_mercadoria');
    const valid = await billing.preview(ctx('financeiro-1'), order.id, undefined, { fiscalOperationRuleId: defaultOperationRuleId(scopeA, 'venda_mercadoria') });
    const failure = await billing.bill(ctx('financeiro-1'), order.id, { previewHash: valid.previewHash, idempotencyKey: key('alheia'), fiscalOperationRuleId: foreign })
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ServiceOrderBillingError);
    expect(failure).toMatchObject({ code: 'SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID', statusCode: 422 });
    expect((failure as Error).message).not.toContain(foreign);
    await adminCompanyScope(admin, scopeA);
    const linked = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM public.sales_documents WHERE service_order_id = $1::uuid', [order.id]);
    expect(linked.rows[0]!.n).toBe(0);
    expect((await module.orders.get(ctx(), order.id)).status).toBe('concluida');
  });
});
