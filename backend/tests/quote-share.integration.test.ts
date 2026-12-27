import { createHash, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { recordAuditMaybeInForeignTransaction } from '../api/src/audit-trail/audit-writer.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { DrizzleQuoteShareLinks, postgresQuoteSeller } from '../api/src/sales/quote-share.repository.js';
import { QuoteShareService, SimulatedQuoteEmailSender, hashQuoteToken } from '../api/src/sales/quote-share.service.js';
import { postgresSalesStore } from '../api/src/sales/sales.service.js';
import { businessToday } from '../shared/src/business-date.js';
import { awayFromMidnight } from './helpers/away-from-midnight.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { QuoteShareContext } from '../api/src/sales/quote-share.service.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';

await awayFromMidnight();

/*
 * F2-C9 no Postgres real (migração 20261202001900_f2_link_de_orcamento.sql), banco descartável
 * dz23_f2_c9, como dz23_app:
 *   - o token não aparece no banco (só o SHA-256); a função de resolução devolve só a empresa do link
 *     ATIVO e nada para hash revogado, vencido ou fora do formato;
 *   - empresa B não lê, não grava nem resolve além do RLS o link da A; o app não apaga link;
 *   - guarda: decisão, revogação e primeira visualização finais; chave imutável (até para o dono);
 *   - fluxo do serviço no banco: gerar → ver → aprovar (orçamento aprovado, trilha `system` com o nome)
 *     → segunda decisão 409 → orçamento convertido → 404;
 *   - concorrência: gerar 5 vezes ao mesmo tempo deixa 1 link ativo; 25 e-mails ao mesmo tempo → 20.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-c9-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const PARTY_A = randomUUID();
const PARTY_B = randomUUID();
const ITEM_A = randomUUID();
const ITEM_B = randomUUID();
const BASE = 'https://app.exemplo.test';
const TODAY = businessToday();
const plusDays = (days: number) => new Date(Date.parse(`${TODAY}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

type PgError = { code?: string; message?: string; cause?: { code?: string; message?: string } };

describeWithDatabase('F2-C9: link de orçamento no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: QuoteShareService<DatabaseTransaction>;
  let audit: AuditTrailService;
  const email = new SimulatedQuoteEmailSender();
  const store = () => postgresSalesStore(database);

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '6',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    service = new QuoteShareService<DatabaseTransaction>({
      store: store(),
      links: new DrizzleQuoteShareLinks(database),
      parties: new DrizzlePartiesRepository(database),
      seller: postgresQuoteSeller(database),
      email,
      publicBaseUrl: BASE,
      ipHashKey: 'chave-de-integracao-do-hash-de-ip-c9',
    });
    await cleanup();
    for (const [company, party, item, name] of [[companyA, PARTY_A, ITEM_A, 'Cliente A Ltda'], [companyB, PARTY_B, ITEM_B, 'Cliente B Ltda']] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, 'dono', 'dono', 'dono')`, [party, tenantId, company, name],
      );
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Consultoria', $4, 'dono')`,
        [item, tenantId, company, `SKU-C9-${randomUUID()}`],
      );
    }
    await admin.query(
      `INSERT INTO public.company_settings (id, tenant_id, company_id, legal_name, trade_name, city, state) VALUES ($1, $2, $3, 'Loja A Comércio Ltda', 'Loja A', 'Curitiba', 'PR')`,
      [randomUUID(), tenantId, companyA],
    );
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.quote_share_email_sends WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.quote_share_links WHERE tenant_id = $1', [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId, { extraStatements: [['DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]]] });
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.company_settings WHERE tenant_id = $1', [tenantId]);
  }

  function fakeRequest(actorId?: string): FastifyRequest {
    return { id: `req-c9-${randomUUID()}`, ip: '203.0.113.50', authenticated: Boolean(actorId), ...(actorId ? { actor: { id: actorId, role: 'tenant_owner' } } : {}) } as unknown as FastifyRequest;
  }

  const writer = (actorId?: string) => async (event: AuditEvent, transaction: DatabaseTransaction | undefined) => {
    await recordAuditMaybeInForeignTransaction(audit, fakeRequest(actorId), event, transaction);
  };

  function context(scope = scopeA): QuoteShareContext {
    return { scope, actorId: 'user-dono', audit: writer('user-dono'), authorize: () => undefined };
  }

  let number = 0;
  async function quote(scope = scopeA, overrides: Partial<SalesDocumentDraft> = {}) {
    number += 1;
    const salesStore = store();
    return salesStore.transaction(scope, (tx) => salesStore.repository.create(tx, scope, {
      kind: 'orcamento',
      number,
      partyId: scope === scopeA ? PARTY_A : PARTY_B,
      issueDate: TODAY,
      validUntil: plusDays(10),
      ownerId: 'user-dono',
      items: [{ itemId: scope === scopeA ? ITEM_A : ITEM_B, description: 'Consultoria', quantity: '2', unitPriceCents: 10000, costCents: 4000 }],
      internalNotes: 'Margem secreta.',
      ...overrides,
    } as SalesDocumentDraft, 'user-dono'));
  }

  const tokenOf = (url: string) => url.slice(`${BASE}/orcamento/`.length);

  async function errorOf(promise: Promise<unknown>): Promise<PgError & { statusCode?: number }> {
    try {
      await promise;
    } catch (error) {
      return error as PgError & { statusCode?: number };
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(scope: { tenantId: string; companyId: string } | null, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      if (scope) await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query('ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  it('o token não fica no banco (só o SHA-256); a resolução devolve só a empresa do link ativo', async () => {
    const doc = await quote();
    const shared = await service.share(context(), doc.id);
    const token = tokenOf(shared.url);
    const row = await admin.query('SELECT row_to_json(l)::text AS json, token_hash FROM public.quote_share_links l WHERE document_id = $1', [doc.id]);
    expect(row.rows[0].json).not.toContain(token);
    expect(row.rows[0].token_hash).toBe(createHash('sha256').update(token).digest('hex'));
    const resolved = await asApp(null, async () => (await app.query('SELECT * FROM dz23_private.quote_share_link_scope($1)', [hashQuoteToken(token)])).rows);
    expect(resolved).toEqual([{ tenant_id: tenantId, company_id: companyA }]);
    expect(await asApp(null, async () => (await app.query('SELECT * FROM dz23_private.quote_share_link_scope($1)', ['nao-e-hash'])).rows)).toEqual([]);
    // Sem empresa na transação, o app não lê a tabela.
    expect(await asApp(null, async () => (await app.query('SELECT id FROM public.quote_share_links')).rows)).toEqual([]);
    await service.revoke(context(), doc.id);
    expect(await asApp(null, async () => (await app.query('SELECT * FROM dz23_private.quote_share_link_scope($1)', [hashQuoteToken(token)])).rows)).toEqual([]);
  });

  it('link vencido não resolve; empresa B não lê nem grava link da A; o app não apaga link', async () => {
    const doc = await quote();
    const hash = createHash('sha256').update(randomUUID()).digest('hex');
    await admin.query(
      `INSERT INTO public.quote_share_links (tenant_id, company_id, document_id, token_hash, expires_at, created_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, now() - interval '1 day', now() - interval '2 days', 'dono', 'dono')`, [tenantId, companyA, doc.id, hash],
    );
    expect(await asApp(null, async () => (await app.query('SELECT * FROM dz23_private.quote_share_link_scope($1)', [hash])).rows)).toEqual([]);
    expect(await asApp(scopeB, async () => (await app.query('SELECT id FROM public.quote_share_links WHERE token_hash = $1', [hash])).rows)).toEqual([]);
    const crossInsert = await errorOf(asApp(scopeB, () => app.query(
      `INSERT INTO public.quote_share_links (tenant_id, company_id, document_id, token_hash, expires_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, now() + interval '1 day', 'x', 'x')`, [tenantId, companyA, doc.id, createHash('sha256').update('outro').digest('hex')],
    )));
    expect(crossInsert.code).toBe('42501');
    const noDelete = await errorOf(asApp(scopeA, () => app.query('DELETE FROM public.quote_share_links WHERE token_hash = $1', [hash])));
    expect(noDelete.code).toBe('42501');
    const noTokenUpdate = await errorOf(asApp(scopeA, () => app.query("UPDATE public.quote_share_links SET token_hash = repeat('a', 64) WHERE token_hash = $1", [hash])));
    expect(noTokenUpdate.code).toBe('42501');
    // Mais de 60 dias: o banco recusa.
    const tooLong = await errorOf(asApp(scopeA, () => app.query(
      `INSERT INTO public.quote_share_links (tenant_id, company_id, document_id, token_hash, expires_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, now() + interval '61 days', 'x', 'x')`, [tenantId, companyA, doc.id, createHash('sha256').update('longo').digest('hex')],
    )));
    expect(tooLong.code).toBe('23514');
  });

  it('guarda: decisão e revogação finais; chave imutável até para o dono', async () => {
    const doc = await quote();
    const shared = await service.share(context(), doc.id);
    const hash = hashQuoteToken(tokenOf(shared.url));
    await service.decide(tokenOf(shared.url), { decision: 'aprovado', name: 'Maria Souza' }, { ip: '203.0.113.9', audit: writer() });
    const again = await errorOf(asApp(scopeA, () => app.query("UPDATE public.quote_share_links SET decision = 'recusado' WHERE token_hash = $1", [hash])));
    expect(again.message).toContain('QUOTE_LINK_DECISION_FINAL');
    const key = await errorOf(admin.query("UPDATE public.quote_share_links SET expires_at = now() + interval '1 day' WHERE token_hash = $1", [hash]));
    expect(key.message).toContain('QUOTE_LINK_KEY_IMMUTABLE');
    await service.revoke(context(), doc.id);
    const unrevoke = await errorOf(admin.query('UPDATE public.quote_share_links SET revoked_at = NULL WHERE token_hash = $1', [hash]));
    expect(unrevoke.message).toContain('QUOTE_LINK_REVOKED_FINAL');
    const row = await admin.query('SELECT decision_ip_hash FROM public.quote_share_links WHERE token_hash = $1', [hash]);
    expect(row.rows[0].decision_ip_hash).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('fluxo no banco: gerar → ver (sem dado interno) → aprovar com trilha de sistema → segunda decisão 409 → convertido 404', async () => {
    const doc = await quote();
    const shared = await service.share(context(), doc.id);
    const token = tokenOf(shared.url);
    expect((await admin.query('SELECT status FROM public.sales_documents WHERE id = $1', [doc.id])).rows[0].status).toBe('enviado');
    const view = await service.publicView(token);
    expect(view.seller.name).toBe('Loja A');
    expect(view.customer.name).toBe('Cliente A Ltda');
    expect(view.quote.totals.totalCents).toBe(20000);
    const json = JSON.stringify(view);
    for (const forbidden of ['costCents', 'internalNotes', 'Margem secreta', 'ownerId', doc.id, PARTY_A, ITEM_A]) expect(json, forbidden).not.toContain(forbidden);
    expect((await admin.query('SELECT viewed_at FROM public.quote_share_links WHERE document_id = $1 AND revoked_at IS NULL', [doc.id])).rows[0].viewed_at).not.toBeNull();

    const decided = await service.decide(token, { decision: 'aprovado', name: 'Maria Souza', comment: 'Pode seguir.' }, { ip: '203.0.113.9', audit: writer() });
    expect(decided).toMatchObject({ decision: 'aprovado', status: 'aprovado', decidedBy: 'Maria Souza' });
    expect((await admin.query('SELECT status FROM public.sales_documents WHERE id = $1', [doc.id])).rows[0].status).toBe('aprovado');
    const trail = await admin.query(
      "SELECT actor_kind, actor_id, summary FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = $3 AND action = 'sales.quote.public_decision'",
      [tenantId, companyA, doc.id],
    );
    expect(trail.rows).toHaveLength(1);
    expect(trail.rows[0]).toMatchObject({ actor_kind: 'system', actor_id: 'system' });
    expect(trail.rows[0].summary).toContain('Maria Souza');
    const event = await admin.query("SELECT created_by, reason FROM public.sales_document_events WHERE document_id = $1 AND to_status = 'aprovado'", [doc.id]);
    expect(event.rows[0].reason).toContain('Maria Souza');

    expect(await service.decide(token, { decision: 'aprovado', name: 'Maria Souza' }, { ip: '203.0.113.9', audit: writer() })).toEqual(decided);
    const second = await errorOf(service.decide(token, { decision: 'recusado', name: 'Maria Souza' }, { ip: '203.0.113.9', audit: writer() }));
    expect([second.statusCode, second.code]).toEqual([409, 'QUOTE_ALREADY_DECIDED']);

    const salesStore = store();
    await salesStore.transaction(scopeA, (tx) => salesStore.repository.transition(tx, scopeA, doc.id, 'convertido', 'user-dono'));
    const gone = await errorOf(service.publicView(token));
    expect([gone.statusCode, gone.code]).toEqual([404, 'QUOTE_LINK_NOT_FOUND']);
  });

  it('F2-FIX14: orçamento aprovado internamente não aceita decisão pelo link (409 QUOTE_DECISION_CLOSED), sem trilha nem evento novo', async () => {
    const doc = await quote();
    const token = tokenOf((await service.share(context(), doc.id)).url);
    const salesStore = store();
    await salesStore.transaction(scopeA, (tx) => salesStore.repository.transition(tx, scopeA, doc.id, 'aprovado', 'user-dono'));
    const events = async () => Number((await admin.query('SELECT pg_catalog.count(*) AS n FROM public.sales_document_events WHERE document_id = $1', [doc.id])).rows[0].n);
    const before = await events();
    for (const decision of ['recusado', 'aprovado'] as const) {
      const refused = await errorOf(service.decide(token, { decision, name: 'Maria Souza' }, { ip: '203.0.113.9', audit: writer() }));
      expect([refused.statusCode, refused.code]).toEqual([409, 'QUOTE_DECISION_CLOSED']);
    }
    expect((await admin.query('SELECT status FROM public.sales_documents WHERE id = $1', [doc.id])).rows[0].status).toBe('aprovado');
    expect(await events()).toBe(before);
    expect((await admin.query('SELECT decided_at FROM public.quote_share_links WHERE document_id = $1 AND revoked_at IS NULL', [doc.id])).rows[0].decided_at).toBeNull();
    const trail = await admin.query("SELECT 1 FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = $3 AND action = 'sales.quote.public_decision'", [tenantId, companyA, doc.id]);
    expect(trail.rows).toHaveLength(0);
  });

  it('gerar 5 vezes ao mesmo tempo deixa exatamente 1 link ativo', async () => {
    const doc = await quote();
    const results = await Promise.all(Array.from({ length: 5 }, () => service.share(context(), doc.id)));
    expect(new Set(results.map((result) => result.url)).size).toBe(5);
    const active = await admin.query('SELECT count(*)::int AS n FROM public.quote_share_links WHERE document_id = $1 AND revoked_at IS NULL', [doc.id]);
    expect(active.rows[0].n).toBe(1);
    const working = await Promise.all(results.map((result) => service.publicView(tokenOf(result.url)).then(() => true, () => false)));
    expect(working.filter(Boolean)).toHaveLength(1);
  });

  it('25 e-mails ao mesmo tempo na mesma empresa: 20 enviados, 5 recusados com 429; registro só com hash do destinatário', async () => {
    const doc = await quote(scopeB);
    // 5 orçamentos diferentes (a trava do orçamento não serializa entre eles: só a da cota da empresa).
    const docs = [doc, await quote(scopeB), await quote(scopeB), await quote(scopeB), await quote(scopeB)];
    const urls: string[] = [];
    for (const each of docs) urls.push((await service.share(context(scopeB), each.id)).url);
    const before = email.outbox.length;
    const outcomes = await Promise.all(Array.from({ length: 25 }, (_, index) => service.sendEmail(context(scopeB), docs[index % 5]!.id, { to: `cliente${index}@exemplo.test`, url: urls[index % 5]! })
      .then(() => 'ok', (error: { code?: string }) => error.code ?? 'erro')));
    expect(outcomes.filter((outcome) => outcome === 'ok')).toHaveLength(20);
    expect(outcomes.filter((outcome) => outcome === 'QUOTE_EMAIL_RATE_LIMITED')).toHaveLength(5);
    expect(email.outbox.length - before).toBe(20);
    const sends = await admin.query('SELECT row_to_json(s)::text AS json FROM public.quote_share_email_sends s WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyB]);
    expect(sends.rows).toHaveLength(20);
    for (const row of sends.rows) expect(row.json).not.toMatch(/cliente\d+@exemplo\.test/u);
    // Empresa A não vê os envios da B.
    expect(await asApp(scopeA, async () => (await app.query('SELECT id FROM public.quote_share_email_sends WHERE company_id = $1', [companyB])).rows)).toEqual([]);
  });
});
