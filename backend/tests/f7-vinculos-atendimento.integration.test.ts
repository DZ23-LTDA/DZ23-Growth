import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { DatabaseService } from '../api/src/database/index.js';
import { LinksService, PostgresLinksStore, backfillContacts, derivedIdentities, resolveChannelContact } from '../api/src/inbox/links/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ChannelIdentityInput, ConversationTargetKind, LinkContext } from '../api/src/inbox/links/index.js';

/*
 * F7-A1 (REQ-F7-004, 005, 006 e 065) no Postgres real, com o papel da aplicação e RLS forçado. Dados SINTETICO; a limpeza
 * apaga só os inquilinos deste teste.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101000100_f7_vinculos_atendimento.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101000100_f7_vinculos_atendimento.sql', scripts), 'utf8');

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

type Scope = { tenantId: string; companyId: string };
type PgError = { code?: string; message?: string };
const FULL: EffectiveAccess = {
  profileId: 'p', profileName: 'SINTETICO', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  grants: (['inbox', 'customers', 'sales', 'charges', 'fiscal'] as const).map((resource) => ({ resource, actions: ['view', 'edit'], ownOnly: false })),
};

describeWithDatabase('F7-A1: vínculos do atendimento no Postgres real', () => {
  // UUID: as notas fiscais guardam inquilino e empresa como uuid.
  const tenantId = randomUUID();
  const A: Scope = { tenantId, companyId: randomUUID() };
  const B: Scope = { tenantId, companyId: randomUUID() };
  const C: Scope = { tenantId: randomUUID(), companyId: randomUUID() };
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let store: PostgresLinksStore;
  let service: LinksService<unknown>;
  const queues = new Map<string, string>();
  let sequence = Number.parseInt(randomUUID().slice(0, 6), 16) % 1_000_000;
  const phone = () => `55119${String(80_000_000 + (sequence += 1))}`;
  const bsuid = () => `BR.${tenantId.slice(0, 8)}${(sequence += 1)}`;
  const ctx = (over: Partial<LinkContext> = {}): LinkContext => ({ scope: A, actorId: 'u1', access: FULL, businessUnitIds: [], ...over });

  async function as<T>(scope: Scope | null, work: () => Promise<T>, commit = true): Promise<T> {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope?.tenantId ?? '', scope?.companyId ?? '']);
      const result = await work();
      await admin.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }
  const rows = (scope: Scope, text: string, ...values: unknown[]) => as(scope, async () => (await admin.query<Record<string, unknown>>(text, values)).rows);
  const appError = (scope: Scope, statement: string) => database.withTenantScope(scope, (tx) => tx.execute(statement))
    .then(() => 'sem erro', (error: { cause?: PgError }) => error.cause?.code);

  async function party(scope: Scope, value: string | null, over: { name?: string; contactPhone?: string } = {}) {
    const id = randomUUID();
    await rows(scope, `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, mobile, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer']::text[], $4, $5, 'u1', 'teste:f7a1', 'teste:f7a1')`, id, scope.tenantId, scope.companyId, over.name ?? 'Cliente SINTETICO', value);
    if (over.contactPhone) await rows(scope, `INSERT INTO public.party_contacts (tenant_id, company_id, party_id, name, phone, created_by, updated_by)
      VALUES ($1, $2, $3, 'Contato SINTETICO', $4, 'teste:f7a1', 'teste:f7a1')`, scope.tenantId, scope.companyId, id, over.contactPhone);
    return id;
  }
  const resolve = (scope: Scope, input: { phone?: string; bsuid?: string }) => {
    const identities: ChannelIdentityInput[] = [...(input.phone ? [{ kind: 'telefone' as const, value: input.phone }] : []), ...(input.bsuid ? [{ kind: 'bsuid' as const, value: input.bsuid }] : [])];
    return store.transaction(scope, (tx) => resolveChannelContact(store, tx, {
      scope, channel: 'meta_whatsapp', externalId: input.phone ?? input.bsuid!, displayName: 'Pessoa SINTETICA', phone: input.phone ?? null, identities,
      newContactId: randomUUID(), at: new Date(),
    }));
  };
  async function conversation(scope: Scope, contactId: string, assignee: string | null = null, address: string | null = null) {
    const id = randomUUID();
    await rows(scope, `INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, customer_name, channel, provider_conversation_id, status, priority, assignee_actor_id, version, unread_count, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'SINTETICO', 'meta_whatsapp', $6, 'open', 'normal', $7, 1, 0, now(), now())`, id, scope.tenantId, scope.companyId, contactId, queues.get(scope.companyId), address, assignee);
    return id;
  }
  const opened = async (scope: Scope, value = phone()) => {
    const { contact } = await resolve(scope, { phone: value });
    return { phone: value, contact, conversationId: await conversation(scope, contact.id) };
  };
  const linkRow = (conversationId: string, kind: ConversationTargetKind, targetId: string) => ({ conversationId, kind, targetId, idempotencyKey: `sintetico-${randomUUID()}` });

  async function sale(scope: Scope, input: { kind?: 'orcamento' | 'pedido' | 'venda'; ownerId?: string; posSaleId?: string } = {}) {
    const id = randomUUID();
    const kind = input.kind ?? 'venda';
    const status = { orcamento: 'rascunho', pedido: 'aberto', venda: 'confirmada' }[kind];
    const customer = await party(scope, null);
    await as(scope, async () => {
      const item = randomUUID();
      await admin.query("INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'SINTETICO', $4, 10.00, 'u1')", [item, scope.tenantId, scope.companyId, item]);
      await admin.query(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, origin, internal_notes)
        VALUES ($1, $2, $3, $4, $5, $6, $7, '2027-01-04', 10.00, 10.00, $8, $9, $10)`, [id, scope.tenantId, scope.companyId, kind, (sequence += 1), status, customer, input.ownerId ?? 'u1',
        input.posSaleId ? 'pdv' : 'manual', input.posSaleId ? posMirrorMarker(input.posSaleId) : null]);
      await admin.query("INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total) VALUES ($1, $2, $3, 1, $4, 'SINTETICO', 1, 10.00, 10.00)", [scope.tenantId, scope.companyId, id, item]);
    });
    return id;
  }

  beforeAll(async () => {
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    store = new PostgresLinksStore(database);
    service = new LinksService<unknown>(store);
    await admin.connect();
    for (const scope of [A, B, C]) {
      const id = randomUUID();
      queues.set(scope.companyId, id);
      await as(scope, async () => {
        await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1::uuid, $1::text, 'SINTETICO', 'active') ON CONFLICT DO NOTHING", [scope.tenantId]);
        await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1::uuid, $2, $1::text, 'SINTETICO', 'active') ON CONFLICT DO NOTHING", [scope.companyId, scope.tenantId]);
      });
      await rows(scope, "INSERT INTO public.inbox_queues (id, tenant_id, company_id, name, routing_mode, max_concurrent_per_agent, timezone, active) VALUES ($1, $2, $3, 'Fila SINTETICO', 'manual', 5, 'UTC', true)", id, scope.tenantId, scope.companyId);
    }
  });

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    // Do filho para o pai. Gatilhos de usuário desligados só nesta transação de limpeza, pelo dono das tabelas.
    const tables = ['inbox_conversation_links', 'inbox_audit_events', 'inbox_messages', 'inbox_conversation_labels', 'inbox_labels', 'inbox_conversations', 'inbox_contacts', 'inbox_queues',
      'fiscal_documents', 'fin_charges', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_categories', 'crm_opportunities', 'crm_stages', 'crm_pipelines', 'sales_document_items',
      'sales_documents', 'catalog_items', 'pos_sales', 'pos_cash_registers', 'pos_terminals', 'business_units', 'party_contacts', 'parties', 'companies'];
    for (const scope of [A, B, C]) await as(scope, async () => {
      await admin.query("SELECT set_config('dz23.business_unit_ids', (SELECT COALESCE(string_agg(id::text, ','), '') FROM public.business_units), true)");
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query("UPDATE public.inbox_contacts SET merged_into_id = NULL, merged_at = NULL WHERE merged_into_id IS NOT NULL");
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1 AND ${table === 'companies' ? 'id' : 'company_id'}::text = $2`, [scope.tenantId, scope.companyId]);
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    });
    for (const id of [A.tenantId, C.tenantId]) await admin.query('DELETE FROM public.tenants WHERE id = $1::uuid', [id]);
    await Promise.all([admin.end(), database.shutdown()]);
  });

  it('um cadastro idêntico liga; dois ficam ambíguos; nono dígito sugere; telefone do contato da empresa também vale', async () => {
    const one = await opened(A);
    const known = await party(A, `+${one.phone.slice(0, 2)} (${one.phone.slice(2, 4)}) ${one.phone.slice(4, 9)}-${one.phone.slice(9)}`);
    expect(await service.autoLinkContact(A, one.contact.id)).toMatchObject({ status: 'automatico', changed: true });
    expect((await service.timelineFor(ctx(), one.conversationId)).contact).toMatchObject({ partyLinkStatus: 'automatico', party: { partyId: known } });

    const two = await opened(A);
    await party(A, two.phone);
    await party(A, null, { contactPhone: two.phone });
    expect(await service.autoLinkContact(A, two.contact.id)).toMatchObject({ status: 'ambiguo' });
    expect(await rows(A, 'SELECT party_id, party_link_status FROM public.inbox_contacts WHERE id = $1', two.contact.id)).toEqual([{ party_id: null, party_link_status: 'ambiguo' }]);

    const three = await opened(A);
    const legacy = await party(A, null, { contactPhone: `${three.phone.slice(2, 4)} ${three.phone.slice(5)}` });
    expect(await service.autoLinkContact(A, three.contact.id)).toMatchObject({ status: 'sugerido' });
    expect((await service.suggestionsFor(ctx(), three.conversationId)).candidates).toMatchObject([{ partyId: legacy, match: 'nono_digito' }]);

    // O cadastro da empresa B com o mesmo telefone não conta para a A.
    const four = await opened(A);
    await party(B, four.phone);
    expect(await service.autoLinkContact(A, four.contact.id)).toMatchObject({ status: 'sem_vinculo' });
  });

  it('J-3: o aviso com telefone e BSUID junta sem perder conversa, etiqueta, responsável, mensagem nem trilha', async () => {
    const [value, stable] = [phone(), bsuid()];
    const byPhone = (await resolve(A, { phone: value })).contact;
    const byStable = (await resolve(A, { bsuid: stable })).contact;
    const [c1, c2] = [await conversation(A, byPhone.id, 'atendente-1', value), await conversation(A, byStable.id, 'atendente-2', stable)];
    const label = randomUUID();
    await rows(A, "INSERT INTO public.inbox_labels (id, tenant_id, company_id, name, color) VALUES ($1, $2, $3, $4, '#000000')", label, A.tenantId, A.companyId, `SINTETICO ${label}`);
    for (const id of [c1, c2]) {
      await rows(A, 'INSERT INTO public.inbox_conversation_labels (tenant_id, company_id, conversation_id, label_id) VALUES ($1, $2, $3, $4)', A.tenantId, A.companyId, id, label);
      await rows(A, `INSERT INTO public.inbox_messages (id, tenant_id, company_id, conversation_id, direction, kind, body, mentions, delivery_status, idempotency_key, created_at)
        VALUES ($1, $2, $3, $4, 'inbound', 'text', 'SINTETICO', '[]', 'accepted', $5, now())`, randomUUID(), A.tenantId, A.companyId, id, randomUUID());
      await rows(A, "INSERT INTO public.inbox_audit_events (id, tenant_id, company_id, conversation_id, actor_id, action, metadata, created_at) VALUES ($1, $2, $3, $4, 'u1', 'conversation.updated', '{}', now())", randomUUID(), A.tenantId, A.companyId, id);
    }
    const snapshot = () => rows(A, `SELECT c.id, c.assignee_actor_id, c.version,
        (SELECT count(*)::int FROM public.inbox_conversation_labels l WHERE l.conversation_id = c.id) AS labels, (SELECT count(*)::int FROM public.inbox_messages m WHERE m.conversation_id = c.id) AS messages,
        (SELECT count(*)::int FROM public.inbox_audit_events e WHERE e.conversation_id = c.id AND e.action = 'conversation.updated') AS events
      FROM public.inbox_conversations c WHERE c.id = ANY ($1::uuid[]) ORDER BY c.id`, [c1, c2]);
    const before = await snapshot();
    expect(await resolve(A, { phone: value, bsuid: stable })).toMatchObject({ outcome: 'unido', contact: { id: byPhone.id } });
    expect(await snapshot()).toEqual(before);
    expect(await rows(A, 'SELECT DISTINCT contact_id FROM public.inbox_conversations WHERE id = ANY ($1::uuid[])', [c1, c2])).toEqual([{ contact_id: byPhone.id }]);
    expect(await rows(A, 'SELECT merged_into_id FROM public.inbox_contacts WHERE id = $1', byStable.id)).toEqual([{ merged_into_id: byPhone.id }]);
    const trail = await rows(A, "SELECT conversation_id, metadata FROM public.inbox_audit_events WHERE action = 'contact.merged' AND conversation_id = ANY ($1::uuid[])", [c1, c2]);
    expect(trail).toHaveLength(2);
    expect(JSON.stringify(trail)).not.toContain(value);
    for (const input of [{ phone: value }, { bsuid: stable }, { phone: value, bsuid: stable }]) expect((await resolve(A, input)).contact.id).toBe(byPhone.id);
  });

  it('J-3: avisos simultâneos em qualquer mistura terminam num contato só', async () => {
    for (let round = 0; round < 8; round += 1) {
      const [value, stable] = [phone(), bsuid()];
      if (round % 2 === 0) for (const input of [{ phone: value }, { bsuid: stable }]) await conversation(A, (await resolve(A, input)).contact.id);
      const inputs = [{ phone: value, bsuid: stable }, { bsuid: stable }, { phone: value, bsuid: stable }, { phone: value }, { phone: value, bsuid: stable }];
      await Promise.all(inputs.map((input) => resolve(A, input)));
      await resolve(A, { phone: value, bsuid: stable });
      const alive = await rows(A, `SELECT c.id::text AS id FROM public.inbox_contacts c WHERE c.merged_into_id IS NULL
        AND EXISTS (SELECT 1 FROM public.inbox_contact_identities i WHERE i.contact_id = c.id AND i.replaced_at IS NULL AND i.value = ANY ($1::text[]))`, [value, stable]);
      expect(alive).toHaveLength(1);
      expect(await rows(A, 'SELECT count(*)::int AS n FROM public.inbox_contact_identities WHERE value = ANY ($1::text[]) AND replaced_at IS NULL', [value, stable])).toEqual([{ n: 2 }]);
      if (round % 2 === 0) expect(await rows(A, 'SELECT count(*)::int AS n FROM public.inbox_conversations WHERE contact_id = $1', alive[0]!.id)).toEqual([{ n: 2 }]);
    }
  });

  it('J-3: mesmo telefone com outro BSUID não junta, nem com dois avisos simultâneos', async () => {
    const [value, first, second] = [phone(), bsuid(), bsuid()];
    const old = (await resolve(A, { phone: value, bsuid: first })).contact;
    const thread = await conversation(A, old.id, 'atendente-1', value);
    const known = await party(A, value);
    await service.autoLinkContact(A, old.id);
    const results = await Promise.all([resolve(A, { phone: value, bsuid: second }), resolve(A, { phone: value, bsuid: second })]);
    const fresh = results[0]!.contact.id;
    expect(results.map((result) => result.contact.id)).toEqual([fresh, fresh]);
    expect(fresh).not.toBe(old.id);
    expect(await rows(A, 'SELECT contact_id, assignee_actor_id, provider_conversation_id FROM public.inbox_conversations WHERE id = $1', thread)).toEqual([{ contact_id: old.id, assignee_actor_id: 'atendente-1', provider_conversation_id: null }]);
    expect(await rows(A, 'SELECT external_id, phone, party_id FROM public.inbox_contacts WHERE id = $1', old.id)).toEqual([{ external_id: first, phone: null, party_id: known }]);
    expect(await rows(A, 'SELECT n.contact_id FROM public.inbox_contact_identities o JOIN public.inbox_contact_identities n ON n.id = o.replaced_by WHERE o.contact_id = $1', old.id)).toEqual([{ contact_id: fresh }]);
    expect(await service.autoLinkContact(A, fresh)).toMatchObject({ status: 'sugerido' });
  });

  it('a mesma identidade na empresa B é outro contato', async () => {
    const [value, stable] = [phone(), bsuid()];
    const inA = (await resolve(A, { phone: value, bsuid: stable })).contact;
    const inB = (await resolve(B, { phone: value, bsuid: stable })).contact;
    expect(inB.id).not.toBe(inA.id);
    expect((await resolve(C, { bsuid: stable })).contact.id).not.toBe(inA.id);
  });

  it('dez pedidos simultâneos do mesmo vínculo, com a mesma chave ou não: 1 vínculo e 1 evento', async () => {
    const { conversationId } = await opened(A);
    const target = await sale(A);
    const same = linkRow(conversationId, 'venda', target);
    const results = await Promise.all(Array.from({ length: 10 }, (_, index) => service.linkConversation(ctx(), index % 2 ? same : linkRow(conversationId, 'venda', target))));
    expect(new Set(results.map((row) => row.id)).size).toBe(1);
    expect(await rows(A, 'SELECT count(*)::int AS n FROM public.inbox_conversation_links WHERE conversation_id = $1', conversationId)).toEqual([{ n: 1 }]);
    expect(await rows(A, "SELECT count(*)::int AS n FROM public.inbox_audit_events WHERE conversation_id = $1 AND action = 'conversation.link_created'", conversationId)).toEqual([{ n: 1 }]);
    await service.unlinkConversation(ctx(), { conversationId, linkId: results[0]!.id });
    expect(await rows(A, 'SELECT unlinked_by FROM public.inbox_conversation_links WHERE conversation_id = $1', conversationId)).toEqual([{ unlinked_by: 'u1' }]);
  });

  it('alvos reais: oportunidade, orçamento, pedido, venda, cobrança e nota; outra empresa e colega → 404', async () => {
    const { conversationId } = await opened(A);
    const own = ctx({ access: { ...FULL, grants: FULL.grants.map((grant) => ({ ...grant, ownOnly: grant.resource !== 'inbox' })) } });
    const seeds: Array<[ConversationTargetKind, (scope: Scope, ownerId: string) => Promise<string>]> = [
      ['oportunidade', opportunity], ['orcamento', (scope, ownerId) => sale(scope, { kind: 'orcamento', ownerId })], ['pedido', (scope, ownerId) => sale(scope, { kind: 'pedido', ownerId })],
      ['venda', (scope, ownerId) => sale(scope, { ownerId })], ['cobranca', charge], ['nota', invoice],
    ];
    for (const [kind, seed] of seeds) {
      await expect(service.linkConversation(own, linkRow(conversationId, kind, await seed(A, 'u1'))), kind).resolves.toMatchObject({ kind });
      for (const id of [await seed(A, 'colega'), await seed(B, 'u1'), randomUUID()]) await expect(service.linkConversation(own, linkRow(conversationId, kind, id)), kind).rejects.toMatchObject({ code: 'INBOX_LINK_TARGET_NOT_FOUND', statusCode: 404 });
    }
    expect((await service.timelineFor(own, conversationId)).links.map((row) => row.kind).sort()).toEqual(['cobranca', 'nota', 'oportunidade', 'orcamento', 'pedido', 'venda']);
  });

  it('PONTOS-W2: dez pessoas escolhendo oportunidades diferentes ao mesmo tempo: fica uma só, e a empresa B não a vê', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { conversationId } = await opened(A);
      const options = await Promise.all(Array.from({ length: 10 }, () => opportunity(A, 'u1')));
      await Promise.all(options.map((opportunityId, index) => service.chooseOpportunity(ctx({ actorId: `u${index}` }), { conversationId, opportunityId })));
      const active = await rows(A, 'SELECT target_id::text AS id FROM public.inbox_conversation_links WHERE conversation_id = $1 AND unlinked_at IS NULL', conversationId);
      expect(active).toHaveLength(1);
      expect((await service.timelineFor(ctx({ actorId: 'colega' }), conversationId)).links.map((link) => link.targetId)).toEqual([active[0]!.id]);
      await expect(service.chooseOpportunity(ctx({ scope: B }), { conversationId, opportunityId: null })).rejects.toMatchObject({ statusCode: 404 });
      await expect(service.chooseOpportunity(ctx(), { conversationId, opportunityId: await opportunity(B, 'u1') })).rejects.toMatchObject({ code: 'INBOX_LINK_TARGET_NOT_FOUND' });
      const trail = await rows(A, `SELECT action, count(*)::int AS n FROM public.inbox_audit_events WHERE conversation_id = $1 AND action LIKE 'conversation.link_%' GROUP BY action ORDER BY action`, conversationId);
      expect(trail).toEqual([{ action: 'conversation.link_created', n: 10 }, { action: 'conversation.link_removed', n: 9 }]);
    }
  });

  it('unidade: venda do caixa só para quem é da unidade; o dono vê; lista vazia = só sem unidade', async () => {
    const { conversationId } = await opened(A);
    const [mine, other] = [randomUUID(), randomUUID()];
    for (const [index, id] of [mine, other].entries()) await rows(A, "INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'Unidade SINTETICO', 'ACTIVE', 'teste:f7a1', now(), now())", id, A.tenantId, A.companyId, `U${index}`);
    const target = await sale(A, { posSaleId: await posSale(A, other) });
    const loose = await sale(A, { posSaleId: await posSale(A, null) });
    for (const units of [[], [mine], 'all' as const]) await expect(service.linkConversation(ctx({ businessUnitIds: units }), linkRow(conversationId, 'venda', target))).rejects.toMatchObject({ statusCode: 404 });
    await service.linkConversation(ctx({ businessUnitIds: [other] }), linkRow(conversationId, 'venda', target));
    await service.linkConversation(ctx(), linkRow(conversationId, 'venda', loose));
    expect((await service.timelineFor(ctx({ businessUnitIds: [mine] }), conversationId)).links.map((row) => row.targetId)).toEqual([loose]);
    const owner = await service.timelineFor(ctx({ actorId: 'dona', access: { ...FULL, isOwner: true, grants: [] }, businessUnitIds: [] }), conversationId);
    expect(owner.links).toHaveLength(2);
    expect(owner.partial).toBe(false);
  });

  it('empresa B e outro inquilino não leem nem gravam; sem empresa, nada; DELETE e UPDATE fora da coluna → 42501', async () => {
    const { contact, conversationId } = await opened(A);
    await service.linkConversation(ctx(), linkRow(conversationId, 'venda', await sale(A)));
    for (const table of ['inbox_contact_identities', 'inbox_conversation_links']) {
      const seen = (scope: Scope) => database.withTenantScope(scope, async (tx) => Number((await tx.execute(`SELECT count(*)::int AS n FROM public.${table} WHERE company_id = '${A.companyId}'`)).rows[0]!.n));
      expect(await seen(A), table).toBeGreaterThan(0);
      expect(await seen(B), table).toBe(0);
      expect(await seen(C), table).toBe(0);
      expect((await database.getClient().execute(`SELECT 1 FROM public.${table}`)).rows, table).toEqual([]);
      for (const statement of [`DELETE FROM public.${table}`, `TRUNCATE public.${table}`, `UPDATE public.${table} SET tenant_id = tenant_id`]) expect(await appError(A, statement), statement).toBe('42501');
    }
    expect(await appError(B, `INSERT INTO public.inbox_contact_identities (tenant_id, company_id, contact_id, channel, kind, value, source) VALUES ('${A.tenantId}', '${A.companyId}', '${contact.id}', 'meta_whatsapp', 'bsuid', 'BR.x', 'aviso')`)).toBe('42501');
    expect(await appError(B, `INSERT INTO public.inbox_contact_identities (tenant_id, company_id, contact_id, channel, kind, value, source) VALUES ('${B.tenantId}', '${B.companyId}', '${contact.id}', 'meta_whatsapp', 'bsuid', 'BR.x', 'aviso')`)).toBe('23503');
    await expect(service.timelineFor(ctx({ scope: B }), conversationId)).rejects.toMatchObject({ statusCode: 404 });
    const foreign = await party(B, null);
    await expect(service.linkContact(ctx(), { conversationId, partyId: foreign })).rejects.toMatchObject({ code: 'INBOX_LINK_PARTY_NOT_FOUND' });
    expect(await appError(A, `UPDATE public.inbox_contacts SET party_id = '${foreign}', party_link_status = 'confirmado', party_linked_by = 'x', party_linked_at = now() WHERE id = '${contact.id}'`)).toBe('23503');
    // R-F7-03 no banco: dúvida nunca guarda cadastro.
    expect(await appError(A, `UPDATE public.inbox_contacts SET party_id = '${await party(A, null)}', party_link_status = 'ambiguo' WHERE id = '${contact.id}'`)).toBe('23514');
  });

  it('vínculo desligado não volta a ligar pela aplicação', async () => {
    const { conversationId } = await opened(A);
    const link = await service.linkConversation(ctx(), linkRow(conversationId, 'venda', await sale(A)));
    await service.unlinkConversation(ctx(), { conversationId, linkId: link.id });
    expect(await appError(A, `UPDATE public.inbox_conversation_links SET unlinked_at = NULL, unlinked_by = NULL WHERE id = '${link.id}'`)).toBe('23514');
  });

  it('anonimizar ou arquivar o cliente não quebra a conversa', async () => {
    const { phone: value, contact, conversationId } = await opened(A);
    const known = await party(A, value, { name: 'Maria SINTETICA' });
    await service.autoLinkContact(A, contact.id);
    await rows(A, 'UPDATE public.parties SET active = false WHERE id = $1', known);
    expect((await service.timelineFor(ctx(), conversationId)).contact!.party).toMatchObject({ state: 'arquivado' });
    await rows(A, "UPDATE public.parties SET anonymized_at = now(), name = 'Titular anonimizado SINTETICO', mobile = NULL WHERE id = $1", known);
    const view = await service.timelineFor(ctx(), conversationId);
    expect(view.contact!.party).toMatchObject({ partyId: known, state: 'anonimizado' });
    expect(JSON.stringify(view)).not.toContain('Maria');
    expect((await resolve(A, { phone: value })).contact.id).toBe(contact.id);
  });

  it('ligação inicial na empresa C: contagem do plano, simulação sem gravar e segunda rodada sem mudança', async () => {
    const [p1, p2, p3, p4, p5] = [phone(), phone(), phone(), phone(), phone()];
    for (const value of [p1, p2, p3, p3, `${p4.slice(0, 4)}${p4.slice(5)}`]) await party(C, value);
    // Contatos como os que o código antigo gravou: sem identidade.
    for (const value of [p1, p2, p3, p4, p5]) await rows(C, "INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone, created_at, updated_at) VALUES ($1, $2, $3, 'meta_whatsapp', $4, 'SINTETICO', $4, now(), now())", randomUUID(), C.tenantId, C.companyId, value);
    const state = () => rows(C, 'SELECT id, party_id, party_link_status, updated_at FROM public.inbox_contacts ORDER BY id');
    const before = await state();
    const known = before.filter((row) => row.party_link_status === 'sem_vinculo').length - 5;
    const counts = { automatico: 2, ambiguo: 1, sugerido: 1, sem_vinculo: 1 + known, confirmado: 0, recusado: 0 };
    expect(await backfillContacts(store, C, { dryRun: true, batchSize: 2 })).toEqual({ total: 5 + known, changed: 4, identitiesAdded: 5, counts });
    expect(await state()).toEqual(before);
    expect(await backfillContacts(store, C, { dryRun: false, batchSize: 2 })).toEqual({ total: 5 + known, changed: 4, identitiesAdded: 5, counts });
    const after = await state();
    expect(await backfillContacts(store, C, { dryRun: false, batchSize: 2 })).toEqual({ total: 5 + known, changed: 0, identitiesAdded: 0, counts });
    expect(await state()).toEqual(after);
  });

  it('down recusa fora de transação e com dado; up → down → up preenche as identidades igual ao código', async () => {
    const guard = downSql.slice(downSql.indexOf('DO $f7a1_down$'), downSql.lastIndexOf('SET LOCAL search_path'));
    const errorOf = (work: Promise<unknown>) => work.then(() => 'sem erro', (error: PgError) => error.message);
    expect(await errorOf(admin.query(guard))).toContain('DOWN_NOT_IN_TRANSACTION');
    await admin.query('BEGIN');
    expect(await errorOf(admin.query(downSql))).toContain('DZ23_F7_VINCULOS_ATENDIMENTO_DOWN_COM_DADOS');
    await admin.query('ROLLBACK');

    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.inbox_contacts NO FORCE ROW LEVEL SECURITY');
      await admin.query('DELETE FROM public.inbox_conversation_links');
      await admin.query('DELETE FROM public.inbox_contact_identities');
      await admin.query("UPDATE public.inbox_contacts SET party_id = NULL, party_link_status = 'sem_vinculo', party_linked_by = NULL, party_linked_at = NULL, merged_into_id = NULL, merged_at = NULL");
      const cases = [
        ['meta_whatsapp', '+5511970000001', null], ['meta_whatsapp', 'BR.999000111', null], ['meta_whatsapp', 'manual-sintetico', '+5511970000002'],
        ['evolution', '5511970000003@s.whatsapp.net', null], ['evolution', '112233@lid', null], ['web_chat', 'sessao-sintetica', '+5511970000004'],
      ] as const;
      for (const [channel, externalId, value] of cases) await admin.query("INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone, created_at, updated_at) VALUES ($1, 'ciclo', 'ciclo', $2, $3, 'SINTETICO', $4, now(), now())", [randomUUID(), channel, externalId, value]);
      const exists = async () => (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_catalog.pg_class WHERE relname IN ('inbox_contact_identities', 'inbox_conversation_links')")).rows[0]!.n;
      const columns = async () => (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_catalog.pg_attribute WHERE attrelid = 'public.inbox_contacts'::regclass AND attnum > 0 AND NOT attisdropped AND attname ~ '^(party_|merged_)'")).rows[0]!.n;
      await admin.query('ALTER TABLE public.inbox_contacts FORCE ROW LEVEL SECURITY');
      await admin.query(downSql);
      expect([await exists(), await columns()]).toEqual([0, 0]);
      await admin.query(upSql);
      expect([await exists(), await columns()]).toEqual([2, 6]);
      const filled = (await admin.query("SELECT channel, kind, value FROM public.inbox_contact_identities WHERE tenant_id = 'ciclo' ORDER BY channel, kind, value")).rows;
      const expected = cases.flatMap(([channel, externalId, value]) => derivedIdentities(channel, externalId, value).map((identity) => ({ channel, ...identity })));
      expect(filled).toHaveLength(expected.length);
      expect(filled).toEqual(expect.arrayContaining(expected));
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  /* Sementes dos alvos: o mínimo que o banco aceita. */
  async function opportunity(scope: Scope, ownerId: string) {
    const [pipeline, stage, id] = [randomUUID(), randomUUID(), randomUUID()];
    await rows(scope, 'INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', pipeline, scope.tenantId, scope.companyId, `Funil SINTETICO ${pipeline}`);
    await rows(scope, "INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, kind) VALUES ($1, $2, $3, $4, 'Novo', 'aberta')", stage, scope.tenantId, scope.companyId, pipeline);
    await rows(scope, "INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, title, owner_id) VALUES ($1, $2, $3, $4, $5, 'SINTETICO', $6)", id, scope.tenantId, scope.companyId, pipeline, stage, ownerId);
    return id;
  }
  async function charge(scope: Scope, ownerId: string) {
    const [category, document, installment, id] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await as(scope, async () => {
      await admin.query("INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, $3, $4, 'receita', 'receita_bruta', 'teste:f7a1')", [category, scope.tenantId, scope.companyId, `SINTETICO ${category}`]);
      await admin.query("INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, total_cents, installments_count, owner_id, created_by) VALUES ($1, $2, $3, 'receber', 'SINTETICO', '2027-01-04', 9980, 1, $4, 'teste:f7a1')", [document, scope.tenantId, scope.companyId, ownerId]);
      await admin.query("INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, 9980, 'teste:f7a1')", [scope.tenantId, scope.companyId, document, category]);
      await admin.query("INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by) VALUES ($1, $2, $3, $4, 1, '2027-01-20', 9980, $5, 'teste:f7a1')", [installment, scope.tenantId, scope.companyId, document, ownerId]);
      await admin.query("INSERT INTO public.fin_charges (id, tenant_id, company_id, installment_id, kind, provider, simulated, status, amount_cents, description, terms, payer, public_token_hash, idempotency_key, created_by) VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', true, 'criando', 9980, 'SINTETICO', '{}', '{}', $5, $6, 'teste:f7a1')", [id, scope.tenantId, scope.companyId, installment, (randomUUID() + randomUUID()).replaceAll('-', ''), randomUUID()]);
    });
    return id;
  }
  async function invoice(scope: Scope, ownerId: string) {
    const id = randomUUID();
    const reference = id.replaceAll('-', '');
    const hash = `${reference}${reference}`;
    await as(scope, async () => {
      // Nota do modelo antigo: a escrita está fechada desde a F4; só a semente do teste passa por cima.
      await admin.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER USER');
      await admin.query("INSERT INTO public.fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status, provider_http_status, canonical_status, origin_owner_id, created_by, created_at, updated_at) VALUES ($1, $2, $3, 'nfe', $4, $5, $5, 'processando', 202, 'processando', $6, $6, now(), now())", [id, scope.tenantId, scope.companyId, reference, hash, ownerId]);
      await admin.query('ALTER TABLE public.fiscal_documents ENABLE TRIGGER USER');
    });
    return id;
  }
  async function posSale(scope: Scope, unit: string | null) {
    const [terminal, register, id] = [randomUUID(), randomUUID(), randomUUID()];
    await as(scope, async () => {
      await admin.query("SELECT set_config('dz23.business_unit_ids', $1, true)", [unit ?? '']);
      await admin.query("INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, $4, 'Caixa SINTETICO', $5, 'teste:f7a1', 'teste:f7a1')", [terminal, scope.tenantId, scope.companyId, unit, `A1-${terminal.slice(0, 6).toUpperCase()}`]);
      await admin.query("INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by) VALUES ($1, $2, $3, $4, $5, 'SINTETICO', 'fechado', 0, 0, now(), 'u1')", [register, scope.tenantId, scope.companyId, unit, terminal]);
      await admin.query("INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, discount, subtotal, total, status, discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, 'concluida', 0, 0, 0, 0, now(), 'u1')", [id, scope.tenantId, scope.companyId, unit, register, terminal]);
    });
    return id;
  }
});
