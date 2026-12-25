import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { recordAuditInForeignTransaction } from '../api/src/audit-trail/audit-writer.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DATASET_WORKSPACE_MODULE } from '../api/src/plugins/reports-builder.js';
import { definitionExportResolver } from '../api/src/reports/builder/definition-export.js';
import { ReportDefinitionsService } from '../api/src/reports/builder/definitions.service.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { CONSTRUTOR_METRICS } from '../api/src/reports/catalog/metrics/construtor.metrics.js';
import { metricLookupOf, postgresReportReadExecutor, reportScopeOf } from '../api/src/reports/engine/index.js';
import { postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { postgresRequesterAccess } from '../api/src/reports/export/requester-access.js';
import { ScheduledDeliveryRunner } from '../api/src/reports/schedules/delivery.job.js';
import { definitionSendImpact } from '../api/src/reports/schedules/recipient-reach.js';
import { createReportEmailResolver } from '../api/src/reports/schedules/report-email.js';
import { readReportsEmailEnv } from '../api/src/reports/schedules/schedule-env.js';
import { postgresReportScheduleBackend } from '../api/src/reports/schedules/schedule.repository.js';
import { ReportScheduleService } from '../api/src/reports/schedules/schedule.service.js';
import { postgresDefinitionsRepository } from '../api/src/reports/views/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { startMessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportScope } from '../api/src/reports/engine/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { MessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-REV-B no Postgres REAL (dz23_app, RLS forçado):
 *   B5: no construtor, a variação aparece com o nome do produto e da variação (venda de Vendas, caixa e razão de estoque); em
 *       compras o banco não aceita variação; o filtro pelo produto traz as variações dele; as somas não mudam.
 *   B7: a contagem dita ANTES (prévia da autorização e edição do relatório compartilhado) é a mesma que a rotina de envio aplica depois,
 *       com o acesso de cada pessoa lido no banco.
 * Dados SINTETICOS, apagados no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TZ = 'America/Sao_Paulo';
const DOMINGO = new Date('2026-12-20T15:00:00.000Z');
const SEGUNDA = new Date('2026-12-21T11:00:00.000Z');
const lookup = metricLookupOf([...METRIC_CATALOG, ...CONSTRUTOR_METRICS]);
const AZUL = 'Camiseta SINTETICO (cor: azul, tamanho: M)';
const ownerAccess = (): EffectiveAccess => ({ profileId: 'preset:dono', profileName: PRESET_PROFILES.dono.name, isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });

describeWithDatabase('FIX-REV-B: construtor com variação e aviso de quem deixa de receber, no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let simulator: MessagesSimulator;
  let trail: AuditTrailService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let definitions: ReportDefinitionsService<DatabaseTransaction>;
  const users = { dono: randomUUID(), gestor: randomUUID(), leitura: randomUUID(), vendas: randomUUID() };
  const ids = { camiseta: '', azul: randomUUID(), caneca: '', cliente: randomUUID() };
  const clock = { now: DOMINGO };
  const objects = new Map<string, Uint8Array>();

  const dono = (company = A): ReportScope => reportScopeOf({ ...company, actorId: users.dono, access: ownerAccess(), memberBusinessUnitIds: [], timeZone: TZ, now: clock.now });
  const audit = () => ({ sink: trail, request: { id: 'req-fix-rev-b' } });
  const actor = () => ({ scope: dono(), audit: async (event: Parameters<typeof recordAuditInForeignTransaction>[2], tx: unknown) => { await recordAuditInForeignTransaction(trail, { id: 'req-fix-rev-b', authenticated: false }, event, tx as DatabaseTransaction); } });
  const linhas = async (definition: Record<string, unknown>, company = A) => {
    const report = await definitions.preview(dono(company), { definition: { period: { preset: 'mes_atual' }, ...definition } });
    const key = String((definition.measures as string[])[0]);
    return { soma: Object.fromEntries(report.rows.map((row) => [String(row.produto), row[key]])), total: report.totals[key], linhas: report.rows.length };
  };

  beforeAll(async () => {
    await admin.connect();
    simulator = await startMessagesSimulator();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    definitions = new ReportDefinitionsService({ repository: postgresDefinitionsRepository(database), now: () => clock.now, run: { executor: postgresReportReadExecutor(database), metricLookup: lookup } });
    const created = await createTenantWithCompanies(admin, 'fix-rev-b', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    for (const [key, role] of [['dono', 'company_owner'], ['gestor', 'company_admin'], ['leitura', 'viewer'], ['vendas', 'sales']] as const) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `revb-${users[key]}@exemplo.test`, `${key} SINTETICO`]);
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')", [randomUUID(), A.tenantId, A.companyId, users[key], role]);
    }
    ids.camiseta = await createCatalogProduct(admin, A, { name: 'Camiseta' });
    ids.caneca = await createCatalogProduct(admin, A, { name: 'Caneca' });
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, '{"cor": "azul", "tamanho": " M "}'::jsonb, 'CAM-AZ-M')`,
      [ids.azul, A.tenantId, A.companyId, ids.camiseta]);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], 'Cliente SINTETICO', 'dono', 'teste:revb', 'teste:revb')`,
      [ids.cliente, A.tenantId, A.companyId]);

    // Vendas: a variação (item + variação) 2 × R$ 50,00; o próprio produto 1 × R$ 40,00; a caneca 1 × R$ 30,00.
    const sales = new DrizzleSalesRepository(database);
    await database.withTenantScope(A, (tx) => sales.create(tx, A, {
      kind: 'venda', number: 9101, status: 'confirmada', partyId: ids.cliente, ownerId: 'u-ana', issueDate: '2026-12-05', items: [
        { itemId: ids.camiseta, variantId: ids.azul, description: 'Camiseta azul', quantity: '2', unitPriceCents: 5000 },
        { itemId: ids.camiseta, description: 'Camiseta', quantity: '1', unitPriceCents: 4000 },
        { itemId: ids.caneca, description: 'Caneca', quantity: '1', unitPriceCents: 3000 }],
    } as unknown as SalesDocumentDraft, 'teste:revb'));
    // Caixa: a mesma variação (o produto da venda é o id da variação) 1 × R$ 60,00, e um item livre sem cadastro.
    const [terminal, shift, sale] = [randomUUID(), randomUUID(), randomUUID()];
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, NULL, 'Caixa SINTETICO', 'REVB', 'teste:revb', 'teste:revb')`,
      [terminal, A.tenantId, A.companyId]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, 'Bruno SINTETICO', 'fechado', 0, 0, '2026-12-06T11:00:00Z', 'u-bruno')`, [shift, A.tenantId, A.companyId, terminal]);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, vendor, discount, subtotal, total, status, discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, $5, NULL, 0, 65, 65, 'concluida', 0, 6500, 6500, 0, '2026-12-06T15:00:00Z', 'teste:revb')`, [sale, A.tenantId, A.companyId, shift, terminal]);
    for (const [index, [productId, name, cents]] of ([[ids.azul, 'Camiseta (cor: azul)', 6000], ['livre-SINTETICO', 'Brinde SINTETICO', 500]] as const).entries()) {
      await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, 0, 0, '2026-12-06T15:00:00Z'::timestamptz + make_interval(secs => $9))`,
      [randomUUID(), A.tenantId, A.companyId, sale, productId, name, (cents / 100).toFixed(2), cents, index]);
    }
    await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', 65, 6500)`, [randomUUID(), A.tenantId, A.companyId, sale]);
    // Razão de estoque (com depósito, como todo movimento da F5; o sem depósito não soma, R-F6-84 d): a variação, o produto e um id que não está no cadastro.
    const deposito = randomUUID();
    await admin.query(`INSERT INTO public.inventory_locations (id, tenant_id, company_id, code, name, is_default_for_sales, created_by)
      VALUES ($1, $2, $3, 'PRINCIPAL', 'Depósito SINTETICO', true, 'teste:revb')`, [deposito, A.tenantId, A.companyId]);
    for (const [productId, quantity] of [[ids.azul, 7], [ids.camiseta, 2], [randomUUID(), 1]] as const) {
      await admin.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, location_id,
          previous_value_cents, resulting_value_cents, origin_kind, origin_id, effect_key, fingerprint, reason, created_by, created_at)
        VALUES ($1, $2, $3, $4, 'adjustment', $5::numeric, 0, $5::numeric, $6, 0, 0, 'ajuste_manual', $7, $7, $8, 'Ajuste SINTETICO', 'teste:revb', '2026-12-10T15:00:00Z')`,
      [randomUUID(), A.tenantId, A.companyId, productId, quantity, deposito, `revb:${productId}`, 'a'.repeat(64)]);
    }
  }, 180_000);

  afterAll(async () => {
    if (tenantId) {
      const onlyInsert = ['report_delivery_reservations', 'report_deliveries', 'report_schedule_events', 'report_schedule_recipients', 'report_definition_versions', 'report_definitions'];
      await admin.query('BEGIN');
      for (const table of onlyInsert) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of [...onlyInsert.slice(0, 4), 'report_schedules', 'report_exports', ...onlyInsert.slice(4)]) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of onlyInsert) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await admin.query('DELETE FROM public.company_memberships WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.users WHERE id = ANY($1::uuid[])', [Object.values(users)]);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    }
    await database?.shutdown();
    await simulator?.close();
    await admin.end();
  }, 120_000);

  it('B5 vendas: a variação sai com o nome do produto e da variação, uma linha só para Vendas e caixa; o total não muda', async () => {
    const vendas = await linhas({ dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido'] });
    expect(vendas.soma).toEqual({ [AZUL]: 16_000, 'Camiseta SINTETICO': 4_000, 'Caneca SINTETICO': 3_000, 'Brinde SINTETICO': 500 });
    expect(vendas.linhas).toBe(4);
    expect(vendas.total).toBe(23_500);
  });

  it('B5 filtro: escolher o produto traz o produto e as variações dele (Vendas e caixa); escolher a variação traz só ela', async () => {
    const filtrado = (value: string) => linhas({ dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido'], filters: [{ key: 'produto', op: 'em_lista', values: [value] }] });
    expect((await filtrado(ids.camiseta)).soma).toEqual({ [AZUL]: 16_000, 'Camiseta SINTETICO': 4_000 });
    expect((await filtrado(ids.azul)).soma).toEqual({ [AZUL]: 16_000 });
  });

  it('B5 estoque: a variação sai com o nome; "Produto sem cadastro" fica só para o que não está no cadastro; o filtro pelo produto traz a variação', async () => {
    const definicao = { dataset: 'movimentos_estoque', dimensions: ['produto'], measures: ['quantidade_movimentada'] };
    expect((await linhas(definicao)).soma).toEqual({ [AZUL]: 7_000, 'Camiseta SINTETICO': 2_000, 'Produto sem cadastro': 1_000 });
    expect((await linhas({ ...definicao, filters: [{ key: 'produto', op: 'em_lista', values: [ids.camiseta] }] })).soma).toEqual({ [AZUL]: 7_000, 'Camiseta SINTETICO': 2_000 });
  });

  it('B5 compras: não procede; o banco só aceita produto do cadastro na linha do recebimento e do pedido (nunca uma variação)', async () => {
    const { rows } = await admin.query<{ tabela: string; alvo: string }>(`SELECT conrelid::regclass::text AS tabela, confrelid::regclass::text AS alvo FROM pg_constraint
      WHERE conname IN ('purchase_receipt_lines_product_fkey', 'purchase_order_lines_product_fkey') AND contype = 'f' AND convalidated ORDER BY 1`);
    expect(rows.map((row) => [row.tabela.replace('public.', ''), row.alvo.replace('public.', '')])).toEqual([['purchase_order_lines', 'catalog_items'], ['purchase_receipt_lines', 'catalog_items']]);
  });

  it('B5: outra empresa do mesmo inquilino não vê nada disto', async () => {
    expect((await linhas({ dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido'] }, B)).linhas).toBe(0);
  });

  it('B7: o aviso antes de editar e o da autorização contam as mesmas pessoas que a rotina pula depois', async () => {
    const definicao = await definitions.create(actor(), { name: 'Vendas para a equipe SINTETICO', definition: { dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido'], period: { preset: 'mes_atual' } } });
    const id = definicao.definition.id;
    const compartilhar = async () => definitions.share(actor(), id, { previewHash: (await definitions.sharePreview(dono(), id)).previewHash });
    const resolver = definitionExportResolver({ repository: postgresDefinitionsRepository(database), workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module], metricLookup: lookup });
    const exportsBackend = postgresReportExportBackend(database);
    const requesterAccess = postgresRequesterAccess(exportsBackend, new AccessService(new DatabaseAccessRepository(database)));
    const backend = postgresReportScheduleBackend(database);
    const envios = new ReportScheduleService<unknown>({ backend, reports: [], definitions: resolver, requesterAccess, clock: () => clock.now });
    const ctx = () => ({ scope: dono(), audit: audit() });
    const impacto = () => definitionSendImpact({ backend, reports: [], definitions: resolver, requesterAccess }, A, { id, ownerId: users.dono }, { timeZone: TZ, now: clock.now });

    expect(await impacto()).toBeNull();
    const { schedule } = await envios.create(ctx(), { name: 'Envio SINTETICO', source: { kind: 'personalizado', definitionId: id }, format: 'csv', filters: { preset: 'mes_atual' }, frequency: 'semanal', weekday: 1,
      localTime: '08:00', recipients: Object.values(users) });

    // Ainda privado: só o dono e o administrador abririam. A vendedora não tem relatórios: não recebe nem com ele compartilhado.
    const antes = await envios.authorizationPreview(ctx(), schedule.id);
    expect(antes.resumo.semAcesso).toMatchObject({ quantidade: 2 });
    await compartilhar();
    const depois = await envios.authorizationPreview(ctx(), schedule.id);
    expect(depois.resumo.destinatarios.filter((pessoa) => pessoa.semAcesso).map((pessoa) => pessoa.userId)).toEqual([users.vendas]);
    await envios.authorize(ctx(), schedule.id, { previewHash: depois.previewHash });

    // Editar devolve a privado: quem perde é a leitura (a vendedora já não recebia).
    expect(await impacto()).toMatchObject({ schedules: 1, recipients: 1, suspended: 0 });
    const compartilhada = await definitions.get(dono(), id);
    await definitions.edit(actor(), id, { expectedVersion: compartilhada.version, name: 'Vendas da equipe (novo) SINTETICO' });

    clock.now = SEGUNDA;
    try {
      const runner = new ScheduledDeliveryRunner<unknown>({
        backend, reports: [], definitions: resolver, requesterAccess, publicBaseUrl: 'http://localhost:5173', clock: () => clock.now,
        exports: new ReportExportService<unknown>({
          backend: exportsBackend, executor: postgresReportReadExecutor(database), reports: [], definitions: resolver, metricLookup: lookup, clock: () => clock.now,
          storage: { async putObject(input) { objects.set(input.key, input.body); }, async deleteObject(key) { objects.delete(key); }, async createSignedDownloadUrl(input) { return `https://x.test/${input.key}`; } },
        }),
        email: createReportEmailResolver({ env: readReportsEmailEnv({ NODE_ENV: 'test', REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: simulator.url }) }),
      });
      await runner.run({ scope: { ...A, timeZone: TZ }, now: clock.now, audit: audit() });
    } finally {
      clock.now = DOMINGO;
    }
    const entregas = (await admin.query('SELECT recipient_user_id AS pessoa, status, reason FROM public.report_deliveries WHERE schedule_id = $1', [schedule.id])).rows;
    expect(entregas).toHaveLength(4);
    expect(entregas.filter((row) => row.reason === 'sem_acesso').map((row) => row.pessoa).sort()).toEqual([users.leitura, users.vendas].sort());
    expect(entregas.filter((row) => row.status === 'enviada').map((row) => row.pessoa).sort()).toEqual([users.dono, users.gestor].sort());
  });
});
