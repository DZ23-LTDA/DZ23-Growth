import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { extractText } from 'unpdf';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor } from '../api/src/reports/engine/index.js';
import { postgresExportCompanyName, postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { postgresReportScheduleBackend } from '../api/src/reports/schedules/schedule.repository.js';
import { postgresDefinitionsRepository, postgresViewsRepository } from '../api/src/reports/views/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { ReportExportStorage } from '../api/src/reports/export/export.service.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * JUNCAO-W5 (F6 onda 5): prova PELA ROTA HTTP do app montado (`buildApp` com as junções da E1, E2, I2 e C7), num banco novo com
 * todas as migrações, lendo como dz23_app com RLS forçado. A biblioteca é a real (`REPORTS_LIBRARY`) e o "agora" é fixo.
 *   1. movimentações de estoque em CSV, XLSX e PDF: SHA-256 igual ao da linha, nome da empresa do banco no PDF (E2, C7);
 *   2. com o produto em contagem cega, quem está contando não recebe a quantidade nem soma que a revele, em nenhum formato (C7);
 *   3. download: o 302 e o `modo=link` dão o mesmo acesso e a mesma trilha; a lista informa o fuso da empresa (JUNCAO-W5);
 *   4. saúde do cliente: 200 para o dono com a conta feita à mão, 403 para quem não vê clientes (I2);
 *   5. envio agendado criado, autorizado com a prévia e listado; quem não autoriza recebe 403; prévia velha, 409 (E1).
 * O armazenamento é em memória (o CI não tem MinIO); a prova com MinIO, worker e e-mail está na evidência da JUNCAO-W5. SINTETICO.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;

const NOW = new Date('2026-12-21T15:00:00.000Z');
const PERIODO = 'preset=personalizado&from=2026-12-01&to=2026-12-21';
const LIB = '/api/reports/library/movimentacoes_estoque';
const EXPORTS = '/api/reports/exports';
const SCHEDULES = '/api/reports/schedules';
const OCULTO = 'Oculto (contagem cega)';
const profile = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const DONO = profile([], true);
/** Conta o estoque e cria os próprios envios: vê estoque, custo e relatórios, mas não aprova inventário nem autoriza envio. */
const ESTOQUISTA = profile([
  { resource: 'inventory', actions: ['view', 'edit'], ownOnly: false }, { resource: 'purchases', actions: ['view'], ownOnly: false },
  { resource: 'reports', actions: ['view', 'create', 'edit'], ownOnly: true },
]);
const sha = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');

/** O texto de todas as partes do XLSX (cabeçalho local do ZIP: 30 bytes, nome, extra e o conteúdo comprimido). */
function xlsxText(zip: Buffer): string {
  const parts: string[] = [];
  for (let at = 0; zip.readUInt32LE(at) === 0x04034b50;) {
    const size = zip.readUInt32LE(at + 18);
    const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
    const raw = zip.subarray(start, start + size);
    parts.push((zip.readUInt16LE(at + 8) === 8 ? inflateRawSync(raw) : raw).toString('utf8'));
    at = start + size;
  }
  return parts.join('\n');
}
const FORMATS = {
  csv: { type: 'text/csv; charset=utf-8', text: async (body: Buffer) => body.toString('utf8'), number: '87,654' },
  xlsx: { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', text: async (body: Buffer) => xlsxText(body), number: '87.654' },
  pdf: { type: 'application/pdf', text: async (body: Buffer) => (await extractText(new Uint8Array(body), { mergePages: true })).text.replace(/\s+/gu, ' '), number: '87,654' },
} as const;
type Format = keyof typeof FORMATS;
/** A quantidade escondida (87,654), o valor dela e toda soma ou diferença do cenário de que ela sairia. */
const REVELAM = ['87,654', '87.654', '87654', '85,654', '85.654', '85654', '89,654', '89.654', '432,19', '432.19', '43219', '429,19', '429.19', '42919'];

class MemoriaArmazenamento implements ReportExportStorage {
  readonly objects = new Map<string, Uint8Array>();
  async putObject(input: { key: string; body: Uint8Array }) { this.objects.set(input.key, input.body); }
  async deleteObject(key: string) { this.objects.delete(key); }
  async createSignedDownloadUrl(input: { key: string }) { return `https://armazenamento.sintetico.test/${input.key}`; }
}

describeWithDatabase('JUNCAO-W5: rotas HTTP da onda 5 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const storage = new MemoriaArmazenamento();
  const users = { dono: randomUUID(), estoquista: randomUUID() };
  const ids: Record<string, string> = {};
  let database: DatabaseService;
  let counts: InventoryCountService<LedgerSqlClient>;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let A: EstoqueScope;
  let B: EstoqueScope;
  const tokens: Record<keyof typeof users, string> = { dono: '', estoquista: '' };

  const send = (who: keyof typeof users, method: 'GET' | 'POST', url: string, payload?: object) => context.app.inject({
    method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload ? { payload } : {}),
  });
  const get = (who: keyof typeof users, url: string) => send(who, 'GET', url);
  const customer = async (scope: EstoqueScope, name: string): Promise<string> => {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_at, updated_at, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], $4, 'dono', '2026-12-11T15:00:00Z', '2026-12-11T15:00:00Z', 'teste:w5', 'teste:w5')`, [id, scope.tenantId, scope.companyId, `${name} SINTETICO`]);
    return id;
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    [A, B] = (await createTenantWithCompanies(admin, 'juncao-w5', 2)).scopes as [EstoqueScope, EstoqueScope];
    await admin.query("UPDATE public.companies SET timezone = 'America/Manaus' WHERE tenant_id = $1 AND id = $2", [A.tenantId, A.companyId]);
    for (const [key, role] of [['dono', 'company_owner'], ['estoquista', 'operator']] as const) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `w5-${users[key]}@exemplo.test`, `${key} SINTETICO`]);
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')", [randomUUID(), A.tenantId, A.companyId, users[key], role]);
    }

    // Estoque: entraram 87,654 de Farinha (R$ 432,19) e 10,000 de Açúcar; saíram 2,000 de Açúcar.
    const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
    ids.farinha = await createCatalogProduct(admin, A, { name: 'Farinha' });
    ids.acucar = await createCatalogProduct(admin, A, { name: 'Açúcar' });
    ids.main = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', null))).id;
    const origin = { kind: 'teste', id: randomUUID() };
    await database.withTenantScope(A, (tx) => ledger.post(tx, A, 'semeio-w5', [
      { kind: 'purchase_receipt', productId: ids.farinha!, locationId: ids.main!, lotId: null, qtyMilli: 87_654, valueCents: 43_219, origin, effectKey: `w5:${randomUUID()}`, reason: 'Compra de farinha SINTETICO' },
      { kind: 'purchase_receipt', productId: ids.acucar!, locationId: ids.main!, lotId: null, qtyMilli: 10_000, valueCents: 1_500, origin, effectKey: `w5:${randomUUID()}`, reason: 'Compra de açúcar SINTETICO' },
      { kind: 'sale_output', productId: ids.acucar!, locationId: ids.main!, lotId: null, qtyMilli: 2_000, origin, effectKey: `w5:${randomUUID()}`, reason: 'Venda de açúcar SINTETICO' },
    ]));
    await admin.query('BEGIN');
    await adminCompanyScope(admin, A, true);
    await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
    await admin.query("UPDATE public.inventory_stock_movements SET created_at = '2026-12-10T15:00:00Z' WHERE tenant_id = $1 AND company_id = $2", [A.tenantId, A.companyId]);
    await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
    await admin.query('COMMIT');
    ids.clienteA = await customer(A, 'Cliente da A');
    ids.clienteB = await customer(B, 'Cliente da B');

    const executor = postgresReportReadExecutor(database);
    const timeZoneOf = postgresCompanyTimeZone(database);
    const now = () => NOW;
    const stamp = '2026-12-01T00:00:00.000Z';
    context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      auditTrailRepository: new DrizzleAuditTrailRepository(database),
      usersFallbackData: { users: Object.entries(users).map(([key, id]) => ({ id, email: `${key}-w5@exemplo.test`, status: 'active' as const, profile: { displayName: `${key} SINTETICO` }, createdAt: stamp, updatedAt: stamp })) },
      companiesFallbackData: { companies: [{ id: A.companyId, tenantId: A.tenantId, slug: `w5-${A.companyId.slice(0, 8)}`, name: 'Empresa A SINTETICO', status: 'active', type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: {
        tenantMemberships: Object.values(users).map((actorId) => ({ actorId, tenantId: A.tenantId, role: 'operator' as const, status: 'active' as const })),
        companyMemberships: Object.values(users).map((actorId) => ({ actorId, tenantId: A.tenantId, companyId: A.companyId, role: actorId === users.dono ? 'company_owner' as const : 'manager' as const, status: 'active' as const })),
      },
      reportsLibrary: { executor, timeZoneOf, now },
      reportsBuilder: { definitions: postgresDefinitionsRepository(database), views: postgresViewsRepository(database), executor, timeZoneOf, now, audit: new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }) },
      reportsExports: { backend: postgresReportExportBackend(database), storage, executor, companyName: postgresExportCompanyName, timeZoneOf, now },
      reportsSchedules: { backend: postgresReportScheduleBackend(database), timeZoneOf, now },
      customerHealth: { executor, timeZoneOf, now },
    });
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => (request.actor?.id === users.dono ? DONO : ESTOQUISTA));
    const issued = Math.floor(Date.now() / 1_000);
    for (const key of ['dono', 'estoquista'] as const) {
      tokens[key] = await new SignJWT({ tenantId: A.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId: A.tenantId, companyId: A.companyId }] } satisfies Partial<JwtClaimsPayload>)
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(users[key]).setIssuedAt(issued).setExpirationTime(issued + 3_600)
        .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    }
  }, 240_000);

  // Sem limpeza linha a linha: razão, contagem e histórico de envios são só-inserção; o banco da integração é descartável.
  afterAll(async () => {
    vi.restoreAllMocks();
    await context?.close().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it.each(['csv', 'xlsx', 'pdf'] as Format[])('1. %s pela rota: arquivo do formato certo, com a quantidade, e SHA-256 igual ao da linha e ao do objeto guardado', async (format) => {
    const response = await get('dono', `${LIB}/export?format=${format}&${PERIODO}`);
    expect(response.statusCode, response.body.slice(0, 300)).toBe(200);
    expect(response.headers['content-type']).toBe(FORMATS[format].type);
    expect(String(response.headers['content-disposition'])).toContain(`relatorio-movimentacoes_estoque-2026-12-01-a-2026-12-21.${format}`);
    const id = String(response.headers['x-dz23-export-id']);
    const digest = sha(response.rawPayload);
    expect(response.headers['x-dz23-export-sha256']).toBe(digest);
    const row = (await admin.query('SELECT status, format, sha256, row_count, byte_size::int AS bytes, storage_key FROM public.report_exports WHERE tenant_id = $1 AND id = $2', [A.tenantId, id])).rows[0];
    expect(row).toMatchObject({ status: 'pronto', format, sha256: digest, row_count: 3, bytes: response.rawPayload.length });
    expect(sha(storage.objects.get(String(row.storage_key))!)).toBe(digest);
    const text = await FORMATS[format].text(response.rawPayload);
    expect(text).toContain(FORMATS[format].number);
    expect(text).not.toContain(OCULTO);
    if (format === 'pdf') expect(text).toContain('Empresa juncao-w5 1 SINTETICO');
  });

  it('2. em contagem cega, quem conta não recebe a quantidade em CSV, XLSX, PDF nem na tela; o dono recebe; cancelada, o número volta', async () => {
    const actor = (actorId: string) => ({ scope: A, actorId, audit: async () => undefined });
    const { count } = await counts.open(actor(users.estoquista), { blind: true, locationId: ids.main!, productIds: [ids.farinha!] }, `contagem-w5-${randomUUID()}`, TODA_A_EMPRESA);
    for (const format of ['csv', 'xlsx', 'pdf'] as Format[]) {
      const hidden = await get('estoquista', `${LIB}/export?format=${format}&${PERIODO}`);
      expect(hidden.statusCode, hidden.body.slice(0, 300)).toBe(200);
      const text = await FORMATS[format].text(hidden.rawPayload);
      expect(text, format).toContain(OCULTO);
      expect(text, format).toContain('Farinha SINTETICO');
      for (const number of REVELAM) expect(text, `${format}: ${number}`).not.toContain(number);
      expect(await FORMATS[format].text((await get('dono', `${LIB}/export?format=${format}&${PERIODO}`)).rawPayload), format).toContain(FORMATS[format].number);
    }
    const screen = await get('estoquista', `${LIB}?${PERIODO}`);
    expect(screen.statusCode, screen.body).toBe(200);
    const report = screen.json().data.report;
    expect(report.rows.find((row: { produtoId: string }) => row.produtoId === ids.farinha)).toMatchObject({ quantidade: null, contagemCega: true });
    expect(report.totals).toMatchObject({ movimentacoes_estoque_total: 3, movimentacoes_estoque_quantidade_entrou: null, movimentacoes_estoque_quantidade_saiu: null, movimentacoes_estoque_quantidade_variacao: null });
    for (const number of REVELAM) expect(JSON.stringify([report.rows, report.totals, report.reconciliation]), number).not.toContain(number);

    await counts.cancel(actor(users.dono), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
    expect(await FORMATS.csv.text((await get('estoquista', `${LIB}/export?format=csv&${PERIODO}`)).rawPayload)).toContain('87,654');
  });

  it('3. download: o 302 e o modo=link dão o mesmo link e a mesma trilha; colega recebe 404 nos dois; a lista diz o fuso da empresa', async () => {
    const id = String((await get('dono', `${LIB}/export?format=pdf&${PERIODO}`)).headers['x-dz23-export-id']);
    const redirect = await get('dono', `${EXPORTS}/${id}/download`);
    expect(redirect.statusCode).toBe(302);
    const link = await get('dono', `${EXPORTS}/${id}/download?modo=link`);
    expect(link.statusCode, link.body).toBe(200);
    expect(link.json().data).toEqual({ url: redirect.headers.location, expiresInSeconds: 300, expiresAt: '2026-12-21T15:05:00.000Z' });
    for (const url of [`${EXPORTS}/${id}/download`, `${EXPORTS}/${id}/download?modo=link`]) expect((await get('estoquista', url)).statusCode, url).toBe(404);
    const audited = await admin.query("SELECT actor_id, company_id, changes FROM public.audit_trail WHERE tenant_id = $1 AND action = 'reports.export.downloaded' AND record_id = $2", [A.tenantId, id]);
    expect(audited.rows).toHaveLength(2);
    expect(audited.rows[0]).toMatchObject({ actor_id: users.dono, company_id: A.companyId });
    expect(audited.rows[1]).toEqual(audited.rows[0]);
    expect(JSON.stringify(audited.rows)).not.toContain('armazenamento.sintetico.test');
    const list = (await get('dono', EXPORTS)).json().data;
    expect(list.timeZone).toBe('America/Manaus');
    expect(list.items.map((item: { id: string }) => item.id)).toContain(id);
  });

  it('4. saúde do cliente: o dono recebe a conta do servidor só da empresa dele; quem não vê clientes recebe 403', async () => {
    const url = '/api/reports/indicators/customer-health';
    const response = await get('dono', url);
    expect(response.statusCode, response.body).toBe(200);
    // Cadastro há 10 dias e nada mais: 50, 50, 50 e recência 85 → (50×30 + 50×30 + 50×20 + 85×20) ÷ 100 = 57.
    expect(response.body).not.toContain(ids.clienteB);
    const health = response.json().data.customerHealth;
    expect(health.items).toHaveLength(1);
    expect(health.items[0]).toMatchObject({ customerId: ids.clienteA, score: 57 });
    expect(health).toMatchObject({ estimate: true, timeZone: 'America/Manaus' });
    expect((await get('estoquista', url)).statusCode).toBe(403);
  });

  it('5. envio agendado: criado aguardando, autorizado só com a prévia atual e só por quem autoriza, e listado ativo com a próxima data', async () => {
    const body = {
      name: 'Movimentações da semana SINTETICO', source: { kind: 'biblioteca', reportKey: 'movimentacoes_estoque' }, format: 'pdf', filters: { preset: 'mes_atual' },
      frequency: 'semanal', weekday: 1, localTime: '08:00', recipients: [users.dono, users.estoquista], idempotencyKey: 'envio-w5-SINTETICO-0001',
    };
    const created = await send('estoquista', 'POST', SCHEDULES, body);
    expect(created.statusCode, created.body).toBe(201);
    const { schedule } = created.json().data;
    expect(schedule).toMatchObject({ status: 'aguardando_autorizacao', ownerId: users.estoquista, nextOccurrenceAt: null, timeZone: 'America/Manaus' });
    expect((await send('estoquista', 'POST', SCHEDULES, body)).json().data).toMatchObject({ replayed: true, schedule: { id: schedule.id } });

    for (const step of ['authorization/preview', 'authorize']) expect((await send('estoquista', 'POST', `${SCHEDULES}/${schedule.id}/${step}`, {})).statusCode, step).toBe(403);
    const preview = await send('dono', 'POST', `${SCHEDULES}/${schedule.id}/authorization/preview`, {});
    expect(preview.statusCode, preview.body).toBe(200);
    const stale = await send('dono', 'POST', `${SCHEDULES}/${schedule.id}/authorize`, { previewHash: 'f'.repeat(64) });
    expect([stale.statusCode, stale.json().error.code]).toEqual([409, 'REPORT_PREVIEW_STALE']);
    const authorized = await send('dono', 'POST', `${SCHEDULES}/${schedule.id}/authorize`, { previewHash: preview.json().data.previewHash });
    expect(authorized.statusCode, authorized.body).toBe(200);

    // 21/12 (segunda) às 11h em Manaus já passou das 8h: a próxima é 28/12 às 8h de Manaus = 12h UTC.
    const listed = (await get('dono', SCHEDULES)).json().data.items;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: schedule.id, status: 'ativo', authorizedBy: users.dono, nextOccurrenceAt: '2026-12-28T12:00:00.000Z' });
    expect((await get('dono', `${SCHEDULES}/${schedule.id}/deliveries`)).json().data.items).toEqual([]);
    const actions = await admin.query("SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND record_id = $2 ORDER BY occurred_at, action", [A.tenantId, schedule.id]);
    expect(actions.rows.map((row) => row.action)).toEqual(['reports.schedule.created', 'reports.schedule.authorized']);
  });
});
