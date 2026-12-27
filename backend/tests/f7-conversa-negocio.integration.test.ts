import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { drizzleCrmStore, postgresCrmLookups } from '../api/src/crm/crm.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { dispatchFiscalOriginReaders } from '../api/src/fiscal/dce/index.js';
import { FiscalIssuanceService, manualFiscalOriginReader, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { OriginFiscalService, PostgresFiscalOriginLinkRepository, postgresFiscalOriginSources, postgresOriginDraftDependencies, salesFiscalOriginReaders, withOriginDrafts } from '../api/src/fiscal/origins/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { ConversationActionsService, actionKey } from '../api/src/inbox/links/conversation-actions.service.js';
import { PostgresConversationListRepository, firstResponseDue } from '../api/src/inbox/links/conversation-list.repository.js';
import { LinksService, PostgresLinksStore } from '../api/src/inbox/links/index.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { CHARGES_SECRET, FakePaymentProvider, fakePaymentRouter } from './helpers/charges-fixtures.js';
import { validEnv } from './helpers/env.js';
import { operationFor } from './helpers/fiscal-cenarios.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeQuota, fakeResolver, outcome, syntheticRequestVault } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { CrmStore } from '../api/src/crm/crm.service.js';
import type { FiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import type { FiscalOriginLinkRepository } from '../api/src/fiscal/origins/index.js';
import type { ActionContexts, ActionName, ConversationActionsDependencies } from '../api/src/inbox/links/conversation-actions.service.js';
import type { ConversationListItem } from '../api/src/inbox/links/conversation-list.repository.js';
import type { LinksStore } from '../api/src/inbox/links/index.js';
import type { SalesStore } from '../api/src/sales/sales.service.js';

/*
 * F7-B2 no Postgres real, com o papel da aplicação e RLS forçado: venda, funil, razão, cobrança e nota gravam no banco. O provedor de
 * pagamento, o emissor e o cálculo de imposto são falsos e contam as chamadas. Dados SINTETICOS; a limpeza apaga só este inquilino.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101000700_f7_conversa_negocio.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101000700_f7_conversa_negocio.sql', scripts), 'utf8');
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

type Scope = { tenantId: string; companyId: string };
const SECRET = 'segredo-SINTETICO-do-painel-0123456789abcdef';
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

/** CNPJ SINTETICO com dígitos válidos: cada cliente do teste precisa de um documento diferente. */
function cnpjOf(seed: number): string {
  const digit = (base: string) => {
    const rest = [...base].reverse().reduce((total, char, index) => total + Number(char) * (2 + (index % 8)), 0) % 11;
    return base + (rest < 2 ? 0 : 11 - rest);
  };
  return digit(digit(`${String(seed).padStart(8, '9')}0001`));
}

describeWithDatabase('F7-B2: da conversa ao negócio no Postgres real', () => {
  const tenantId = randomUUID();
  const A: Scope = { tenantId, companyId: randomUUID() };
  const B: Scope = { tenantId, companyId: randomUUID() };
  const admin = new Client({ connectionString: migrationUrl });
  const queues = new Map<string, string>();
  const products = new Map<string, string>();
  let database: DatabaseService;
  let list: PostgresConversationListRepository;
  let sequence = Number.parseInt(randomUUID().slice(0, 6), 16) % 1_000_000;

  async function as<T>(scope: Scope, work: () => Promise<T>, commit = true): Promise<T> {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await admin.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }
  const rows = (scope: Scope, text: string, ...values: unknown[]) => as(scope, async () => (await admin.query<Record<string, unknown>>(text, values)).rows);
  const count = async (scope: Scope, table: string) => Number((await rows(scope, `SELECT count(*) AS n FROM public.${table} WHERE tenant_id::text = $1 AND company_id::text = $2`, scope.tenantId, scope.companyId))[0]!.n);
  const TARGETS = ['crm_opportunities', 'sales_documents', 'fin_charges', 'fiscal_documents', 'inbox_conversation_links'];
  const counts = async (scope: Scope) => Object.fromEntries(await TARGETS.reduce<Promise<Array<[string, number]>>>(async (all, table) => [...await all, [table, await count(scope, table)]], Promise.resolve([])));
  const failure = (promise: Promise<unknown>) => promise.then((): { code?: string; statusCode?: number; message?: string } => ({ code: 'NENHUM_ERRO' }), (error: { code?: string; statusCode?: number; message?: string }) => error);

  /** Cliente, contato confirmado e conversa novos. */
  async function opened(scope: Scope) {
    const party = await database.withTenantScope(scope, (tx) => new DrizzlePartiesRepository(database).create(tx, scope, {
      kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', document: { kind: 'cnpj', value: cnpjOf(sequence += 1) }, taxpayerIndicator: 'nao_contribuinte',
      addresses: [{ kind: 'principal', street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }],
    }, 'ana'));
    const contactId = randomUUID();
    await rows(scope, `INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, party_id, party_link_status, party_linked_by, party_linked_at, created_at, updated_at)
      VALUES ($1, $2, $3, 'meta_whatsapp', $4, 'Pessoa SINTETICA', $5, 'confirmado', 'ana', now(), now(), now())`, contactId, scope.tenantId, scope.companyId, `BR.${contactId}`, party.id);
    return { scope, partyId: party.id, contactId, conversationId: await conversation(scope, contactId) };
  }
  async function conversation(scope: Scope, contactId: string | null, over: { assignee?: string; at?: string } = {}) {
    const id = randomUUID();
    await rows(scope, `INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, customer_name, channel, status, priority, assignee_actor_id, version, unread_count, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'SINTETICO', 'meta_whatsapp', 'open', 'normal', $6, 1, 0, COALESCE($7::timestamptz, now()), now())`, id, scope.tenantId, scope.companyId, contactId, queues.get(scope.companyId), over.assignee ?? null, over.at ?? null);
    return id;
  }
  const message = (scope: Scope, conversationId: string, at: string) => rows(scope, `INSERT INTO public.inbox_messages (id, tenant_id, company_id, conversation_id, direction, body, idempotency_key, created_at)
    VALUES ($1::uuid, $2, $3, $4, 'inbound', 'SINTETICO', $1::text, $5::timestamptz)`, randomUUID(), scope.tenantId, scope.companyId, conversationId, at);

  const contexts = (scope: Scope, actorId = 'ana'): ActionContexts => {
    const audit = async () => undefined;
    const authorize = () => undefined;
    const sales = { scope, actorId, canApprove: true, audit, authorize };
    return { links: { scope, actorId, access: OWNER, businessUnitIds: 'all' }, sales, crm: { scope, actorId, audit, sales, authorize }, charge: { actorId, audit, authorize },
      fiscal: { ...scope, actorId, actorKind: 'pessoa', ownOnly: false, audit } };
  };

  function setup(store: LinksStore<unknown> = new PostgresLinksStore(database) as LinksStore<unknown>) {
    const provider = new FakePaymentProvider();
    const issuer = new FakeFiscalProvider();
    issuer.issueScript = (_reference, type) => authorizedOutcome(type, (sequence += 1));
    const composer = fakeComposer();
    const charges = new DrizzleChargesRepository(database);
    const ledger = new DrizzleFinanceLedgerRepository();
    const backend = postgresFiscalIssuanceBackend(database) as FiscalIssuanceBackend<unknown>;
    const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(postgresFiscalOriginSources(database)), manualFiscalOriginReader());
    const clock = { now: () => new Date() };
    const drafts = { ...postgresOriginDraftDependencies(database, clock), operationRules: async () => [operationFor({ name: 'Venda SINTETICO' })] };
    const deps: ConversationActionsDependencies<unknown> = {
      store, keySecret: SECRET,
      sales: { store: postgresSalesStore(database) as SalesStore<unknown>, lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database),
        commissions: new RecordingCommissionsPort(), inventory: new NoopInventoryPort() },
      crm: { store: drizzleCrmStore(database) as CrmStore<unknown>, lookups: postgresCrmLookups(database) },
      charges: { backend: { repository: charges, publicScope: charges, transaction: (scope, work) => database.withTenantScope(scope, work) } as ConversationActionsDependencies<unknown>['charges']['backend'],
        router: fakePaymentRouter(provider), tokenSecret: CHARGES_SECRET, publicBaseUrl: 'https://app.dz23.test' },
      installmentParty: (scope, id) => database.withTenantScope(scope, async (tx) => {
        const [installment] = await ledger.readInstallments(tx, scope, [id]);
        return installment ? (await ledger.findDocument(tx, scope, installment.documentId))?.document.partyId ?? null : null;
      }),
      fiscal: { backend, serviceFor: (used) => new OriginFiscalService({
        backend: used, origins, drafts, preview: { preview: async () => { throw new Error('prévia fora deste teste'); } }, links: new PostgresFiscalOriginLinkRepository() as unknown as FiscalOriginLinkRepository<unknown>,
        issuance: new FiscalIssuanceService({ backend: used, origins, composer: withOriginDrafts(composer, drafts), calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(issuer), quota: fakeQuota(), clock, requestVault: syntheticRequestVault() }),
      }) },
    };
    const service = new ConversationActionsService<unknown>(deps);
    const key = async (scope: Scope, conversationId: string, action: ActionName) => actionKey(SECRET, scope, conversationId, action, await store.transaction(scope, (tx) => store.links(tx, scope, conversationId)));
    return { service, provider, issuer, previewHash: composer.previewHash(), key, store };
  }
  type Env = ReturnType<typeof setup>;
  type Talk = Awaited<ReturnType<typeof opened>>;
  const saleBody = (scope: Scope) => ({ items: [{ itemId: products.get(scope.companyId)!, quantity: '2', unitPriceCents: 4990 }] });
  const installmentOf = async (scope: Scope, partyId: string) => (await rows(scope, `SELECT i.id::text AS id, i.amount_cents::text AS cents FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id
    WHERE d.party_id = $1::uuid ORDER BY d.created_at LIMIT 1`, partyId))[0]!;

  /** As cinco ações, com o corpo pronto; a chave é lida uma vez, como a tela faz. */
  async function step(env: Env, talk: Talk, action: ActionName, saleId = '') {
    const { scope, conversationId, partyId } = talk;
    const key = await env.key(scope, conversationId, action);
    const base = { conversationId, key };
    const installmentId = action === 'charge' ? (await installmentOf(scope, partyId)).id as string : '';
    const run = {
      opportunity: (actor?: string) => env.service.opportunity(contexts(scope, actor), { ...base, body: { title: 'Negócio SINTETICO' } }),
      quote: (actor?: string) => env.service.quote(contexts(scope, actor), { ...base, body: saleBody(scope) }),
      sale: (actor?: string) => env.service.sale(contexts(scope, actor), { ...base, body: saleBody(scope) }),
      charge: (actor?: string) => env.service.charge(contexts(scope, actor), { ...base, body: { installmentId, kind: 'pix' } }),
      invoice: (actor?: string) => env.service.invoice(contexts(scope, actor), { ...base, body: { saleId, type: 'nfe', previewHash: env.previewHash } }),
    }[action];
    return run as (actor?: string) => Promise<{ result: { id: string }; replayed: boolean }>;
  }
  const ORDER: ActionName[] = ['opportunity', 'quote', 'sale', 'charge', 'invoice'];

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    list = new PostgresConversationListRepository(database);
    for (const [scope, cnpj] of [[A, '12345678000195'], [B, '11444777000161']] as const) {
      const queue = randomUUID();
      queues.set(scope.companyId, queue);
      await as(scope, async () => {
        await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1::uuid, $1::text, 'SINTETICO', 'active') ON CONFLICT DO NOTHING", [tenantId]);
        await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status, timezone) VALUES ($1::uuid, $2, $1::text, 'SINTETICO', 'active', 'America/Manaus')", [scope.companyId, tenantId]);
        await admin.query(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
          VALUES ($1, $2, true, 'Matriz SINTETICA', $3, 'America/Manaus', 'teste:f7b2', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')`, [tenantId, scope.companyId, cnpj]);
        await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name, routing_mode, max_concurrent_per_agent, timezone, active) VALUES ($1, $2, $3, 'Fila SINTETICO', 'manual', 5, 'UTC', true)", [queue, tenantId, scope.companyId]);
      });
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
      products.set(scope.companyId, (await database.withTenantScope(scope, (tx) => new DrizzleCatalogRepository(database).create(tx, scope, {
        type: 'produto', format: 'simples', name: 'Caneca SINTETICA', sku: `CAN-${scope.companyId.slice(0, 8)}`, unit: 'UN', salePriceCents: 4990, fiscal: { ncm: '69120000', origin: 0 } }, 'ana'))).id);
    }
  });

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    // Do filho para o pai, com os gatilhos de usuário desligados só nesta transação, pelo dono das tabelas.
    const tables = ['inbox_conversation_links', 'inbox_audit_events', 'inbox_messages', 'inbox_conversations', 'inbox_contact_identities', 'inbox_contacts', 'inbox_business_hours', 'inbox_holidays', 'inbox_queues',
      'fiscal_document_origins', 'fiscal_document_events', 'fiscal_audit_events', 'fiscal_documents', 'fiscal_tax_calculations', 'sales_receivable_links', 'outside_sends', 'fin_charges', 'fin_ledger_entries', 'fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents',
      'crm_stage_history', 'crm_opportunities', 'crm_stages', 'crm_pipelines', 'sales_document_installments', 'sales_document_items', 'sales_document_events', 'sales_documents', 'document_sequences', 'catalog_items',
      'party_addresses', 'parties', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_categories', 'audit_trail', 'company_establishments', 'companies'];
    try {
      for (const scope of [A, B]) await as(scope, async () => {
        const known = (await admin.query<{ name: string }>("SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname = ANY($1::text[])", [tables])).rows.map((row) => row.name);
        const present = tables.filter((table) => known.includes(table));
        for (const table of present) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of present) {
          const where = `tenant_id::text = $1 AND ${table === 'companies' ? 'id' : 'company_id'}::text = $2`;
          if (table === 'fin_categories') await admin.query(`UPDATE public.${table} SET parent_id = NULL WHERE ${where}`, [tenantId, scope.companyId]);
          await admin.query(`DELETE FROM public.${table} WHERE ${where}`, [tenantId, scope.companyId]);
        }
        await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
        for (const table of present) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      });
      await admin.query('DELETE FROM public.tenants WHERE id = $1::uuid', [tenantId]);
    } finally {
      await Promise.all([admin.end(), database.shutdown()]);
    }
  });

  it('jornada com dois cliques de duas pessoas em cada botão: um registro de cada, um vínculo de cada; repetir devolve os mesmos ids', async () => {
    const env = setup();
    const talk = await opened(A);
    const before = await counts(A);
    const ids: Partial<Record<ActionName, string>> = {};
    const again: Array<[ActionName, (actor?: string) => Promise<{ result: { id: string }; replayed: boolean }>]> = [];
    for (const action of ORDER) {
      const run = await step(env, talk, action, ids.sale);
      const clicks = await Promise.all([run('ana'), run('ana'), run('bia'), run('bia')]);
      expect(new Set(clicks.map((click) => click.result.id)).size, action).toBe(1);
      expect(clicks.filter((click) => !click.replayed), action).toHaveLength(1);
      ids[action] = clicks[0]!.result.id;
      again.push([action, run]);
    }
    const after = await counts(A);
    expect(Object.fromEntries(TARGETS.map((table) => [table, after[table]! - before[table]!]))).toEqual({ crm_opportunities: 1, sales_documents: 2, fin_charges: 1, fiscal_documents: 1, inbox_conversation_links: 5 });
    expect(env.provider.calls.map((call) => call.amountCents)).toEqual([9980]);
    expect(env.issuer.issued).toHaveLength(1);
    expect(await installmentOf(A, talk.partyId)).toMatchObject({ cents: '9980' });
    for (const [action, run] of again) expect(await run('ana'), action).toMatchObject({ result: { id: ids[action] }, replayed: true });
    expect(await counts(A)).toEqual(after);
    const timeline = await new LinksService(env.store).timelineFor(contexts(A).links, talk.conversationId);
    expect(timeline.links.map((link) => link.targetId).sort()).toEqual(Object.values(ids).sort());
  });

  it('queda entre criar e vincular: nem o registro nem o vínculo ficam, e o provedor não é chamado; tentar de novo funciona', async () => {
    const healthy = setup();
    const talk = await opened(A);
    const { result: sale } = await (await step(healthy, talk, 'sale'))();
    const store = new PostgresLinksStore(database);
    let down = true;
    const broken = Object.assign(Object.create(store) as PostgresLinksStore, {
      insertLink: (...args: Parameters<PostgresLinksStore['insertLink']>) => { if (down) throw new Error('queda SINTETICA'); return store.insertLink(...args); },
    });
    const env = setup(broken as LinksStore<unknown>);
    for (const action of ORDER) {
      down = true;
      const before = await counts(A);
      const run = await step(env, talk, action, sale.id);
      expect(await failure(run()), action).toMatchObject({ message: 'queda SINTETICA' });
      expect(await counts(A), action).toEqual(before);
      expect([env.provider.calls.length, env.issuer.issued.length], action).toEqual([action === 'invoice' ? 1 : 0, 0]);
      down = false;
      expect(await run(), action).toMatchObject({ replayed: false });
    }
  });

  it('nota que não chegou à autoridade, reenviada com clique duplo de duas pessoas: a mesma nota para todos, um envio e um vínculo vivo', async () => {
    const env = setup();
    const talk = await opened(A);
    const { result: sale } = await (await step(env, talk, 'sale'))();
    const authorize = env.issuer.issueScript;
    env.issuer.issueScript = () => outcome('erro_envio', { providerStatus: 'erro_envio', raw: { estado: 'erro_envio', erro: { codigo: 'NAO_RECEBIDO_PELA_AUTORIDADE', reenvio_mesma_referencia: true } } });
    const { result: lost } = await (await step(env, talk, 'invoice', sale.id))();
    const before = await counts(A);
    env.issuer.issueScript = authorize;
    const again = await step(env, talk, 'invoice', sale.id);
    // Ritmo controlado: o emissor segura o primeiro reenvio até o clique atrasado ter resposta.
    const issue = env.issuer.issue.bind(env.issuer);
    let late: Awaited<ReturnType<typeof again>> | undefined;
    env.issuer.issue = async (...args) => { late = await again('bia'); return issue(...args); };
    const clicks = await Promise.all([again('ana'), again('ana'), again('bia'), again('bia')]);
    expect(new Set([...clicks, late!].map((click) => click.result.id))).toEqual(new Set([lost.id]));
    expect(late).toMatchObject({ replayed: true, result: { status: 'enviando' } });
    expect(clicks.filter((click) => !click.replayed)).toHaveLength(1);
    expect(env.issuer.issued).toHaveLength(2);
    expect(new Set(env.issuer.issued.map((sent) => sent.reference)).size).toBe(1);
    expect(await counts(A)).toEqual({ ...before, inbox_conversation_links: before.inbox_conversation_links! + 1 });
    expect(await rows(A, "SELECT unlinked_at IS NULL AS live FROM public.inbox_conversation_links WHERE target_id = $1::uuid ORDER BY created_at", lost.id)).toEqual([{ live: false }, { live: true }]);
  });

  it('empresa B não abre a conversa da A nem usa a venda e a parcela dela; nada nasce em nenhuma das duas', async () => {
    const env = setup();
    const inA = await opened(A);
    const inB = await opened(B);
    const { result: sale } = await (await step(env, inA, 'sale'))();
    const parcel = (await installmentOf(A, inA.partyId)).id as string;
    const before = [await counts(A), await counts(B)];
    const key = await env.key(A, inA.conversationId, 'sale');
    expect(await failure(env.service.sale(contexts(B), { conversationId: inA.conversationId, key, body: saleBody(B) }))).toMatchObject({ code: 'INBOX_CONVERSATION_NOT_FOUND', statusCode: 404 });
    expect(await failure(env.service.charge(contexts(B), { conversationId: inB.conversationId, key: await env.key(B, inB.conversationId, 'charge'), body: { installmentId: parcel, kind: 'pix' } }))).toMatchObject({ code: 'FINANCE_INSTALLMENT_NOT_FOUND', statusCode: 404 });
    expect(await failure(env.service.invoice(contexts(B), { conversationId: inB.conversationId, key: await env.key(B, inB.conversationId, 'invoice'), body: { saleId: sale.id, type: 'nfe', previewHash: env.previewHash } }))).toMatchObject({ code: 'INBOX_LINK_TARGET_NOT_FOUND', statusCode: 404 });
    expect([await counts(A), await counts(B)]).toEqual(before);
    expect([env.provider.calls.length, env.issuer.issued.length]).toEqual([0, 0]);
  });

  it('desligar ou trocar o cadastro depois não muda a venda feita, e a venda do cliente antigo não vira nota do novo', async () => {
    const env = setup();
    const talk = await opened(A);
    const other = await opened(A);
    const { result: sale } = await (await step(env, talk, 'sale'))();
    await env.service.setContact(contexts(A).links, talk.conversationId, 'link', other.partyId);
    expect(await rows(A, 'SELECT party_id::text AS party FROM public.sales_documents WHERE id = $1::uuid', sale.id)).toEqual([{ party: talk.partyId }]);
    expect(await failure((await step(env, talk, 'invoice', sale.id))())).toMatchObject({ code: 'INBOX_LINK_TARGET_NOT_FOUND' });
    await env.service.refuseContact(contexts(A).links, talk.conversationId);
    expect(await failure((await step(env, talk, 'quote'))())).toMatchObject({ code: 'INBOX_ACTION_NEEDS_CONTACT' });
  });

  it('250 conversas em 100, 100 e 50, sem repetir nem pular, com mensagem nova no meio', async () => {
    const assignee = `lista-${randomUUID()}`;
    const contact = (await opened(A)).contactId;
    const ids: string[] = [];
    // De 7 em 7 com a mesma hora: o empate cai na divisa das páginas.
    for (let index = 0; index < 250; index += 1) ids.push(await conversation(A, contact, { assignee, at: new Date(Date.UTC(2026, 10, 1, 0, Math.floor(index / 7))).toISOString() }));
    await conversation(B, null, { assignee });
    const seen: ConversationListItem[][] = [];
    let cursor: string | null = null;
    do {
      const page = await list.page(A, { filter: { status: 'open' }, ownerId: assignee, limit: 100, ...(cursor ? { cursor } : {}) });
      seen.push(page.items);
      cursor = page.nextCursor;
      if (seen.length === 1) {
        // Uma da última página sobe para o topo; uma já mostrada recebe outra; e nasce uma conversa nova.
        await message(A, ids[3]!, new Date().toISOString());
        await message(A, ids[249]!, new Date().toISOString());
        await message(A, ids[7]!, '2026-11-01T02:00:00.000Z');
        await conversation(A, contact, { assignee });
      }
    } while (cursor);
    expect(seen.map((page) => page.length)).toEqual([100, 100, 50]);
    const all = seen.flat().map((item) => item.id);
    expect(new Set(all).size).toBe(250);
    expect([...all].sort()).toEqual([...ids].sort());
    const [top] = (await list.page(A, { filter: {}, ownerId: assignee, limit: 100 })).items.filter((item) => ids.includes(item.id));
    expect([ids[3], ids[249]]).toContain(top!.id);
  });

  it('tempo de primeira resposta: por fila e empresa, no fuso da empresa, com horário e feriado da fila; a trilha guarda a mudança', async () => {
    const queue = queues.get(A.companyId)!;
    const due = (startsAt: string) => database.withTenantScope(A, (tx) => firstResponseDue(tx, A, queue, { startsAt: new Date(startsAt), receivedAt: new Date(startsAt) }));
    expect(await list.responseTime(A, queue)).toEqual({ minutes: null });
    expect(await due('2027-01-04T12:00:00.000Z')).toBeNull();
    expect(await list.setResponseTime(B, queue, 30, 'ana')).toBeUndefined();
    expect(await list.responseTime(B, queue)).toBeUndefined();
    expect(await list.setResponseTime(A, queue, 30, 'ana')).toEqual({ minutes: 30 });
    await rows(A, `INSERT INTO public.inbox_business_hours (id, tenant_id, company_id, queue_id, weekday, opens_at, closes_at)
      SELECT gen_random_uuid(), $1, $2, $3::uuid, day, '08:00', '18:00' FROM generate_series(1, 5) AS day`, tenantId, A.companyId, queue);
    await rows(A, "INSERT INTO public.inbox_holidays (id, tenant_id, company_id, queue_id, holiday_date, name) VALUES (gen_random_uuid(), $1, $2, $3::uuid, '2027-01-05', 'SINTETICO')", tenantId, A.companyId, queue);
    // Manaus é UTC-4: 21:50Z de segunda são 17:50 lá. Dez minutos na segunda, terça é feriado, vinte na quarta.
    expect((await due('2027-01-04T21:50:00.000Z'))?.toISOString()).toBe('2027-01-06T12:20:00.000Z');
    expect((await due('2027-01-04T10:00:00.000Z'))?.toISOString()).toBe('2027-01-04T12:30:00.000Z');
    expect(await rows(A, "SELECT actor_id, metadata FROM public.inbox_audit_events WHERE action = 'queue.response_time_changed' AND company_id = $1", A.companyId)).toEqual([{ actor_id: 'ana', metadata: { queueId: queue, fromMinutes: null, toMinutes: 30 } }]);
    for (const minutes of [0, 10_081]) expect(await failure(rows(A, 'UPDATE public.inbox_queues SET first_response_minutes = $2 WHERE id = $1::uuid', queue, minutes))).toMatchObject({ code: '23514' });
    expect(await list.setResponseTime(A, queue, null, 'ana')).toEqual({ minutes: null });
  });

  it('migração: papel, trava curta e falha fechada no texto; up, down e up no banco', async () => {
    for (const script of [upSql, downSql]) {
      expect(script).toContain("SET LOCAL lock_timeout = '5s';");
      expect(script).toContain('DZ23_F7_CONVERSA_NEGOCIO_MIGRATION_ROLE');
      expect(script).toContain("set_config('search_path', '', true)");
      expect(script).not.toMatch(/\b(TRUNCATE|DELETE FROM|DROP TABLE|CASCADE)\b/u);
    }
    const columns = async () => (await admin.query<{ name: string }>(`SELECT table_name || '.' || column_name AS name FROM information_schema.columns
      WHERE table_schema = 'public' AND (table_name, column_name) IN (('inbox_queues', 'first_response_minutes'), ('inbox_messages', 'received_at')) ORDER BY 1`)).rows.map((row) => row.name);
    const both = ['inbox_messages.received_at', 'inbox_queues.first_response_minutes'];
    await as(A, async () => {
      expect(await columns()).toEqual(both);
      await admin.query(downSql);
      expect(await columns()).toEqual([]);
      await admin.query(upSql);
      expect(await columns()).toEqual(both);
    }, false);
    expect(await columns()).toEqual(both);
    expect((await failure(admin.query(downSql.replace(/SELECT pg_catalog\.set_config\('dz23\.f7_down_xid'[^;]+;/u, '')))).message).toContain('DZ23_F7_CONVERSA_NEGOCIO_DOWN_NOT_IN_TRANSACTION');
  });
});
