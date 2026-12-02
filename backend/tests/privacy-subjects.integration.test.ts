import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';

/*
 * F2-H3 no Postgres real (banco descartável dz23_f2_h3, como dz23_app):
 *   - protocolo sequencial por empresa (B começa do 1), sem repetição com pedidos simultâneos; prazo
 *     de 15 dias conferido pelo banco; guarda do pedido (fechado é final; app não muda protocolo/prazo);
 *   - exportação só da pessoa pedida (endereços, venda, título, consulta de crédito, linhas de importação);
 *   - anonimizar com título em aberto: 409 e nada muda;
 *   - anonimizar: contatos/endereços apagados, nome trocado, some da busca (pessoa e venda), documento e
 *     nome guardados por venda/título com retention_until, consultas de crédito apagadas, linhas brutas
 *     de importação esvaziadas (pelo id e pelo documento), contato da oportunidade apagado — e nada da
 *     outra pessoa nem da empresa B muda;
 *   - falha da auditoria desfaz a anonimização inteira;
 *   - a função de limpeza recusa pessoa não anonimizada e empresa que não é a da transação.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-h3-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const MARIA = randomUUID();
const OUTRA = randomUUID();
const MARIA_B = randomUUID();
const ITEM_A = randomUUID();
const RECEIVABLE = randomUUID();
const OUTRA_RECEIVABLE = randomUUID();
const PIPELINE = randomUUID();
const STAGE = randomUUID();
const OPPORTUNITY = randomUUID();
const BATCH = randomUUID();
const MARIA_CPF = '52998224725';
const OUTRA_CPF = '11144477735';
const owner = 'user-h3-dono';

describeWithDatabase('F2-H3: LGPD do titular no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: PrivacySubjectsService<DatabaseTransaction>;
  let sales: DrizzleSalesRepository;
  let saleId = '';
  let failAudit = false;
  const events: AuditEvent[] = [];

  const context = (scope = scopeA): PrivacyContext => ({
    scope,
    actorId: owner,
    authorizeParty: () => undefined,
    audit: async (event, transaction) => {
      if (failAudit) throw new Error('trilha fora do ar');
      events.push(event);
      if (transaction) {
        await transaction.execute(sql`
          INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary)
          VALUES (${scope.tenantId}, ${scope.companyId}, ${owner}, 'user', ${event.action}, ${event.resource}, ${event.recordId ?? null}, ${event.summary})
        `);
      }
    },
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    service = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-10T12:00:00.000Z'));
    sales = new DrizzleSalesRepository(database);
    await cleanup();
    const party = (id: string, company: string, name: string, cpf: string) => admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value, email, phone, birth_date, notes, tags)
       VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, 'cpf', $6, 'titular@exemplo.test', '1133334444', '1990-05-01', 'observação pessoal', ARRAY['vip'])`,
      [id, tenantId, company, name, owner, cpf],
    );
    await party(MARIA, companyA, 'Maria Titular Souza', MARIA_CPF);
    await party(OUTRA, companyA, 'Outra Pessoa Lima', OUTRA_CPF);
    await party(MARIA_B, companyB, 'Maria Titular Souza', MARIA_CPF);
    for (const id of [MARIA, OUTRA, MARIA_B]) {
      const company = id === MARIA_B ? companyB : companyA;
      await admin.query(`INSERT INTO public.party_addresses (tenant_id, company_id, party_id, kind, street, number, city, state, created_by, updated_by)
        VALUES ($1, $2, $3, 'principal', $4, '10', 'Campinas', 'SP', $5, $5)`, [tenantId, company, id, id === OUTRA ? 'Avenida Secreta' : 'Rua das Flores', owner]);
      await admin.query(`INSERT INTO public.party_contacts (tenant_id, company_id, party_id, name, phone, created_by, updated_by)
        VALUES ($1, $2, $3, 'Pedro Parente', '11999990000', $4, $4)`, [tenantId, company, id, owner]);
    }
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, 'dono')`,
      [ITEM_A, tenantId, companyA, `SKU-H3-${randomUUID()}`]);
    const draft: SalesDocumentDraft = {
      kind: 'venda', number: 1, partyId: MARIA, issueDate: '2025-05-10', ownerId: owner,
      items: [{ itemId: ITEM_A, description: 'Serviço', quantity: '1', unitPriceCents: 100000 }],
      discount: { type: 'valor', value: 0 }, freightCents: 0,
      installments: [{ number: 1, dueDate: '2025-06-10', amountCents: 100000, method: 'pix' }],
    } as SalesDocumentDraft;
    saleId = (await database.withTenantScope(scopeA, (tx) => sales.create(tx, scopeA, draft, owner))).id;
    for (const [id, party, status] of [[RECEIVABLE, MARIA, 'aberta'], [OUTRA_RECEIVABLE, OUTRA, 'aberta']] as const) {
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`,
        [id, tenantId, companyA, JSON.stringify({ direction: 'receber', customer: 'Maria Titular Souza', partyId: party, description: 'Venda nº 1 · parcela 1/1', amount: 1000, amountCents: 100000, dueAt: '2025-06-10T12:00:00.000Z', status, origin: 'venda', saleId }), owner]);
    }
    for (const [party, company] of [[MARIA, companyA], [OUTRA, companyA], [MARIA_B, companyB]] as const) {
      await admin.query(`INSERT INTO public.credit_checks (id, tenant_id, company_id, party_id, provider, protocol, checked_at, score, risk_band, negative_count, negative_total, protest_count, protest_total, recommendation, requested_by, idempotency_key, created_by, updated_by)
        VALUES ($1, $2, $3, $4, 'simulador', 'proto-h3', now(), 830, 'baixo', 0, 0, 0, 0, 'aprovar', $5, $6, $5, $5)`, [randomUUID(), tenantId, company, party, owner, `chave-h3-${randomUUID()}`]);
    }
    await admin.query(`INSERT INTO public.data_import_batches (id, tenant_id, company_id, target, source, status, file_name, file_sha256, total, created_by)
      VALUES ($1, $2, $3, 'clientes', 'planilha', 'concluida', 'clientes.csv', $4, 4, $5)`, [BATCH, tenantId, companyA, 'a'.repeat(64), owner]);
    const row = (n: number, status: string, raw: string[], normalized: unknown, recordId: string | null) => admin.query(
      `INSERT INTO public.data_import_rows (tenant_id, company_id, batch_id, row_number, status, raw, normalized, record_id, errors, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9::jsonb, $10)`,
      [tenantId, companyA, BATCH, n, status, JSON.stringify(raw), normalized === null ? null : JSON.stringify(normalized), recordId, JSON.stringify(status === 'invalida' ? [{ column: 'email', message: 'e-mail inválido ("maria@")' }] : []), owner],
    );
    await row(2, 'criada', ['Maria Titular Souza', '529.982.247-25', 'maria@exemplo.test'], { name: 'Maria Titular Souza', document: { kind: 'cpf', value: MARIA_CPF } }, MARIA);
    await row(3, 'invalida', ['Maria T. Souza', '529.982.247-25', 'maria@'], null, null);
    await row(4, 'criada', ['Outra Pessoa Lima', '111.444.777-35', ''], { name: 'Outra Pessoa Lima', document: { kind: 'cpf', value: OUTRA_CPF } }, OUTRA);
    await row(5, 'invalida', ['Sem documento', '', 'x@'], null, null);
    await admin.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, is_default) VALUES ($1, $2, $3, 'Funil H3', true)`, [PIPELINE, tenantId, companyA]);
    await admin.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, kind) VALUES ($1, $2, $3, $4, 'Contato', 'aberta')`, [STAGE, tenantId, companyA, PIPELINE]);
    await admin.query(`INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, party_id, contact_name, title, owner_id, notes)
      VALUES ($1, $2, $3, $4, $5, $6, 'Maria Titular Souza', 'Proposta para Maria Titular Souza', $7, 'ligar à noite')`, [OPPORTUNITY, tenantId, companyA, PIPELINE, STAGE, MARIA, owner]);
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.privacy_retention_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.privacy_subject_requests WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.credit_checks WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.data_import_rows WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.data_import_batches WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.crm_opportunities WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.crm_stages WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.crm_pipelines WHERE tenant_id = $1', [tenantId]);
    await admin.query("DELETE FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    for (const table of ['catalog_items', 'party_contacts', 'party_addresses', 'parties']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
  }

  const asApp = <T>(scope: typeof scopeA, statement: ReturnType<typeof sql>) => database.withTenantScope(scope, async (tx) => (await tx.execute(statement)).rows as T[]);

  async function pgCode(work: Promise<unknown>): Promise<string | undefined> {
    try {
      await work;
      return undefined;
    } catch (error) {
      let current: unknown = error;
      for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
        const { code, message } = current as { code?: unknown; message?: unknown };
        if (typeof message === 'string' && /PRIVACY_[A-Z_]+/u.test(message)) return message.match(/PRIVACY_[A-Z_]+/u)![0];
        if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) return code;
        current = (current as { cause?: unknown }).cause;
      }
      return (error as Error).message;
    }
  }

  const open = (scope = scopeA, overrides: Record<string, unknown> = {}) => service.open(context(scope), {
    requesterName: 'Maria Titular Souza', channel: 'email', type: 'anonimizacao', ...overrides,
  });

  it('protocolo sequencial por empresa (B começa do 1), sem repetir com pedidos simultâneos; prazo de 15 dias pelo banco', async () => {
    const first = (await open(scopeA, { type: 'acesso', partyId: MARIA })).request;
    const parallel = await Promise.all(Array.from({ length: 5 }, () => open(scopeA, { type: 'acesso' })));
    const inB = (await open(scopeB, { type: 'acesso', partyId: MARIA_B })).request;
    expect(first.protocol).toBe('LGPD-2026-000001');
    const numbers = parallel.map((item) => item.request.protocol).sort();
    expect(numbers).toEqual(['LGPD-2026-000002', 'LGPD-2026-000003', 'LGPD-2026-000004', 'LGPD-2026-000005', 'LGPD-2026-000006']);
    expect(inB.protocol).toBe('LGPD-2026-000001');
    expect(first.dueAt).toBe('2026-12-25T12:00:00.000Z');
    // Prazo diferente de abertura + 15 dias: o banco recusa (mesmo para o dono).
    const forged = admin.query(`INSERT INTO public.privacy_subject_requests (tenant_id, company_id, protocol, requester_name, channel, type, opened_at, due_at, created_by, updated_by)
      VALUES ($1, $2, 'LGPD-2026-999999', 'x', 'email', 'acesso', now(), now() + interval '30 days', 'x', 'x')`, [tenantId, companyA]);
    expect(await pgCode(forged)).toBe('23514');
    // B não vê os pedidos da A.
    const seenByB = await asApp<{ n: number }>(scopeB, sql`SELECT count(*)::int AS n FROM public.privacy_subject_requests WHERE company_id = ${companyA}`);
    expect(seenByB[0]!.n).toBe(0);
  });

  it('guarda do pedido: app não muda protocolo nem prazo; fechado é final; transição para trás recusada', async () => {
    const { request } = await open(scopeA, { type: 'correcao', partyId: MARIA });
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_subject_requests SET due_at = now() WHERE id = ${request.id}::uuid`))).toBe('42501');
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_subject_requests SET status = 'em_andamento' WHERE id = ${request.id}::uuid`))).toBeUndefined();
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_subject_requests SET status = 'aberto' WHERE id = ${request.id}::uuid`))).toBe('PRIVACY_REQUEST_TRANSITION_INVALID');
    await service.close(context(), request.id, 'concluido', 'Cadastro corrigido.');
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_subject_requests SET response = 'outra' WHERE id = ${request.id}::uuid`))).toBe('PRIVACY_REQUEST_CLOSED');
    expect(await pgCode(asApp(scopeA, sql`DELETE FROM public.privacy_subject_requests WHERE id = ${request.id}::uuid`))).toBe('42501');
    await expect(service.close(context(), request.id, 'recusado', 'x')).rejects.toMatchObject({ code: 'PRIVACY_REQUEST_CLOSED', statusCode: 409 });
  });

  it('exportação: só a pessoa pedida, com endereços, venda, título, consulta de crédito (resumo) e linhas de importação', async () => {
    const exported = await service.exportPersonalData(context(), MARIA);
    expect(exported.subject).toMatchObject({ id: MARIA, name: 'Maria Titular Souza', document: { kind: 'cpf', value: MARIA_CPF }, email: 'titular@exemplo.test', birthDate: '1990-05-01' });
    expect(exported.addresses).toEqual([expect.objectContaining({ street: 'Rua das Flores', city: 'Campinas' })]);
    expect(exported.contacts).toEqual([expect.objectContaining({ name: 'Pedro Parente' })]);
    expect(exported.sales).toMatchObject({ count: 1, totalCents: 100000 });
    expect(exported.receivables).toMatchObject({ count: 1, openCount: 1, items: [expect.objectContaining({ id: RECEIVABLE, amountCents: 100000, dueDate: '2025-06-10' })] });
    expect(exported.creditChecks.count).toBe(1);
    expect(exported.opportunities).toEqual([expect.objectContaining({ id: OPPORTUNITY, contactName: 'Maria Titular Souza' })]);
    expect(exported.importRows.count).toBe(1);
    const text = JSON.stringify(exported);
    expect(text).not.toMatch(/Outra Pessoa|Avenida Secreta|11144477735/u);
    expect(text).not.toContain('proto-h3');
  });

  it('com título em aberto: 409 PARTY_HAS_OPEN_RECEIVABLES e nada muda', async () => {
    const { request } = await open(scopeA, { partyId: MARIA });
    await expect(service.anonymize(context(), MARIA, { requestId: request.id, confirm: true }))
      .rejects.toMatchObject({ code: 'PARTY_HAS_OPEN_RECEIVABLES', statusCode: 409 });
    const [party] = (await admin.query('SELECT name, anonymized_at FROM public.parties WHERE id = $1', [MARIA])).rows;
    expect(party).toEqual({ name: 'Maria Titular Souza', anonymized_at: null });
    expect((await admin.query('SELECT status FROM public.privacy_subject_requests WHERE id = $1', [request.id])).rows[0]).toEqual({ status: 'aberto' });
  });

  it('falha da auditoria desfaz a anonimização inteira', async () => {
    await admin.query(`UPDATE public.workspace_records SET data = data || '{"status":"paga"}'::jsonb WHERE id = $1`, [RECEIVABLE]);
    const { request } = await open(scopeA, { partyId: MARIA });
    failAudit = true;
    try {
      await expect(service.anonymize(context(), MARIA, { requestId: request.id, confirm: true })).rejects.toThrow('trilha fora do ar');
    } finally {
      failAudit = false;
    }
    expect((await admin.query('SELECT name, document_value FROM public.parties WHERE id = $1', [MARIA])).rows[0]).toEqual({ name: 'Maria Titular Souza', document_value: MARIA_CPF });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.credit_checks WHERE party_id = $1', [MARIA])).rows[0]).toEqual({ n: 1 });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.party_addresses WHERE party_id = $1', [MARIA])).rows[0]).toEqual({ n: 1 });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.privacy_retention_records WHERE party_id = $1', [MARIA])).rows[0]).toEqual({ n: 0 });
  });

  it('anonimiza: apaga contatos e endereços, troca o nome, some da busca, guarda documento e nome por venda/título com retention_until, limpa crédito, importação e funil — e só da pessoa pedida', async () => {
    const { request } = await open(scopeA, { partyId: MARIA });
    const result = await service.anonymize(context(), MARIA, { requestId: request.id, confirm: true });
    expect(result.party).toMatchObject({ id: MARIA, name: `Titular anonimizado ${request.protocol}`, retentionUntil: '2030-12-31' });
    expect(result.cleared).toMatchObject({ addresses: 1, contacts: 1, creditChecks: 1, importRows: 2, opportunities: 1 });
    expect(result.request).toMatchObject({ status: 'concluido', legalBasis: expect.stringMatching(/art\. 16, I/u) });

    const [party] = (await admin.query(`SELECT name, document_kind, document_value, email, phone, birth_date, notes, tags, anonymized_at IS NOT NULL AS anonymized,
      retention_until::text AS retention_until, active FROM public.parties WHERE id = $1`, [MARIA])).rows;
    expect(party).toEqual({ name: `Titular anonimizado ${request.protocol}`, document_kind: null, document_value: null, email: null, phone: null, birth_date: null, notes: null, tags: [], anonymized: true, retention_until: '2030-12-31', active: false });
    expect((await admin.query('SELECT (SELECT count(*) FROM public.party_addresses WHERE party_id = $1)::int AS a, (SELECT count(*) FROM public.party_contacts WHERE party_id = $1)::int AS c', [MARIA])).rows[0]).toEqual({ a: 0, c: 0 });

    // Busca (pessoa e venda) pelo nome antigo: nada, como dz23_app.
    const found = await asApp<{ parties: number; sales: number }>(scopeA, sql`
      SELECT (SELECT count(*) FROM public.parties WHERE id = ${MARIA}::uuid AND search_text LIKE '%' || dz23_private.search_normalize('Maria Titular') || '%')::int AS parties,
             (SELECT count(*) FROM public.sales_documents WHERE id = ${saleId}::uuid AND search_text LIKE '%' || dz23_private.search_normalize('Maria Titular') || '%')::int AS sales`);
    expect(found[0]).toEqual({ parties: 0, sales: 0 });

    // Guarda legal: a venda e o título continuam, com nome e documento só no registro de guarda.
    const retained = await asApp<{ source: string; source_id: string; retained_name: string; retained_document_value: string; retention_until: string }>(scopeA, sql`
      SELECT source, source_id, retained_name, retained_document_value, retention_until::text AS retention_until
        FROM public.privacy_retention_records WHERE party_id = ${MARIA}::uuid ORDER BY source, source_id`);
    expect(retained).toEqual([
      { source: 'receivable', source_id: RECEIVABLE, retained_name: 'Maria Titular Souza', retained_document_value: MARIA_CPF, retention_until: '2030-12-31' },
      { source: 'sales_document', source_id: saleId, retained_name: 'Maria Titular Souza', retained_document_value: MARIA_CPF, retention_until: '2030-12-31' },
    ]);
    expect((await admin.query('SELECT party_id::text, status FROM public.sales_documents WHERE id = $1', [saleId])).rows[0]).toEqual({ party_id: MARIA, status: 'confirmada' });
    expect((await admin.query(`SELECT data->>'customer' AS customer FROM public.workspace_records WHERE id = $1`, [RECEIVABLE])).rows[0]).toEqual({ customer: 'Maria Titular Souza' });

    // Crédito, importação e funil da pessoa limpos; os da outra pessoa e da empresa B intactos.
    const credit = (await admin.query('SELECT party_id::text AS party FROM public.credit_checks WHERE tenant_id = $1 ORDER BY company_id, party_id', [tenantId])).rows.map((row) => row.party).sort();
    expect(credit).toEqual([OUTRA, MARIA_B].sort());
    const rows = (await admin.query('SELECT row_number, raw, normalized, errors FROM public.data_import_rows WHERE batch_id = $1 ORDER BY row_number', [BATCH])).rows;
    expect(rows.map((item) => [item.row_number, item.raw.length, item.normalized === null, item.errors.length])).toEqual([[2, 0, true, 0], [3, 0, true, 0], [4, 3, false, 0], [5, 3, true, 1]]);
    expect((await admin.query('SELECT contact_name, notes, title FROM public.crm_opportunities WHERE id = $1', [OPPORTUNITY])).rows[0])
      .toEqual({ contact_name: null, notes: null, title: 'Oportunidade de titular anonimizado' });
    expect((await admin.query('SELECT name, document_value FROM public.parties WHERE id IN ($1, $2) ORDER BY company_id DESC, name', [OUTRA, MARIA_B])).rows.length).toBe(2);
    expect((await admin.query('SELECT name FROM public.parties WHERE id = $1', [MARIA_B])).rows[0]).toEqual({ name: 'Maria Titular Souza' });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.party_addresses WHERE party_id = $1', [OUTRA])).rows[0]).toEqual({ n: 1 });

    // Pedido concluído com a base legal e a trilha gravada na transação, sem dado pessoal.
    const audit = (await admin.query("SELECT summary FROM public.audit_trail WHERE tenant_id = $1 AND action = 'privacy.subject.anonymize'", [tenantId])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].summary).not.toMatch(/Maria|52998224725/u);

    // Repetir: o pedido já está fechado; a pessoa não anonimiza duas vezes.
    await expect(service.anonymize(context(), MARIA, { requestId: request.id, confirm: true })).rejects.toMatchObject({ code: 'PRIVACY_REQUEST_CLOSED' });
    const second = await open(scopeA, { partyId: MARIA, type: 'eliminacao' });
    await expect(service.anonymize(context(), MARIA, { requestId: second.request.id, confirm: true })).rejects.toMatchObject({ code: 'PARTY_ALREADY_ANONYMIZED' });
    // B não vê a guarda da A.
    expect((await asApp<{ n: number }>(scopeB, sql`SELECT count(*)::int AS n FROM public.privacy_retention_records`))[0]!.n).toBe(0);
    // App não altera nem apaga a guarda.
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_retention_records SET retention_until = '2026-01-01' WHERE party_id = ${MARIA}::uuid`))).toBe('42501');
    expect(await pgCode(asApp(scopeA, sql`DELETE FROM public.privacy_retention_records WHERE party_id = ${MARIA}::uuid`))).toBe('42501');
  });

  it('função de limpeza: recusa pessoa não anonimizada e empresa que não é a da transação', async () => {
    expect(await pgCode(asApp(scopeA, sql`SELECT dz23_private.privacy_purge_party_traces(${tenantId}, ${companyA}, ${OUTRA}::uuid, ${OUTRA_CPF})`))).toBe('PRIVACY_PARTY_NOT_ANONYMIZED');
    expect(await pgCode(asApp(scopeB, sql`SELECT dz23_private.privacy_purge_party_traces(${tenantId}, ${companyA}, ${MARIA}::uuid, ${MARIA_CPF})`))).toBe('PRIVACY_PURGE_SCOPE_MISMATCH');
    expect((await admin.query('SELECT count(*)::int AS n FROM public.credit_checks WHERE party_id = $1', [OUTRA])).rows[0]).toEqual({ n: 1 });
  });
});
