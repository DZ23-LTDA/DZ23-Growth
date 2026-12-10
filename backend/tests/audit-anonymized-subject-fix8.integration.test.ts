import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerPartiesRoutes } from '../api/src/plugins/parties.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX8 no Postgres real (banco descartável dz23_f2_fix8, como dz23_app): a pessoa é cadastrada e
 * alterada pela API (eventos `party.create`/`party.update` de verdade na trilha), tem venda,
 * oportunidade e título com eventos na trilha, e é anonimizada pelo fluxo da H3
 * (`PrivacySubjectsService.anonymize`). Depois disso:
 *   - `GET /api/audit`, o histórico da pessoa e o CSV não devolvem nome, nome fantasia, documento nem
 *     o resumo antigo de nenhum desses eventos (venda/oportunidade/título achados pelo registro);
 *   - a outra pessoa e o evento da própria anonimização continuam legíveis;
 *   - a linha da trilha no banco NÃO muda (imutável: a redação é só na leitura);
 *   - a guarda legal (`privacy_retention_records`) não aparece.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const ANON = '[anonimizado LGPD]';
const tenantId = `tenant-fix8-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const owner = { id: 'user-fix8-dono', tenantRole: 'tenant_owner', companyRole: 'company_owner' };
const MARIA_CPF = '52998224725';
const ITEM = randomUUID();
const PIPELINE = randomUUID();
const STAGE = randomUUID();
const OPPORTUNITY = randomUUID();
const RECEIVABLE = randomUUID();
// F3-H1: a cópia do título no razão (C3: mesma id de parcela) — a LGPD do titular agora lê só o razão.
const RECEIVABLE_DOC = randomUUID();
const FIN_CATEGORY = randomUUID();
const FIN_ACCOUNT = randomUUID();
// F3-H1 (junção no integrador): evento da baixa cujo resumo leva a descrição do título da pessoa.
const SETTLEMENT = randomUUID();
const FIN_TABLES = ['fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents'] as const;

describeWithDatabase('F2-FIX8: trilha de pessoa anonimizada no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let config: ConfigService;
  let database: DatabaseService;
  let app: FastifyInstance;
  let maria = '';
  let outra = '';
  let saleId = '';

  const insertAudit = (action: string, resource: string, recordId: string, summary: string, changes: Record<string, [unknown, unknown]> | null = null) =>
    database.withTenantScope(scopeA, async (tx) => {
      await tx.execute(sql`
        INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
        VALUES (${tenantId}, ${companyA}, ${owner.id}, 'user', ${action}, ${resource}, ${recordId}, ${summary}, ${changes === null ? null : JSON.stringify(changes)}::jsonb)
      `);
    });

  const privacyContext: PrivacyContext = {
    scope: scopeA,
    actorId: owner.id,
    authorizeParty: () => undefined,
    audit: async (event, transaction) => {
      await (transaction as DatabaseTransaction).execute(sql`
        INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
        VALUES (${tenantId}, ${companyA}, ${owner.id}, 'user', ${event.action}, ${event.resource}, ${event.recordId ?? null}, ${event.summary},
                ${JSON.stringify({ partyId: [null, (event.after as { partyId?: string } | undefined)?.partyId ?? null] })}::jsonb)
      `);
    },
  };

  async function get(url: string) {
    const response = await app.inject({ method: 'GET', url });
    return { status: response.statusCode, text: response.body };
  }

  async function send(method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown>) {
    const response = await app.inject({ method, url, payload });
    expect(response.statusCode, response.body).toBeLessThan(300);
    return (response.json() as { data: { id: string } }).data;
  }

  beforeAll(async () => {
    await admin.connect();
    // Dentro do beforeAll: sem as URLs a suíte é pulada e o ambiente nem é lido.
    config = ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_STATEMENT_TIMEOUT: '10000' }));
    database = new DatabaseService(config);
    const access = new InMemoryAccessRepository();
    const presets = access.seedPresets(scopeA);
    access.addMember(scopeA, { userId: owner.id, companyRole: owner.companyRole, tenantRole: owner.tenantRole, accessProfileId: presets.dono });

    app = Fastify();
    app.decorateRequest('authenticated', false);
    app.decorateRequest('actor', undefined);
    app.decorateRequest('membershipContext', undefined);
    app.decorateRequest('authContext', undefined);
    app.decorate('database', database);
    app.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
    app.decorate('access', new AccessService(access));
    app.decorate('config', config);
    app.addHook('onRequest', async (request) => {
      request.authenticated = true;
      request.actor = { id: owner.id, role: 'tenant_owner', tenantId, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: owner.id, tenantId, companyId: companyA,
        tenantMembership: { tenantId, actorId: owner.id, role: owner.tenantRole, status: 'active' },
        companyMembership: { tenantId, companyId: companyA, actorId: owner.id, role: owner.companyRole, status: 'active' },
        tenantRole: owner.tenantRole, companyRole: owner.companyRole, status: 'active',
        allowedCompanyIds: [companyA], allowedBusinessUnitIds: [], roles: [owner.tenantRole, owner.companyRole],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(app);
    // Padrões de produção: trilha no Postgres e resolução da pessoa anonimizada pelo banco.
    await registerAuditTrailRoutes(app, config);
    await registerPartiesRoutes(app);
    await app.ready();

    // Pessoa cadastrada e alterada pela API: eventos reais na trilha.
    maria = (await send('POST', '/api/parties', {
      idempotencyKey: `chave-fix8-${randomUUID()}`, kind: 'pf', roles: ['customer'], name: 'Maria Titular Souza',
      tradeName: 'Ateliê da Maria', document: MARIA_CPF, email: 'maria@exemplo.test', tags: ['vip'],
    })).id;
    await send('PATCH', `/api/parties/${maria}`, { name: 'Maria Titular Souza Lima', tradeName: 'Ateliê Maria Lima' });
    outra = (await send('POST', '/api/parties', {
      idempotencyKey: `chave-fix8-${randomUUID()}`, kind: 'pf', roles: ['customer'], name: 'Outra Pessoa Lima',
    })).id;

    // Venda, oportunidade e título da pessoa, com os eventos como os serviços gravam (o resumo leva o nome).
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, 'dono')`,
      [ITEM, tenantId, companyA, `SKU-FIX8-${randomUUID()}`]);
    const draft = {
      kind: 'venda', number: 1, partyId: maria, issueDate: '2025-05-10', ownerId: owner.id,
      items: [{ itemId: ITEM, description: 'Serviço', quantity: '1', unitPriceCents: 100000 }],
      discount: { type: 'valor', value: 0 }, freightCents: 0,
      installments: [{ number: 1, dueDate: '2025-06-10', amountCents: 100000, method: 'pix' }],
    } as SalesDocumentDraft;
    const sales = new DrizzleSalesRepository(database);
    saleId = (await database.withTenantScope(scopeA, (tx) => sales.create(tx, scopeA, draft, owner.id))).id;
    await insertAudit('sales.order.invoice', 'sales_documents', saleId, 'Venda nº 1 confirmada para Maria Titular Souza Lima', { status: [null, 'confirmada'] });
    await admin.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, is_default) VALUES ($1, $2, $3, 'Funil FIX8', true)`, [PIPELINE, tenantId, companyA]);
    await admin.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, kind) VALUES ($1, $2, $3, $4, 'Contato', 'aberta')`, [STAGE, tenantId, companyA, PIPELINE]);
    await admin.query(`INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, party_id, contact_name, title, owner_id)
      VALUES ($1, $2, $3, $4, $5, $6, 'Maria Titular Souza', 'Proposta para Maria Titular Souza', $7)`, [OPPORTUNITY, tenantId, companyA, PIPELINE, STAGE, maria, owner.id]);
    await insertAudit('crm.opportunity.update', 'crm_opportunities', OPPORTUNITY, 'Oportunidade "Proposta para Maria Titular Souza" alterada', { title: ['Proposta', 'Proposta para Maria Titular Souza'] });
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`,
      [RECEIVABLE, tenantId, companyA, JSON.stringify({ direction: 'receber', customer: 'Maria Titular Souza', partyId: maria, description: 'Venda nº 1 · Maria Titular Souza', amountCents: 100000, dueAt: '2025-06-10T12:00:00.000Z', status: 'paga', saleId }), owner.id]);
    await insertAudit('record.update', 'finance', RECEIVABLE, 'Alterou a conta a receber: Venda nº 1 · Maria Titular Souza', { status: ['aberta', 'paga'] });
    // F3-H1: o mesmo título copiado para o razão como a C3 faz (documento + parcela com o id antigo, já paga).
    await admin.query('BEGIN');
    try {
      await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, $3, 'Vendas', 'receita', 'receita_bruta', $4)`,
        [FIN_CATEGORY, tenantId, companyA, owner.id]);
      await admin.query(`INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_date, created_by) VALUES ($1, $2, $3, 'Banco FIX8', 'corrente', '2025-01-01', $4)`,
        [FIN_ACCOUNT, tenantId, companyA, owner.id]);
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, total_cents, installments_count, owner_id, created_by)
        VALUES ($1, $2, $3, 'receber', $4, 'Venda nº 1 · Maria Titular Souza', '2025-05-10', 'migracao', 100000, 1, $5, $5)`, [RECEIVABLE_DOC, tenantId, companyA, maria, owner.id]);
      await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, 100000, $5)`,
        [tenantId, companyA, RECEIVABLE_DOC, FIN_CATEGORY, owner.id]);
      await admin.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
        VALUES ($1, $2, $3, $4, 1, '2025-06-10', 100000, $5, $5)`, [RECEIVABLE, tenantId, companyA, RECEIVABLE_DOC, owner.id]);
      await admin.query(`INSERT INTO public.fin_settlements (id, tenant_id, company_id, installment_id, kind, paid_on, bank_account_id, principal_cents, total_cents, method, source, source_ref, created_by)
        VALUES ($7, $1, $2, $3, 'baixa', '2025-06-10', $4, 100000, 100000, 'pix', 'migracao', $6, $5)`, [tenantId, companyA, RECEIVABLE, FIN_ACCOUNT, owner.id, RECEIVABLE, SETTLEMENT]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    // F3-H1: a baixa grava a descrição do título no resumo (ledger.service): chega à pessoa pela parcela → documento.
    await insertAudit('finance.settlement.create', 'fin_settlements', SETTLEMENT, 'Baixa da parcela 1: Venda nº 1 · Maria Titular Souza', { totalCents: [null, 100000] });
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await admin.query('DELETE FROM public.privacy_retention_records WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.privacy_subject_requests WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.crm_opportunities WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.crm_stages WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.crm_pipelines WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query("DELETE FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId]).catch(() => undefined);
    // F3-H1: o razão (baixa só-inserção): só a limpeza do teste, como dono, desliga os gatilhos na própria transação.
    await admin.query('BEGIN');
    try {
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of FIN_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of FIN_TABLES) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of FIN_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    for (const table of ['fin_bank_accounts', 'fin_categories']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    await deleteSalesDocumentsOfTenant(admin, tenantId).catch(() => undefined);
    for (const table of ['catalog_items', 'party_contacts', 'party_addresses', 'parties']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('antes: a trilha mostra o nome (controle); depois da anonimização pela H3, nenhuma leitura devolve dado pessoal', async () => {
    const before = await get('/api/audit');
    expect(before.status, before.text).toBe(200);
    expect(before.text).toContain('Maria Titular Souza');

    const service = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-10T12:00:00.000Z'));
    const { request } = await service.open(privacyContext, { requesterName: 'Maria Titular Souza', channel: 'email', type: 'anonimizacao', partyId: maria });
    const result = await service.anonymize(privacyContext, maria, { requestId: request.id, confirm: true });
    expect(result.party.name).toBe(`Titular anonimizado ${request.protocol}`);
    // A guarda legal existe (venda + título, agora pelo razão: fonte fin_document) — e não pode aparecer na trilha.
    expect((await admin.query('SELECT count(*)::int AS n FROM public.privacy_retention_records WHERE party_id = $1', [maria])).rows[0]).toEqual({ n: 2 });

    const personal = /Maria Titular|Ateliê|52998224725|529\.982|maria@exemplo/u;
    const list = await get('/api/audit');
    expect(list.status, list.text).toBe(200);
    expect(list.text).not.toMatch(personal);
    expect(list.text).toContain(ANON);
    expect(list.text).toContain('Outra Pessoa Lima');
    expect(list.text).toContain(`Titular anonimizado pelo pedido ${request.protocol}`);
    const items = (JSON.parse(list.text) as { data: { items: Array<{ action: string; resource: string; recordId: string | null; summary: string; changes: Record<string, [unknown, unknown]> | null }> } }).data.items;
    for (const [resource, recordId] of [['sales_documents', saleId], ['crm_opportunities', OPPORTUNITY], ['finance', RECEIVABLE], ['fin_settlements', SETTLEMENT]] as const) {
      const found = items.find((item) => item.resource === resource && item.recordId === recordId);
      expect(found?.summary, resource).toContain(ANON);
    }
    const created = items.find((item) => item.action === 'party.create' && item.recordId === maria)!;
    expect(created.changes).toMatchObject({ name: [null, ANON], tradeName: [null, ANON], roles: [null, ['customer']] });

    const history = await get(`/api/audit/records/parties/${maria}`);
    expect(history.status, history.text).toBe(200);
    expect((JSON.parse(history.text) as { data: { items: unknown[] } }).data.items.length).toBeGreaterThanOrEqual(2);
    expect(history.text).not.toMatch(personal);
    expect(history.text).toContain(ANON);

    const csv = await get('/api/audit/export.csv');
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).not.toMatch(personal);
    expect(csv.text).toContain(ANON);
    expect(csv.text).toContain('Outra Pessoa Lima');

    // Imutável: a linha gravada continua igual no banco; só a leitura mudou.
    const stored = (await admin.query(`SELECT summary FROM public.audit_trail WHERE tenant_id = $1 AND record_id = $2 AND action = 'party.create'`, [tenantId, maria])).rows;
    expect(stored).toEqual([{ summary: 'Cadastro criado (cliente): Maria Titular Souza' }]);
    // A outra pessoa: histórico intacto.
    const other = await get(`/api/audit/records/parties/${outra}`);
    expect(other.text).toContain('Outra Pessoa Lima');
    expect(other.text).not.toContain(ANON);
  });
});
