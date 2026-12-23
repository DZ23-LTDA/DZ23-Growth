import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { extractText } from 'unpdf';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DATASET_WORKSPACE_MODULE } from '../api/src/plugins/reports-builder.js';
import { definitionExportResolver } from '../api/src/reports/builder/definition-export.js';
import { DEFAULT_BUILDER_LOOKUP } from '../api/src/reports/builder/run-definition.js';
import { postgresReportReadExecutor, reportScopeOf } from '../api/src/reports/engine/index.js';
import { postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { postgresDefinitionsRepository } from '../api/src/reports/views/index.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ReportExportFormat } from '../api/src/reports/export/export-files.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-REV-C 1B-1 no Postgres real, como dz23_app: o relatório personalizado "vendas por produto" exportado em segundo plano sai com
 * TODAS as linhas (antes parava em 5.500 e ficava "pronto") ou falha com o motivo, sem arquivo. A mesma empresa cresce de tamanho:
 * uma venda do caixa com n produtos de R$ 10,00. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const NOW = new Date('2026-12-20T15:00:00.000Z');
const TZ = 'America/Sao_Paulo';
const DONO: EffectiveAccess = { profileId: 'dono', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

describeWithDatabase('FIX-REV-C: exportação personalizada completa (PostgreSQL)', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const objects = new Map<string, Uint8Array>();
  const DEFINITION = randomUUID();
  const [terminal, register, sale] = [randomUUID(), randomUUID(), randomUUID()];
  let database: DatabaseService;
  let A: EstoqueScope;
  let service: ReportExportService<unknown>;
  let audit: { sink: AuditTrailService; request: { id: string } };
  let size = 0;

  /** Leva a venda até `n` produtos, em lotes (o cadastro trava cada código; um lote só estoura as travas do servidor). */
  async function grow(n: number): Promise<void> {
    while (size < n) await growTo(Math.min(n, size + 2_000));
    await admin.query('ANALYZE public.catalog_items, public.pos_sales, public.pos_sale_items');
  }
  async function growTo(n: number): Promise<void> {
    await admin.query('BEGIN');
    await adminCompanyScope(admin, A, true);
    await admin.query('CREATE TEMP TABLE novos ON COMMIT DROP AS SELECT gen_random_uuid() AS item, g AS n FROM generate_series($1::int, $2::int) AS g', [size + 1, n]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id)
      SELECT item, $1, $2, 'produto', 'Produto ' || lpad(n::text, 6, '0') || ' SINTETICO', 'REVC-' || n, 10, 'dono' FROM novos`, [A.tenantId, A.companyId]);
    await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
      SELECT gen_random_uuid(), $1, $2, $3, item::text, 'Item SINTETICO', 1, 10, 1000, 0, 0 FROM novos`, [A.tenantId, A.companyId, sale]);
    await admin.query('COMMIT');
    size = n;
  }

  async function background(format: ReportExportFormat) {
    const scope = reportScopeOf({ ...A, actorId: 'u-dono', access: DONO, memberBusinessUnitIds: [], timeZone: TZ, now: NOW });
    const asked = await service.requestExport({ scope, audit }, { source: { kind: 'personalizado', definitionId: DEFINITION }, query: { preset: 'mes_atual' }, format });
    await service.generatePending({ scope: { ...A, timeZone: TZ }, now: NOW, audit, requesterAccess: async () => ({ access: DONO, businessUnitIds: [] }) });
    return { row: (await service.get({ scope, audit }, asked.export.id)).export, body: [...objects].find(([key]) => key.includes(asked.export.id))?.[1] };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '60000' })));
    [A] = (await createTenantWithCompanies(admin, 'fix-rev-c-exp', 1)).scopes as [EstoqueScope];
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, NULL, 'Caixa SINTETICO', $4, 'revc', 'revc')`,
      [terminal, A.tenantId, A.companyId, `RC-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, 'Bruno SINTETICO', 'fechado', 0, 0, now(), 'u-bruno')`, [register, A.tenantId, A.companyId, terminal]);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, discount, subtotal, total, status, discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, $5, 0, 10, 10, 'concluida', 0, 1000, 1000, 0, '2026-12-10T15:00:00Z', 'revc')`, [sale, A.tenantId, A.companyId, register, terminal]);
    audit = { sink: new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }), request: { id: 'req-revc' } };
    const repository = postgresDefinitionsRepository(database);
    const scope = reportScopeOf({ ...A, actorId: 'u-dono', access: DONO, memberBusinessUnitIds: [], timeZone: TZ, now: NOW });
    await repository.transaction(scope, (tx) => repository.createDefinition(tx, scope, {
      id: DEFINITION, ownerId: 'u-dono', name: 'Vendas por produto SINTETICO', description: null, datasetKey: 'vendas_itens', idempotencyKey: null, requestFingerprint: null, actorId: 'u-dono', at: NOW,
      definition: { dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido'], filters: [], sort: [{ key: 'faturamento_liquido', direction: 'desc' }], period: { preset: 'mes_atual' }, comparison: 'nenhuma' },
    }));
    service = new ReportExportService<unknown>({
      backend: postgresReportExportBackend(database), executor: postgresReportReadExecutor(database), reports: [], clock: () => NOW, metricLookup: DEFAULT_BUILDER_LOOKUP,
      storage: { putObject: async (input) => { objects.set(input.key, input.body); }, deleteObject: async (key) => { objects.delete(key); }, createSignedDownloadUrl: async (input) => input.key },
      definitions: definitionExportResolver({ repository, workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module] }),
    });
  }, 120_000);

  afterAll(async () => {
    if (A) {
      await admin.query('DELETE FROM public.report_exports WHERE tenant_id = $1', [A.tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 180_000);

  // Todas as linhas têm o MESMO valor e a ordem pedida é pelo valor: página sem desempate repetiria ou perderia produto.
  it.each([5_000, 5_001, 5_501, 50_000])('%i produtos: CSV pronto com todos, sem repetir, e soma igual ao total', async (n) => {
    await grow(n);
    const { row, body } = await background('csv');
    expect(row).toMatchObject({ status: 'pronto', rowCount: n, errorCode: null });
    const text = Buffer.from(body!).toString('utf8');
    const lines = [...text.matchAll(/^Produto (\d{6}) SINTETICO;(\d+),(\d\d)\r?$/gmu)];
    expect(new Set(lines.map((match) => match[1])).size).toBe(n);
    expect(lines).toHaveLength(n);
    expect(lines.reduce((sum, match) => sum + Number(match[2]! + match[3]!), 0)).toBe(n * 1_000);
    expect(text).not.toContain('DIVERGÊNCIA');
  }, 180_000);

  it('50.000 produtos em XLSX e PDF: prontos e completos', async () => {
    expect((await background('xlsx')).row).toMatchObject({ status: 'pronto', rowCount: 50_000 });
    const pdf = await background('pdf');
    expect(pdf.row).toMatchObject({ status: 'pronto', rowCount: 50_000 });
    const { text } = await extractText(new Uint8Array(pdf.body!), { mergePages: true });
    expect(new Set(text.match(/Produto\s+\d{6}\s+SINTETICO/gu)).size).toBe(50_000);
  }, 240_000);

  it('50.001 produtos: falha com REPORT_EXPORT_TOO_LARGE, sem arquivo', async () => {
    await grow(50_001);
    const { row, body } = await background('csv');
    expect(row).toMatchObject({ status: 'falhou', errorCode: 'REPORT_EXPORT_TOO_LARGE', rowCount: null });
    expect(body).toBeUndefined();
  }, 180_000);
});