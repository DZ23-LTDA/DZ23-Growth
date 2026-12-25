import { createHash, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { extractText } from 'unpdf';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { CompanySettingsRepository } from '../api/src/companies/settings/company-settings.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor } from '../api/src/reports/engine/index.js';
import { postgresExportCompanyName, postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { postgresDefinitionsRepository, postgresViewsRepository } from '../api/src/reports/views/index.js';
import { WorkspaceModuleAccessService, WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ReportExportStorage } from '../api/src/reports/export/export.service.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * JUNCAO-W6 (F6 onda 6): as funções da antiga página de Relatórios (R-F6-33) PELA ROTA HTTP do app montado, num banco novo, como dz23_app com
 * RLS forçado. Ao contrário da prova da W5, o módulo ligado é conferido pelo serviço REAL (`WorkspaceModuleAccessService` sobre o Postgres): com
 * o serviço em memória, o 500 que o dono recebia no resumo, no construtor e na saúde do cliente passava calado.
 * Empresa em Rio Branco, sem linha em `company_settings`, com uma venda do caixa às 23:30 dela. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;

const ZONE = 'America/Rio_Branco';
/** 22/12/2026 10:00 em Rio Branco. */
const NOW = new Date('2026-12-22T15:00:00.000Z');
/** 21/12/2026 23:30 em Rio Branco; em Brasília já é 22/12, 01:30. */
const LATE = '2026-12-22T04:30:00.000Z';
const profile = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const ACCESS = {
  dono: profile([], true),
  leitora: profile([{ resource: 'reports', actions: ['view', 'create', 'edit', 'delete'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }]),
};
type Who = keyof typeof ACCESS;
const PERIOD = 'preset=personalizado&from=2026-12-01&to=2026-12-22';
/** Relatório da FIX-L1 → colunas que a tela antiga tinha e um texto do cenário que tem de sair no arquivo. */
const LISTS = [
  ['resumo_operacional', ['Área', 'Indicador', 'Valor'], 'Faturas no período'],
  ['contas_do_periodo', ['Cliente', 'Descrição', 'Valor', 'Status', 'Vencimento'], 'Mensalidade SINTETICO'],
  ['oportunidades', ['Contato', 'Valor', 'Etapa', 'Situação'], 'Obra SINTETICO'],
  ['tarefas', ['Título', 'Responsável', 'Prioridade', 'Status', 'Prazo'], 'Ligar SINTETICO'],
  ['catalogo_itens', ['SKU', 'Nome', 'Unidade', 'Preço', 'Ativo', 'Tipo'], 'Farinha SINTETICO'],
  ['atendimentos', ['Cliente', 'Canal', 'Status', 'SLA estourado'], 'Contato SINTETICO'],
  ['vendas_do_caixa', ['Data', 'Itens', 'Total', 'Vendedor'], 'Operadora SINTETICO'],
] as const;

class MemoriaArmazenamento implements ReportExportStorage {
  readonly objects = new Map<string, Uint8Array>();
  async putObject(input: { key: string; body: Uint8Array }) { this.objects.set(input.key, input.body); }
  async deleteObject(key: string) { this.objects.delete(key); }
  async createSignedDownloadUrl(input: { key: string }) { return `https://armazenamento.sintetico.test/${input.key}`; }
}

describeWithDatabase('JUNCAO-W6: rotas HTTP da onda 6 no PostgreSQL, com a conferência real de módulos', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const users: Record<Who, string> = { dono: randomUUID(), leitora: randomUUID() };
  const tokens: Record<Who, string> = { dono: '', leitora: '' };
  let database: DatabaseService;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let A: EstoqueScope;

  const send = (who: Who, method: 'GET' | 'POST', url: string, payload?: object) => context.app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload ? { payload } : {}) });
  const get = (who: Who, url: string) => send(who, 'GET', url);
  async function insert(table: string, values: Record<string, unknown>): Promise<string> {
    const row = { id: randomUUID(), tenant_id: A.tenantId, company_id: A.companyId, ...values };
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.${table} (${Object.keys(row).map((name) => `"${name}"`).join(', ')}) VALUES (${Object.keys(row).map((_, index) => `$${index + 1}`).join(', ')})`, Object.values(row));
    return row.id;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    [A] = (await createTenantWithCompanies(admin, 'juncao-w6', 1)).scopes as [EstoqueScope];
    await admin.query('UPDATE public.companies SET timezone = $3 WHERE tenant_id = $1 AND id = $2', [A.tenantId, A.companyId, ZONE]);
    for (const [key, role] of [['dono', 'company_owner'], ['leitora', 'viewer']] as const) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `w6-${users[key]}@exemplo.test`, `${key} SINTETICO`]);
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')", [randomUUID(), A.tenantId, A.companyId, users[key], role]);
    }
    const by = { created_by: 'teste:w6', updated_by: 'teste:w6' };
    const at = '2026-12-10T15:00:00.000Z';
    const client = await insert('parties', { kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', owner_id: users.dono, created_at: at, updated_at: at, ...by });
    await createCatalogProduct(admin, A, { name: 'Farinha' });
    const pipeline = await insert('crm_pipelines', { name: 'Funil SINTETICO', created_by: 'teste:w6' });
    const stage = await insert('crm_stages', { pipeline_id: pipeline, name: 'Proposta SINTETICO', position: 0, kind: 'aberta', created_by: 'teste:w6' });
    await insert('crm_opportunities', { pipeline_id: pipeline, stage_id: stage, title: 'Obra SINTETICO', contact_name: 'Bia SINTETICO', value: '1500.00', owner_id: users.dono, status: 'aberta' });
    for (const [title, status, priority, dueAt] of [['Ligar SINTETICO', 'Pendente', 'Alta', '2026-12-20'], ['Enviar SINTETICO', 'Concluída', 'Baixa', '2026-12-21']]) {
      await insert('workspace_records', { resource: 'tasks', data: JSON.stringify({ title, status, priority, owner: 'Ana SINTETICO', ownerId: users.dono, dueAt }) });
    }
    const queue = await insert('inbox_queues', { name: 'Fila SINTETICO' });
    await insert('inbox_conversations', { queue_id: queue, channel: 'web_chat', customer_name: 'Contato SINTETICO', status: 'open', first_response_due_at: '2026-12-22T14:00:00.000Z' });

    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    await admin.query('BEGIN');
    await adminCompanyScope(admin, A, true);
    const base = [A.tenantId, A.companyId];
    const document = randomUUID();

    await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, total_cents, installments_count, owner_id, created_by, created_at)
      VALUES ($1, $2, $3, 'receber', $4, 'Mensalidade SINTETICO', '2026-12-10', 'manual', 15000, 1, $5, 'teste:w6', '2026-12-10T15:00:00Z')`, [document, ...base, client, users.dono]);
    await admin.query('INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, 15000, $5)', [...base, document, defaultCategoryId(A, 'servicos'), 'teste:w6']);
    await admin.query(`INSERT INTO public.fin_installments (tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by, created_at)
      VALUES ($1, $2, $3, 1, '2026-12-28', 15000, $4, 'teste:w6', '2026-12-10T15:00:00Z')`, [...base, document, users.dono]);
    await admin.query('COMMIT');

    const terminal = await insert('pos_terminals', { name: 'Caixa SINTETICO', code: 'W6-CX1', ...by });
    const shift = await insert('pos_cash_registers', { terminal_id: terminal, operator: 'Operadora SINTETICO', status: 'fechado', initial_amount: 0, initial_amount_cents: 0, opened_at: LATE, created_by: users.dono });
    const sale = await insert('pos_sales', { register_id: shift, terminal_id: terminal, discount: 0, subtotal: '25.50', total: '25.50', status: 'concluida', discount_cents: 0, subtotal_cents: 2550, total_cents: 2550, change_cents: 0, created_at: LATE });
    for (const [name, cents] of [['Café SINTETICO', 2000], ['Leite SINTETICO', 550]] as const) {
      await insert('pos_sale_items', { sale_id: sale, product_id: randomUUID(), name, quantity: 1, unit_price: (cents / 100).toFixed(2), unit_price_cents: cents, discount: 0, discount_cents: 0 });
    }

    const executor = postgresReportReadExecutor(database);
    const timeZoneOf = postgresCompanyTimeZone(database);
    const now = () => NOW;
    const stamp = '2026-12-01T00:00:00.000Z';
    context = await buildTestApp({}, {
      moduleAccess: new WorkspaceModuleAccessService(new WorkspaceRecordsRepository(database)),
      auditTrailRepository: new DrizzleAuditTrailRepository(database),
      usersFallbackData: { users: Object.entries(users).map(([key, id]) => ({ id, email: `${key}-w6@exemplo.test`, status: 'active' as const, profile: { displayName: `${key} SINTETICO` }, createdAt: stamp, updatedAt: stamp })) },
      companiesFallbackData: { companies: [{ id: A.companyId, tenantId: A.tenantId, slug: `w6-${A.companyId.slice(0, 8)}`, name: 'Empresa A SINTETICO', status: 'active', type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: {
        tenantMemberships: Object.values(users).map((actorId) => ({ actorId, tenantId: A.tenantId, role: 'operator' as const, status: 'active' as const })),
        companyMemberships: [
          { actorId: users.dono, tenantId: A.tenantId, companyId: A.companyId, role: 'company_owner' as const, status: 'active' as const },
          { actorId: users.leitora, tenantId: A.tenantId, companyId: A.companyId, role: 'viewer' as const, status: 'active' as const },
        ],
      },
      reportsLibrary: { executor, timeZoneOf, now },
      reportsOperationalSummary: { executor, timeZoneOf, now },
      reportsBuilder: { definitions: postgresDefinitionsRepository(database), views: postgresViewsRepository(database), executor, timeZoneOf, now, audit: new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' }) },
      reportsExports: { backend: postgresReportExportBackend(database), storage: new MemoriaArmazenamento(), executor, companyName: postgresExportCompanyName, timeZoneOf, now },
      customerHealth: { executor, timeZoneOf, now },
    });
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => (request.actor?.id === users.dono ? ACCESS.dono : ACCESS.leitora));
    const issued = Math.floor(Date.now() / 1_000);
    for (const key of ['dono', 'leitora'] as const) {
      const role = key === 'dono' ? 'manager' : 'viewer';
      tokens[key] = await new SignJWT({ tenantId: A.tenantId, role, allowedRoles: [role], allowedCompanyIds: [{ tenantId: A.tenantId, companyId: A.companyId }] } satisfies Partial<JwtClaimsPayload>)
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(users[key]).setIssuedAt(issued).setExpirationTime(issued + 3_600)
        .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    }
  }, 240_000);

  // Sem limpeza linha a linha: as trilhas são só-inserção e o banco da integração é descartável.
  afterAll(async () => {
    vi.restoreAllMocks();
    await context?.close().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it.each(LISTS)('%s: a lista abre, e o CSV e o PDF do "Imprimir" trazem as colunas e a linha do cenário', async (key, columns, text) => {
    const list = await get('dono', `/api/reports/library/${key}?${PERIOD}&page=1&pageSize=50`);
    expect(list.statusCode, list.body.slice(0, 400)).toBe(200);
    const { report } = list.json().data;
    expect(report.rows.length).toBeGreaterThan(0);
    expect(report.columns.map((column: { label: string }) => column.label)).toEqual(expect.arrayContaining([...columns]));
    for (const line of report.reconciliation) expect(line.differenceCents, line.label).toBe(0);
    for (const format of ['csv', 'pdf'] as const) {
      const file = await get('dono', `/api/reports/library/${key}/export?format=${format}&${PERIOD}`);
      expect(file.statusCode, file.body.slice(0, 400)).toBe(200);
      expect(file.headers['x-dz23-export-sha256']).toBe(createHash('sha256').update(file.rawPayload).digest('hex'));
      const content = format === 'csv' ? file.rawPayload.toString('utf8') : (await extractText(new Uint8Array(file.rawPayload), { mergePages: true })).text.replace(/\s+/gu, ' ');
      expect(content, format).toContain(text);
      if (format === 'csv') expect(content.split('\r\n')[1]!.split(';')).toEqual(expect.arrayContaining([...columns]));
    }
  });

  it('venda do caixa às 23:30 de Rio Branco: "Itens" = 2, no dia 21 (em Brasília já era 22)', async () => {
    const day = async (date: string) => (await get('dono', `/api/reports/library/vendas_do_caixa?preset=personalizado&from=${date}&to=${date}&page=1&pageSize=8`)).json().data.report;
    expect((await day('2026-12-21')).rows).toEqual([expect.objectContaining({ data: '2026-12-21', itens: 2, totalCents: 2_550, vendedor: 'Operadora SINTETICO' })]);
    expect((await day('2026-12-22')).rows).toEqual([]);
  });

  it('resumo operacional para o dono: 30 e 90 dias, último ano e todo o período, com Faturas e os três números de Tarefas', async () => {
    for (const [preset, from] of [['ultimos_30_dias', '2026-11-23'], ['ultimos_90_dias', '2026-09-24'], ['ultimo_ano', '2025-12-23'], ['todo_o_periodo', '2026-12-10']]) {
      const response = await get('dono', `/api/reports/indicators/operational-summary?preset=${preset}`);
      expect(response.statusCode, `${preset} ${response.body.slice(0, 300)}`).toBe(200);
      const { summary } = response.json().data;
      expect([summary.period, summary.timeZone], preset).toEqual([{ from, to: '2026-12-22' }, ZONE]);
      expect(summary.blocks.financeiro).toMatchObject({ periodTitlesCount: 1, openCents: 15_000 });
      expect(summary.blocks.tarefas).toMatchObject({ totalCount: 2, doneCount: 1, highPriorityCount: 1 });
      expect(summary.blocks.caixa).toMatchObject({ salesCents: 2_550, salesCount: 1 });
      expect(summary.blocks.conversas).toMatchObject({ totalCount: 1, overdueCount: 1 });
    }
  });

  it('construtor e saúde do cliente também respondem ao dono; módulo desligado some de todos', async () => {
    const datasets = async () => (await get('dono', '/api/reports/datasets')).json().data.items.map((item: { key: string }) => item.key);
    expect(await datasets()).toEqual(['vendas_itens', 'titulos_financeiros', 'movimentos_estoque', 'compras_recebimentos', 'contratos']);
    expect((await get('dono', '/api/reports/indicators/customer-health')).json().data.customerHealth.items).toHaveLength(1);
    const off = [];
    for (const moduleId of ['contracts', 'pos']) off.push(await insert('workspace_records', { resource: 'modules', data: JSON.stringify({ recordType: 'module_state', moduleId, enabled: false }) }));
    expect(await datasets()).not.toContain('contratos');
    expect((await get('dono', `/api/reports/library/vendas_do_caixa?${PERIOD}`)).statusCode).toBe(404);
    expect((await get('dono', '/api/reports/indicators/operational-summary')).json().data.summary.blocks).not.toHaveProperty('caixa');
    await adminCompanyScope(admin, A);
    await admin.query('DELETE FROM public.workspace_records WHERE id = ANY($1::uuid[])', [off]);
  });

  it('capabilities lidas do Postgres: o dono grava; quem tem tudo no perfil mas papel só de leitura não vê botão nenhum', async () => {
    const definition = { dataset: 'titulos_financeiros', measures: ['valor_parcelas'], period: { preset: 'mes_atual' } };
    const created = await send('dono', 'POST', '/api/reports/definitions', { name: 'Parcelas SINTETICO', definition });
    expect(created.statusCode, created.body).toBe(201);
    const { id, capabilities } = created.json().data.definition;
    expect(capabilities).toEqual({ open: true, edit: true, archive: true, share: true });
    const receber = await send('dono', 'POST', '/api/reports/definitions', { name: 'A receber SINTETICO', definition: { ...definition, filters: [{ key: 'direcao', op: 'igual', value: 'receber' }] } });
    expect(receber.statusCode, receber.body).toBe(201);
    const receberId = receber.json().data.definition.id;
    for (const shared of [id, receberId]) {
      const { previewHash } = (await send('dono', 'POST', `/api/reports/definitions/${shared}/share/preview`, {})).json().data;
      expect((await send('dono', 'POST', `/api/reports/definitions/${shared}/share`, { previewHash })).statusCode).toBe(200);
    }
    const list = (await get('leitora', '/api/reports/definitions')).json().data;
    expect(list.capabilities).toEqual({ create: false, saveView: false });
    // J2-D25: ela só vê contas a receber. O que junta receber e pagar não abre para ela; o só de receber abre. A lista diz o que a rota faz.
    const byId = new Map<string, unknown>(list.items.map((item: { id: string; capabilities: unknown }) => [item.id, item.capabilities]));
    for (const [shared, open] of [[id, false], [receberId, true]] as const) {
      expect(byId.get(shared)).toEqual({ open, edit: false, archive: false, share: false });
      expect((await get('leitora', `/api/reports/definitions/${shared}/run?page=1&pageSize=50`)).statusCode).toBe(open ? 200 : 403);
    }
    expect((await send('leitora', 'POST', '/api/reports/definitions', { name: 'X SINTETICO', definition })).statusCode).toBe(403);
  });

  it('empresa sem linha em company_settings: o servidor devolve o fuso dela mesmo assim', async () => {
    await adminCompanyScope(admin, A);
    expect((await admin.query('SELECT 1 FROM public.company_settings WHERE company_id = $1', [A.companyId])).rows).toEqual([]);
    const scope = { tenantId: A.tenantId, companyId: A.companyId };
    expect(await new CompanySettingsRepository(database).get(scope)).toEqual({ ...scope, businessTimezone: ZONE });
  });
});