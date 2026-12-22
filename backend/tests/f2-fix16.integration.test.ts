import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresLegacyMigrationReportReader } from '../api/src/legacy-migration-report/legacy-migration-report.js';
import { PostgresDemoDataRepository } from '../api/src/onboarding-missions/demo-data.repository.js';
import { DemoDataService } from '../api/src/onboarding-missions/demo-data.service.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';

/*
 * F2-FIX16 no Postgres real (banco descartável dz23_f2_fix16, como dz23_app com RLS):
 *   I-2  venda confirmada: o vendedor não muda (SALE_LOCKED pelo banco); ligar numa venda sem vendedor
 *        (o que o PDV faz) continua aceito, uma vez.
 *   I-3  anonimizar o titular revoga os links de orçamento dele, troca o nome da decisão por "Titular
 *        anonimizado", apaga comentário e IP, mascara o e-mail enviado e troca o motivo do evento da
 *        decisão pelo link — só dos documentos dele; o app continua sem poder fazer isso direto.
 *   I-4  remover a demonstração com orçamento de demonstração convertido/recusado funciona; a pessoa e
 *        o item de demonstração usados por venda REAL ficam (a resposta diz quantos); a venda real fica
 *        intacta; a chave dz23.demo_removal não abre documento real.
 *   I-5  o relatório do corte do legado: o app lê só o da empresa da sessão, com o rótulo do registro
 *        antigo; não grava na tabela.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const owner = `u-dono-fix16-${run}`;
const MARIA = randomUUID();
const OUTRA = randomUUID();
const ITEM = randomUUID();
const VERA = randomUUID();
const CAIO = randomUUID();
const hex64 = (char: string) => char.repeat(64);

describeWithDatabase('F2-FIX16: vendas, LGPD do link, demonstração e relatório do legado no PostgreSQL', () => {
  let admin: Pool;
  let database: DatabaseService;
  let sales: DrizzleSalesRepository;

  const asApp = <T>(scope: { tenantId: string; companyId: string }, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);

  async function errorText(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      let current: unknown = error;
      const parts: string[] = [];
      for (let depth = 0; current && depth < 5; depth += 1) {
        parts.push(String((current as Error).message ?? ''), String((current as { code?: unknown }).code ?? ''));
        current = (current as { cause?: unknown }).cause;
      }
      return parts.join(' | ');
    }
    throw new Error('esperava erro');
  }

  const draft = (overrides: Partial<SalesDocumentDraft> & Pick<SalesDocumentDraft, 'kind' | 'number' | 'partyId'>): SalesDocumentDraft => ({
    issueDate: '2026-12-01', ownerId: owner,
    items: [{ itemId: ITEM, description: 'Serviço', quantity: '1', unitPriceCents: 10000 }],
    discount: { type: 'valor', value: 0 }, freightCents: 0,
    ...(overrides.kind === 'venda' ? { installments: [{ number: 1, dueDate: '2026-12-31', amountCents: 10000, method: 'pix' }] } : {}),
    ...overrides,
  } as SalesDocumentDraft);

  beforeAll(async () => {
    admin = new Pool({ connectionString: migrationUrl, max: 3 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    sales = new DrizzleSalesRepository(database);
    await admin.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `fix16-${run}`, 'Inquilino FIX16', 'active']);
    await admin.query(`INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $3, $4, 'Empresa A FIX16', 'active'), ($2, $3, $5, 'Empresa B FIX16', 'active')`,
      [companyA, companyB, tenantId, `fix16-a-${run}`, `fix16-b-${run}`]);
    await admin.query(`INSERT INTO public.company_settings (id, tenant_id, company_id, business_branch, branch_confirmed_at, onboarding_state)
      VALUES ($1, $2, $3, 'comercio', now(), '{}'::jsonb)`, [randomUUID(), tenantId, companyA]);
    for (const [id, name, cpf] of [[MARIA, 'Maria Titular Souza', '52998224725'], [OUTRA, 'Outra Pessoa Lima', '11144477735']] as const) {
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value, email)
        VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, 'cpf', $6, 'titular@exemplo.test')`, [id, tenantId, companyA, name, owner, cpf]);
    }
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, 100.00, $5)`,
      [ITEM, tenantId, companyA, `SKU-FIX16-${run}`, owner]);
    for (const [id, name] of [[VERA, 'Vera'], [CAIO, 'Caio']] as const) {
      await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, active, created_by, updated_by) VALUES ($1, $2, $3, $4, true, $5, $5)`,
        [id, tenantId, companyA, name, owner]);
    }
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown();
    if (admin) {
      await admin.query('DELETE FROM public.quote_share_email_sends WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('ALTER TABLE public.quote_share_links DISABLE TRIGGER USER').catch(() => undefined);
      await admin.query('DELETE FROM public.quote_share_links WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('ALTER TABLE public.quote_share_links ENABLE TRIGGER USER').catch(() => undefined);
      await admin.query('DELETE FROM public.legacy_migration_reports WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await deleteSalesDocumentsOfTenant(admin, tenantId).catch(() => undefined);
      await admin.end();
    }
  });

  it('I-2: venda confirmada — o banco recusa trocar ou tirar o vendedor; ligar numa venda sem vendedor passa uma vez', async () => {
    const sale = await asApp(scopeA, (tx) => sales.create(tx, scopeA, draft({ kind: 'venda', number: 9101, partyId: OUTRA, status: 'confirmada' }), owner));
    const attached = await asApp(scopeA, (tx) => sales.update(tx, scopeA, sale.id, { salespersonId: VERA }, 'system:pdv'));
    expect(attached.after.salespersonId).toBe(VERA);
    for (const value of [CAIO, null]) {
      const text = await errorText(asApp(scopeA, (tx) => tx.execute(sql`UPDATE public.sales_documents SET salesperson_id = ${value}::uuid WHERE id = ${sale.id}::uuid`)));
      expect(text).toMatch(/SALE_LOCKED/u);
    }
    const row = await admin.query<{ salesperson_id: string }>('SELECT salesperson_id::text FROM public.sales_documents WHERE id = $1', [sale.id]);
    expect(row.rows[0]?.salesperson_id).toBe(VERA);
  });

  it('I-3: anonimizar revoga os links do titular, redige decisão, e-mail e motivo do evento; o do outro cliente fica', async () => {
    const decidedQuote = await asApp(scopeA, (tx) => sales.create(tx, scopeA, draft({ kind: 'orcamento', number: 9201, partyId: MARIA }), owner));
    const openQuote = await asApp(scopeA, (tx) => sales.create(tx, scopeA, draft({ kind: 'orcamento', number: 9202, partyId: MARIA }), owner));
    const otherQuote = await asApp(scopeA, (tx) => sales.create(tx, scopeA, draft({ kind: 'orcamento', number: 9203, partyId: OUTRA }), owner));
    const link = async (documentId: string, char: string) => {
      const id = randomUUID();
      await asApp(scopeA, (tx) => tx.execute(sql`
        INSERT INTO public.quote_share_links (id, tenant_id, company_id, document_id, token_hash, expires_at, created_by, updated_by)
        VALUES (${id}::uuid, ${tenantId}, ${companyA}, ${documentId}::uuid, ${hex64(char)}, now() + interval '20 days', ${owner}, ${owner})`));
      return id;
    };
    const decide = (id: string, name: string, comment: string) => asApp(scopeA, (tx) => tx.execute(sql`
      UPDATE public.quote_share_links SET decided_at = now(), decision = 'aprovado', decision_name = ${name}, decision_comment = ${comment},
        decision_ip_hash = ${hex64('e')}, updated_by = ${`cliente-link:${id}`} WHERE id = ${id}::uuid`));
    const decidedLink = await link(decidedQuote.id, 'a');
    const openLink = await link(openQuote.id, 'b');
    const otherLink = await link(otherQuote.id, 'c');
    for (const quote of [decidedQuote, otherQuote]) {
      await asApp(scopeA, (tx) => sales.transition(tx, scopeA, quote.id, 'enviado', owner));
    }
    await decide(decidedLink, 'Maria Souza', 'Pode ligar no (11) 99999-0000');
    await decide(otherLink, 'Outra Pessoa', 'ok');
    await asApp(scopeA, (tx) => sales.transition(tx, scopeA, decidedQuote.id, 'aprovado', `cliente-link:${decidedLink}`, 'Decisão do cliente pelo link: Maria Souza — Pode ligar no (11) 99999-0000'));
    await asApp(scopeA, (tx) => sales.transition(tx, scopeA, otherQuote.id, 'aprovado', `cliente-link:${otherLink}`, 'Decisão do cliente pelo link: Outra Pessoa — ok'));
    for (const [documentId, linkId, masked] of [[openQuote.id, openLink, 'ma***@exemplo.test'], [otherQuote.id, otherLink, 'ou***@exemplo.test']] as const) {
      await asApp(scopeA, (tx) => tx.execute(sql`
        INSERT INTO public.quote_share_email_sends (tenant_id, company_id, document_id, link_id, recipient_hash, recipient_masked, provider, provider_message_id, created_by, updated_by)
        VALUES (${tenantId}, ${companyA}, ${documentId}::uuid, ${linkId}::uuid, ${hex64('d')}, ${masked}, 'simulador', ${randomUUID()}, ${owner}, ${owner})`));
    }

    // Antes da anonimização: a decisão é final para todo mundo (a chave sozinha não abre).
    const early = await errorText(asApp(scopeA, async (tx) => {
      await tx.execute(sql`SELECT pg_catalog.set_config('dz23.privacy_quote_link_redaction', 'on', true)`);
      await tx.execute(sql`UPDATE public.quote_share_links SET decision_name = 'xx' WHERE id = ${decidedLink}::uuid`);
    }));
    expect(early).toMatch(/QUOTE_LINK_DECISION_FINAL/u);
    expect(await errorText(asApp(scopeA, (tx) => tx.execute(sql`UPDATE public.sales_document_events SET reason = 'x' WHERE document_id = ${decidedQuote.id}::uuid`)))).toMatch(/permission denied|42501/u);
    expect(await errorText(asApp(scopeA, (tx) => tx.execute(sql`SELECT dz23_private.privacy_redact_quote_links(${tenantId}, ${companyA}, ${MARIA}::uuid)`)))).toMatch(/PRIVACY_PARTY_NOT_ANONYMIZED/u);

    const service = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-10T12:00:00.000Z'));
    const context: PrivacyContext = { scope: scopeA, actorId: owner, authorizeParty: () => undefined, audit: async () => undefined };
    const { request } = await service.open(context, { requesterName: 'Maria Titular Souza', channel: 'email', type: 'anonimizacao', partyId: MARIA });
    const result = await service.anonymize(context, MARIA, { requestId: request.id, confirm: true });
    expect(result.cleared).toMatchObject({ quoteLinks: 2, quoteEmails: 1, quoteDecisionEvents: 1 });

    const links = await admin.query<{ id: string; revoked: boolean; decision: string | null; decision_name: string | null; decision_comment: string | null; decision_ip_hash: string | null }>(
      'SELECT id::text, revoked_at IS NOT NULL AS revoked, decision, decision_name, decision_comment, decision_ip_hash FROM public.quote_share_links WHERE tenant_id = $1 ORDER BY token_hash', [tenantId]);
    expect(links.rows).toEqual([
      { id: decidedLink, revoked: true, decision: 'aprovado', decision_name: 'Titular anonimizado', decision_comment: null, decision_ip_hash: null },
      { id: openLink, revoked: true, decision: null, decision_name: null, decision_comment: null, decision_ip_hash: null },
      { id: otherLink, revoked: false, decision: 'aprovado', decision_name: 'Outra Pessoa', decision_comment: 'ok', decision_ip_hash: hex64('e') },
    ]);
    const sends = await admin.query<{ document_id: string; recipient_masked: string }>('SELECT document_id::text, recipient_masked FROM public.quote_share_email_sends WHERE tenant_id = $1 ORDER BY recipient_masked', [tenantId]);
    expect(sends.rows).toEqual([
      { document_id: otherQuote.id, recipient_masked: 'ou***@exemplo.test' },
      { document_id: openQuote.id, recipient_masked: 'removido (LGPD)' },
    ]);
    const reasons = await admin.query<{ document_id: string; reason: string }>(
      `SELECT document_id::text, reason FROM public.sales_document_events WHERE tenant_id = $1 AND created_by LIKE 'cliente-link:%' ORDER BY reason`, [tenantId]);
    expect(reasons.rows).toEqual([
      { document_id: decidedQuote.id, reason: 'Decisão do cliente pelo link (titular anonimizado)' },
      { document_id: otherQuote.id, reason: 'Decisão do cliente pelo link: Outra Pessoa — ok' },
    ]);
    // A página pública não resolve mais o link revogado.
    const resolved = await asApp(scopeA, (tx) => tx.execute(sql`SELECT * FROM dz23_private.quote_share_link_scope(${hex64('a')})`));
    expect(resolved.rows).toHaveLength(0);
    // Outra empresa na transação: a função recusa.
    expect(await errorText(asApp(scopeB, (tx) => tx.execute(sql`SELECT dz23_private.privacy_redact_quote_links(${tenantId}, ${companyA}, ${MARIA}::uuid)`)))).toMatch(/PRIVACY_PURGE_SCOPE_MISMATCH/u);
  });

  it('I-4: remover a demonstração com orçamento demo convertido e recusado funciona; pessoa e item demo usados em venda real ficam', async () => {
    const demo = new DemoDataService({ repository: new PostgresDemoDataRepository(database) });
    const loaded = await demo.load({ ...scopeA, actorId: owner });
    // F5-L1 (antigo → novo): o lote tinha 20 (com 2 compromissos no JSON antigo de agenda); desde o corte o banco recusa gravar
    // agenda em workspace_records e a demonstração não traz compromisso: 18 (5 pessoas, 5 itens, 3 tarefas, 3 oportunidades, 2 orçamentos).
    expect(loaded).toMatchObject({ created: 18 });
    const state = await admin.query<{ records: { sales_documents: string[]; parties: string[]; catalog_items: string[] } }>(
      `SELECT onboarding_state -> 'demoRecords' AS records FROM public.company_settings WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyA]);
    const records = state.rows[0]!.records;
    const [quote1, quote2] = records.sales_documents as [string, string];
    // Orçamento demo convertido (travado) e o outro recusado (travado).
    await asApp(scopeA, (tx) => sales.transition(tx, scopeA, quote1, 'convertido', owner));
    const second = await admin.query<{ status: string }>('SELECT status FROM public.sales_documents WHERE id = $1', [quote2]);
    if (second.rows[0]!.status === 'rascunho') await asApp(scopeA, (tx) => sales.transition(tx, scopeA, quote2, 'enviado', owner));
    await asApp(scopeA, (tx) => sales.transition(tx, scopeA, quote2, 'recusado', owner));
    // Venda REAL com a pessoa e o item de demonstração; orçamento real com outro item demo.
    const realParty = records.parties[0]!;
    const [demoItem1, demoItem2] = records.catalog_items as [string, string];
    const realSale = await asApp(scopeA, (tx) => sales.create(tx, scopeA, draft({
      kind: 'venda', number: 9301, partyId: realParty, status: 'confirmada', sourceDocumentId: quote1, origin: 'manual',
      items: [{ itemId: demoItem1, description: 'Item exemplo', quantity: '1', unitPriceCents: 10000 }],
    }), owner));
    const realQuote = await asApp(scopeA, (tx) => sales.create(tx, scopeA, draft({
      kind: 'orcamento', number: 9302, partyId: OUTRA, items: [{ itemId: demoItem2, description: 'Item exemplo 2', quantity: '1', unitPriceCents: 10000 }],
    }), owner));

    // A chave da demonstração não abre documento REAL travado.
    const forged = await errorText(asApp(scopeA, async (tx) => {
      await tx.execute(sql`SELECT pg_catalog.set_config('dz23.demo_removal', 'on', true)`);
      await tx.execute(sql`UPDATE public.sales_documents SET deleted_at = now() WHERE id = ${realSale.id}::uuid`);
    }));
    expect(forged).toMatch(/SALE_LOCKED/u);

    const removed = await demo.remove({ ...scopeA, actorId: owner });
    // F5-L1: 18 do lote (sem compromissos; eram 20) − 3 em uso real (pessoa e dois itens) = 15 removidos; os 3 que ficam são os mesmos.
    expect(removed).toEqual({ removed: 15, kept: 3 });
    const alive = await admin.query<{ tbl: string; id: string }>(
      `SELECT 'parties' AS tbl, id::text FROM public.parties WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL AND is_demo
       UNION ALL SELECT 'catalog_items', id::text FROM public.catalog_items WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL AND is_demo
       UNION ALL SELECT 'sales_documents', id::text FROM public.sales_documents WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL AND is_demo
       UNION ALL SELECT 'crm_opportunities', id::text FROM public.crm_opportunities WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL AND is_demo
       ORDER BY 1, 2`, [tenantId, companyA]);
    expect(alive.rows).toEqual(expect.arrayContaining([
      { tbl: 'parties', id: realParty }, { tbl: 'catalog_items', id: demoItem1 }, { tbl: 'catalog_items', id: demoItem2 },
    ]));
    expect(alive.rows).toHaveLength(3);
    const real = await admin.query<{ id: string; status: string; deleted: boolean }>(
      'SELECT id::text, status, deleted_at IS NOT NULL AS deleted FROM public.sales_documents WHERE id = ANY($1::uuid[]) ORDER BY number', [[realSale.id, realQuote.id]]);
    expect(real.rows).toEqual([{ id: realSale.id, status: 'confirmada', deleted: false }, { id: realQuote.id, status: 'rascunho', deleted: false }]);
    expect(await demo.status(scopeA)).toEqual({ loaded: false, records: 0 });
  });

  it('I-5: relatório do legado — o app lê só o da empresa da sessão, com rótulo do registro antigo, e não grava', async () => {
    const contact = randomUUID();
    const missing = randomUUID();
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES ($1, $2, $3, 'contacts', $4::jsonb, $5, $5)`, [contact, tenantId, companyA, JSON.stringify({ name: 'Cliente Antigo Ltda', document: '1' }), owner]);
    const notMigrated = [
      { resource: 'contacts', id: contact, reason: 'documento_repetido' },
      { resource: 'pos-quotes', id: missing, reason: 'cliente_nao_migrado' },
      { resource: 'deals', id: 'nao-e-uuid', reason: 'x' },
    ];
    await admin.query(`INSERT INTO public.legacy_migration_reports (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count)
      VALUES ($1, $2, 'teste-fix16', '{}'::jsonb, $3::jsonb, 3)`, [tenantId, companyA, JSON.stringify(notMigrated)]);
    const reader = postgresLegacyMigrationReportReader(database);
    const report = await reader.read(scopeA);
    expect(report.notMigratedCount).toBe(2);
    expect(report.items).toEqual([
      { resource: 'contacts', id: contact, reason: 'documento_repetido', label: 'Cliente Antigo Ltda' },
      { resource: 'pos-quotes', id: missing, reason: 'cliente_nao_migrado', label: null },
    ]);
    expect(report.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(await reader.read(scopeB)).toEqual({ notMigratedCount: 0, items: [], generatedAt: null });
    const write = await errorText(asApp(scopeA, (tx) => tx.execute(sql`
      INSERT INTO public.legacy_migration_reports (tenant_id, company_id, migration) VALUES (${tenantId}, ${companyA}, 'forjado')`)));
    expect(write).toMatch(/permission denied|42501/u);
  });
});
