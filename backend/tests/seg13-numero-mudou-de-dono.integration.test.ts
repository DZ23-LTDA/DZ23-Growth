import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { findCustomerByChannelPhone } from '../api/src/commercial-context/channel-customer.js';
import { postgresCommercialContextReaders } from '../api/src/commercial-context/commercial-context.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { SofiaReading } from '../api/src/ai/sofia/enterprise/sofia-reading.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository, OmnichannelService } from '../api/src/omnichannel/index.js';
import { formerOwnersOf } from '../api/src/omnichannel/number-changed.js';
import { PrivacyEraseJobs, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { privacyEraseOperationsJob } from '../api/src/privacy/subject-requests/erase-jobs.job.js';
import { eraseConversations } from '../api/src/privacy/subject-requests/party-conversations.eraser.js';
import { conversationsOfParty, withCopies } from '../api/src/privacy/subject-requests/party-conversations.finder.js';
import { holdReached, reachItems } from '../api/src/privacy/subject-requests/legal-hold-reach.js';
import { inboxConversationLinks } from '../api/src/reports/indicators/inbox-customer-link.js';
import { postgresOperationalListsReader } from '../api/src/reports/library/operational-lists.reader.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteLegalHolds } from './helpers/legal-hold-cleanup.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * SEG-13 no Postgres real: o número que mudou de dono. Tudo o que era do dono anterior sai do número e continua guardado e ligado a ele: o
 * pedido do titular ainda acha as conversas dele, e o de quem usa o número hoje não mexe nelas.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const tenantId = randomUUID();
const A = { tenantId, companyId: randomUUID() };
const B = { tenantId, companyId: randomUUID() };
type Scope = typeof A;
const number = '5511988776655';
const access = { isOwner: true, grants: PRESET_PROFILES.dono.grants, profileId: 'dono' } as unknown as EffectiveAccess;
const TABLES = ['privacy_erase_doubts', 'privacy_erase_jobs', 'party_contacts', 'parties', 'inbox_channel_outbox', 'inbox_messages', 'inbox_audit_events', 'inbox_conversations', 'inbox_contacts', 'inbox_queues', 'sofia_human_queue', 'sofia_conversation_log',
  'sofia_response_evaluations', 'workspace_activity_events', 'workspace_records'];

describeWithDatabase('SEG-13: número que mudou de dono no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let channels: OmnichannelService;
  let queues: Map<Scope, string>;

  const actAs = async (scope: Scope) => { await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [scope.tenantId, scope.companyId]); };
  const rows = async (scope: Scope, text: string, values: unknown[] = []) => { await actAs(scope); return (await admin.query(text, values)).rows as Array<Record<string, unknown>>; };
  const cleanup = async () => {
    await deleteLegalHolds(admin, [A, B]);
    // A trilha das conversas só recebe linha nova: a limpeza do teste desliga a guarda dentro da transação, que a devolve ligada se algo falhar.
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.inbox_audit_events DISABLE TRIGGER trg_inbox_audit_events_append_only');
      for (const scope of [A, B]) for (const table of TABLES) await rows(scope, `DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
      await admin.query('ALTER TABLE public.inbox_audit_events ENABLE TRIGGER trg_inbox_audit_events_append_only');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  const party = async (scope: Scope, name: string, phone: string | null) => {
    const id = randomUUID();
    await rows(scope, `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, active, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, true, 'dona', 'dona', 'dona')`, [id, scope.tenantId, scope.companyId, name, phone]);
    return id;
  };
  const record = async (resource: string, data: Record<string, unknown>) => {
    const id = randomUUID();
    await rows(A, "INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, $5::jsonb, 'sofia', 'sofia')", [id, tenantId, A.companyId, resource, JSON.stringify(data)]);
    return id;
  };
  const receive = (scope: Scope, id: string, displayName: string, from = number) => channels.ingest(scope, 'meta_whatsapp', queues.get(scope)!, {
    providerMessageId: `${id}.${tenantId}`, idempotencyKey: `chave-${id}-0000000000`, sender: { externalId: from, phone: from, displayName }, kind: 'text', body: `texto ${id}`, occurredAt: new Date(),
  });
  const customer = () => findCustomerByChannelPhone(postgresCommercialContextReaders(database), { scope: A, actorId: 'dona', access, contactId: number });
  const targets = (partyId: string) => database.withTenantScope(A, (tx) => conversationsOfParty(tx, A, partyId));

  beforeAll(async () => {
    await admin.connect();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [tenantId, `seg13-${tenantId}`]);
    for (const { companyId } of [A, B]) await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [companyId, tenantId, `seg13-${companyId}`]);
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    channels = new OmnichannelService(new DrizzleOmnichannelRepository(database));
  });
  beforeEach(async () => {
    await cleanup();
    queues = new Map([[A, randomUUID()], [B, randomUUID()]]);
    for (const [scope, id] of queues) await rows(scope, "INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [id, scope.tenantId, scope.companyId]);
  });
  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function office() {
    const marina = await party(A, 'Marina Alves', '(11) 98877-6655');
    const rosa = await party(A, 'Rosa Lima', '(11) 97766-5544');
    const old = await receive(A, 'm1', 'Marina');
    const others = [await receive(A, 'r1', 'Rosa', '5511977665544'), await receive(B, 'b1', 'Marina da outra empresa')];
    const thread = await record('whatsapp', { recordType: 'inbox_thread', customer: 'Marina Alves', customerId: marina, contactWaId: number, provider: 'meta_whatsapp', tags: [`wa:${number}`, 'vip'], messages: [{ id: 'wamid.x', body: 'segredo' }] });
    const task = await record('tasks', { title: 'Ligar para Marina', contactWaId: number, messageId: `m1.${tenantId}` });
    const typed = await record('whatsapp', { recordType: 'inbox_thread', contactWaId: number, provider: 'public_api', messages: [] });
    const [message] = await rows(A, "INSERT INTO public.inbox_messages (id, tenant_id, company_id, conversation_id, direction, body, delivery_status, idempotency_key) VALUES ($1, $2, $3, $4, 'outbound', 'boleto da Marina', 'queued', 'fila') RETURNING id", [randomUUID(), tenantId, A.companyId, old.conversationId]);
    const outbox = randomUUID();
    await rows(A, "INSERT INTO public.inbox_channel_outbox (id, tenant_id, company_id, message_id, effect, correlation_id) VALUES ($1, $2, $3, $4, 'outbound_send', $5)", [outbox, tenantId, A.companyId, message!.id, randomUUID()]);
    await rows(A, "INSERT INTO public.sofia_human_queue (tenant_id, company_id, project, contact_wa_id, contact_name, message_id, message_text, reason) VALUES ($1, $2, 'p', $3, 'Marina', $4, 'segredo', 'error')", [tenantId, A.companyId, number, `fila.${tenantId}`]);
    return { marina, rosa, old, others, thread, task, typed, outbox, messageId: String(message!.id) };
  }

  it('separa conversas, tarefas, fila e registros do número; as outras conversas, a outra empresa e o número só digitado ficam', async () => {
    const { marina, old, others, thread, task, typed, outbox, messageId } = await office();
    expect(await customer()).toMatchObject({ id: marina });
    await expect(channels.numberChanged(A, old.conversationId, 'ana')).resolves.toEqual({ conversations: 1, unsentMessages: 1, partiesWithNumber: [{ id: marina, name: 'Marina Alves' }], undoUntil: expect.any(String) });

    const again = await receive(A, 'm2', 'João');
    expect(again.conversationId).not.toBe(old.conversationId);
    expect(again.contactId).not.toBe(old.contactId);
    // O cadastro ainda tem o número, e mesmo assim não identifica quem escreve por ele hoje.
    expect(await customer()).toBeNull();

    expect(await rows(A, 'SELECT status, reason_code FROM public.inbox_channel_outbox WHERE id = $1', [outbox])).toEqual([{ status: 'dead_letter', reason_code: 'INBOX_NUMBER_CHANGED' }]);
    const repository = new DrizzleOmnichannelRepository(database);
    await expect(repository.loadOutboundDispatch({ scope: A, id: outbox, messageId })).resolves.toBeUndefined();
    const recipient = await repository.findConversationRecipient(A, old.conversationId);
    expect(recipient).toMatchObject({ recipient: { externalId: expect.stringMatching(/^anterior:/u) } });
    expect(recipient!.recipient).not.toHaveProperty('phone');

    const records = new Map((await rows(A, 'SELECT id::text AS id, data FROM public.workspace_records WHERE tenant_id = $1', [tenantId])).map((row) => [row.id, row.data as Record<string, unknown>]));
    expect(records.get(thread)).toMatchObject({ contactWaId: expect.stringMatching(/^anterior:/u), tags: ['vip'], messages: [{ id: 'wamid.x', body: 'segredo' }] });
    expect(records.get(task)).toMatchObject({ contactWaId: expect.stringMatching(/^anterior:/u), title: 'Ligar para Marina' });
    expect(records.get(typed)).toMatchObject({ contactWaId: number });
    expect(await rows(A, 'SELECT status, contact_wa_id LIKE $2 AS archived, message_text FROM public.sofia_human_queue WHERE tenant_id::text = $1', [tenantId, 'anterior:%'])).toEqual([{ status: 'dismissed', archived: true, message_text: 'segredo' }]);
    for (const [scope, other] of [[A, others[0]!], [B, others[1]!]] as const) {
      expect(await rows(scope, 'SELECT status, version::int AS version FROM public.inbox_conversations WHERE id = $1', [other.conversationId])).toEqual([{ status: 'open', version: 1 }]);
    }
    const [event] = await rows(A, "SELECT actor_id, metadata FROM public.inbox_audit_events WHERE tenant_id = $1 AND action = 'conversation.number_changed' AND conversation_id = $2", [tenantId, old.conversationId]);
    expect(event).toMatchObject({ actor_id: 'ana', metadata: { partyIds: [marina], conversations: 1, records: 2, unsent: 1 } });
    expect(JSON.stringify(event)).not.toContain('988776655');
  });

  it('repetir não muda nada; conversa de grupo e de outra empresa são recusadas', async () => {
    const { old, others } = await office();
    await channels.numberChanged(A, old.conversationId, 'ana');
    await expect(channels.numberChanged(A, old.conversationId, 'ana')).rejects.toMatchObject({ code: 'INBOX_NUMBER_CHANGED' });
    await expect(channels.numberChanged(A, others[1]!.conversationId, 'ana')).rejects.toMatchObject({ code: 'INBOX_NUMBER_REQUIRED' });
    const group = await channels.ingest(A, 'meta_whatsapp', queues.get(A)!, { providerMessageId: `g.${tenantId}`, idempotencyKey: 'chave-grupo-0000000000', sender: { externalId: '120363041234567890@g.us' }, kind: 'text', body: 'oi', occurredAt: new Date() });
    await expect(channels.numberChanged(A, group.conversationId, 'ana')).rejects.toMatchObject({ code: 'INBOX_NUMBER_REQUIRED' });
  });

  it('o pedido de cada pessoa alcança só as conversas dela, antes e depois de o cadastro ser corrigido', async () => {
    const { marina, old, thread, task } = await office();
    await channels.numberChanged(A, old.conversationId, 'ana');
    const again = await receive(A, 'm2', 'João');
    // O cadastro ainda traz o número: a conversa nova pode ser de outra pessoa e espera a decisão de quem trata o pedido.
    const before = await targets(marina);
    expect(before.conversationIds).toEqual([old.conversationId]);
    expect([...before.recordIds].sort()).toEqual([task, thread].sort());
    expect(before.phones.size).toBe(0);
    expect(before.doubts.filter((item) => item.conversationIds.length > 0)).toMatchObject([{ reason: 'numero_parecido', conversationIds: [again.conversationId] }]);

    await rows(A, "UPDATE public.parties SET phone = '(11) 96655-4433' WHERE id = $1", [marina]);
    const joao = await party(A, 'João', '(11) 98877-6655');
    expect(await customer()).toMatchObject({ id: joao });
    const [ofMarina, ofJoao] = [await targets(marina), await targets(joao)];
    expect(ofMarina.conversationIds).toEqual([old.conversationId]);
    expect(ofMarina.doubts).toEqual([]);
    expect(ofJoao.conversationIds).toEqual([again.conversationId]);
    expect(ofJoao.recordIds).toEqual([]);
    expect(ofJoao.doubts.filter((item) => item.conversationIds.includes(old.conversationId))).toMatchObject([{ reason: 'outro_cadastro' }]);

    const links = await database.withTenantScope(A, (tx) => inboxConversationLinks(tx, A));
    expect(links.find((item) => item.id === old.conversationId)).toMatchObject({ customerId: null, candidateIds: [] });
    expect(links.find((item) => item.id === again.conversationId)).toMatchObject({ customerId: joao });
  });

  it('o processo do dono anterior continua guardando a conversa que saiu do número', async () => {
    const { marina, old } = await office();
    await channels.numberChanged(A, old.conversationId, 'ana');
    await rows(A, 'UPDATE public.parties SET phone = NULL WHERE id = $1', [marina]);
    const people = await database.withTenantScope(A, async (tx) => (await holdReached(tx, A, await reachItems(tx, A, { conversationIds: [old.conversationId], recordIds: [] }))).people);
    expect(people).toEqual([marina]);
  });

  /** O processo como a tela o registra, com os números antigos que a pessoa informou. */
  const hold = (partyId: string, previousPhones: string[]) => database.withTenantScope(A, (tx) => drizzlePrivacySubjectsStore(database)
    .insertLegalHold(tx, A, { partyId, reason: 'processo_judicial', reference: null, previousPhones, actorId: 'dona' }));
  const reach = (conversationId: string) => database.withTenantScope(A, async (tx) => holdReached(tx, A, await reachItems(tx, A, { conversationIds: [conversationId], recordIds: [] })));

  it('processo registrado depois da troca, pelo número, segura a conversa antiga de todos os donos, e a separação do atendimento continua', async () => {
    const [marina, joao] = [await party(A, 'Marina Alves', null), await party(A, 'João', null)];
    const old = await receive(A, 'm1', 'Marina');
    await channels.numberChanged(A, old.conversationId, 'ana');
    const second = await receive(A, 'm2', 'João');
    await channels.numberChanged(A, second.conversationId, 'ana');
    const third = await receive(A, 'm3', 'Outra pessoa');
    expect(await reach(old.conversationId)).toEqual({ people: [], held: false });
    await hold(marina, ['(11) 98877-6655']);
    for (const { conversationId } of [old, second, third]) expect(await reach(conversationId)).toEqual({ people: [marina], held: true });
    await hold(joao, ['(11) 98877-6655']);
    for (const { conversationId } of [old, second, third]) expect(await reach(conversationId)).toEqual({ people: [marina, joao].sort(), held: true });
    // Outro número não é alcançado, e o atendimento segue separado.
    expect(await reach((await receive(A, 'r1', 'Rosa', '5511977665544')).conversationId)).toEqual({ people: [], held: false });
    expect((await receive(A, 'm4', 'Outra pessoa')).conversationId).toBe(third.conversationId);
  });

  it('desfazer devolve tudo ao número como estava, menos a mensagem cancelada, com quem e quando na trilha', async () => {
    const { marina, old, thread, task, outbox } = await office();
    const state = async () => ({
      contacts: await rows(A, 'SELECT id, external_id, phone, display_name FROM public.inbox_contacts WHERE tenant_id = $1 ORDER BY id', [tenantId]),
      conversations: await rows(A, 'SELECT id, provider_conversation_id, status, resolved_at, contact_id FROM public.inbox_conversations WHERE tenant_id = $1 ORDER BY id', [tenantId]),
      records: await rows(A, "SELECT id, data - 'tags' AS data, ARRAY(SELECT jsonb_array_elements_text(COALESCE(data -> 'tags', '[]')) ORDER BY 1) AS tags FROM public.workspace_records WHERE tenant_id = $1 ORDER BY id", [tenantId]),
      queue: await rows(A, 'SELECT id, contact_wa_id, status FROM public.sofia_human_queue WHERE tenant_id::text = $1 ORDER BY id', [tenantId]),
    });
    const before = await state();
    await channels.numberChanged(A, old.conversationId, 'ana');
    expect(await channels.listNumberChanges(A)).toMatchObject({ recent: 1, items: [{ conversationId: old.conversationId, changedBy: 'ana', conversations: 1, canUndo: true }] });
    expect(await channels.listNumberChanges(B)).toEqual({ recent: 0, items: [] });
    await expect(channels.undoNumberChange(B, old.conversationId, 'bia')).rejects.toMatchObject({ code: 'INBOX_NUMBER_UNDO_UNAVAILABLE' });
    await expect(channels.undoNumberChange(A, old.conversationId, 'bia')).resolves.toEqual({ conversations: 1 });
    const after = await state();
    // Tarefa sem etiqueta passa a ter a lista vazia; o resto é igual.
    expect(after).toEqual(before);
    expect(after.records.map((row) => row.id)).toEqual(expect.arrayContaining([thread, task]));
    expect(await customer()).toMatchObject({ id: marina });
    expect((await receive(A, 'm2', 'Marina')).conversationId).toBe(old.conversationId);
    expect(await rows(A, 'SELECT status FROM public.inbox_channel_outbox WHERE id = $1', [outbox])).toEqual([{ status: 'dead_letter' }]);
    const [event] = await rows(A, "SELECT actor_id, metadata FROM public.inbox_audit_events WHERE tenant_id = $1 AND action = 'conversation.number_change_undone'", [tenantId]);
    expect(event).toMatchObject({ actor_id: 'bia', metadata: { conversations: 1, records: 2 } });
    expect(JSON.stringify(event)).not.toContain('988776655');
    // O que era preciso para desfazer não fica guardado depois.
    expect(await rows(A, 'SELECT undone_by, restore FROM public.inbox_number_changes WHERE tenant_id = $1', [tenantId])).toEqual([{ undone_by: 'bia', restore: null }]);
    await expect(channels.undoNumberChange(A, old.conversationId, 'bia')).rejects.toMatchObject({ code: 'INBOX_NUMBER_UNDO_UNAVAILABLE' });
  });

  it('a leitura da Sofia deixa de fora o que era do dono anterior e volta a ver depois de desfeita; a da equipe vê sempre', async () => {
    const { old, thread, task } = await office();
    const repository = new WorkspaceRecordsRepository(database);
    const list = async (from: Pick<SofiaReading, 'list'>) => (await Promise.all((['whatsapp', 'tasks'] as const).map((resource) => from.list({ ...A, resource, page: 1, pageSize: 1 }))))
      .flatMap((result) => [...result.items.map((item) => item.id), `total ${result.total}`]);
    const [sofia, team] = [new SofiaReading(repository), repository];
    const everything = await list(team);
    await channels.numberChanged(A, old.conversationId, 'ana');
    const seen = await list(sofia);
    expect(seen).not.toContain(thread);
    expect(seen).not.toContain(task);
    // O corte vem antes do limite da página: a conversa que ficou no número continua aparecendo.
    expect(seen.filter((entry) => entry === 'total 0')).toHaveLength(1);
    expect((await list(team)).filter((entry) => entry.startsWith('total'))).toEqual(everything.filter((entry) => entry.startsWith('total')));
    await channels.undoNumberChange(A, old.conversationId, 'ana');
    expect((await list(sofia)).filter((entry) => entry.startsWith('total'))).toEqual(everything.filter((entry) => entry.startsWith('total')));
  });

  it('desfazer com conversa nova no número junta as duas pessoas num contato só, e a conversa nova continua recebendo', async () => {
    const { old } = await office();
    await channels.numberChanged(A, old.conversationId, 'ana');
    const now = await receive(A, 'm2', 'Marina de novo');
    await channels.undoNumberChange(A, old.conversationId, 'ana');
    expect(await rows(A, 'SELECT id, contact_id FROM public.inbox_conversations WHERE id = ANY ($1::uuid[]) ORDER BY created_at', [[old.conversationId, now.conversationId]]))
      .toEqual([{ id: old.conversationId, contact_id: now.contactId }, { id: now.conversationId, contact_id: now.contactId }]);
    expect(await rows(A, 'SELECT id FROM public.inbox_contacts WHERE id = $1', [old.contactId])).toEqual([]);
    expect((await receive(A, 'm3', 'Marina')).conversationId).toBe(now.conversationId);
  });

  it('não desfaz depois de 30 dias, nem com troca mais nova do mesmo número, nem com parte do histórico apagada; vencido, o guardado some', async () => {
    const repository = new DrizzleOmnichannelRepository(database);
    const { old, thread } = await office();
    await channels.numberChanged(A, old.conversationId, 'ana');
    const undo = (conversationId: string, days = 0) => repository.undoNumberChange({ scope: A, conversationId, actorId: 'ana', now: new Date(Date.now() + days * 24 * 60 * 60_000) });
    await expect(undo(old.conversationId, 31)).rejects.toMatchObject({ message: expect.stringContaining('30 dias') });
    const second = await receive(A, 'm2', 'João');
    await channels.numberChanged(A, second.conversationId, 'ana');
    await expect(undo(old.conversationId)).rejects.toMatchObject({ message: expect.stringContaining('outra vez') });
    await undo(second.conversationId);

    const jobs = new PrivacyEraseJobs(database, { memoryEnabled: () => false, forgetMemory: async () => false, removeFile: async () => undefined });
    await database.withTenantScope(A, async (tx) => { await eraseConversations(tx, jobs, { scope: A, targets: { ...await withCopies(tx, A, []), recordIds: [thread] }, actorId: 'dona', requestId: null }); });
    await expect(undo(old.conversationId)).rejects.toMatchObject({ message: expect.stringContaining('foi apagada') });
    await database.withTenantScope(A, async (tx) => { await eraseConversations(tx, jobs, { scope: A, targets: await withCopies(tx, A, [old.conversationId]), actorId: 'dona', requestId: null }); });
    await expect(undo(old.conversationId)).rejects.toMatchObject({ code: 'INBOX_NUMBER_UNDO_UNAVAILABLE' });
    const kept = await rows(A, 'SELECT * FROM public.inbox_number_changes WHERE tenant_id = $1', [tenantId]);
    expect(kept).toHaveLength(2);
    expect(JSON.stringify(kept)).not.toContain('988776655');

    const rosa = (await rows(A, "SELECT c.id FROM public.inbox_conversations AS c JOIN public.inbox_contacts AS i ON i.id = c.contact_id WHERE i.external_id = '5511977665544' AND c.tenant_id = $1", [tenantId]))[0]!;
    await channels.numberChanged(A, String(rosa.id), 'ana');
    await rows(A, "UPDATE public.inbox_number_changes SET undo_until = now() - interval '1 minute' WHERE conversation_id = $1", [rosa.id]);
    // Só interessa o que a rotina faz com a troca vencida; o resto dela depende do armazenamento, que este teste não tem.
    await privacyEraseOperationsJob.run({ scope: A, database, now: new Date(), checkpoint: async () => undefined, logger: { error: () => undefined } } as never).catch(() => undefined);
    expect(await rows(A, 'SELECT restore FROM public.inbox_number_changes WHERE conversation_id = $1', [rosa.id])).toEqual([{ restore: null }]);
  });

  it('busca, lista exportada e aviso depois da troca: cada pessoa aparece com o próprio nome, e o aviso não traz o número', async () => {
    const { old } = await office();
    await channels.numberChanged(A, old.conversationId, 'ana');
    const again = await receive(A, 'm2', 'João');
    const search = async (term: string) => (await new PostgresSearchRepository(database).search({ ...A, term, compact: null, types: [{ type: 'conversation' }], perTypeLimit: 10 })).map((item) => [item.id, (item.data as { name?: string }).name]);
    expect(await search('Marina')).toEqual([[old.conversationId, 'Marina']]);
    expect(await search('João')).toEqual([[again.conversationId, 'João']]);
    const { items } = await database.withTenantScope(A, (tx) => postgresOperationalListsReader.conversations(tx, { ...A, ownerId: null, now: new Date().toISOString() } as never, { limit: 50, offset: 0 }));
    expect(Object.fromEntries(items.map((item) => [item.id, item.customerName]))).toMatchObject({ [old.conversationId]: 'Marina', [again.conversationId]: 'João' });
    expect(JSON.stringify(items)).not.toMatch(/988776655|anterior:/u);
    expect(JSON.stringify(await channels.listNumberChanges(A))).not.toMatch(/988776655|Marina|anterior:/u);
  });

  it('o número que muda de dono outra vez separa só o histórico do último; por conversa separada nada mais sai', async () => {
    const { old } = await office();
    const place = async () => (await rows(A, 'SELECT i.external_id, c.version::int AS version FROM public.inbox_conversations AS c JOIN public.inbox_contacts AS i ON i.id = c.contact_id WHERE c.id = $1', [old.conversationId]))[0];
    await channels.numberChanged(A, old.conversationId, 'ana');
    const first = await place();
    const second = await receive(A, 'm2', 'João');
    await expect(channels.numberChanged(A, second.conversationId, 'ana')).resolves.toMatchObject({ conversations: 1 });
    expect(await place()).toEqual(first);
    const inbox = new InboxService(new DrizzleInboxRepository(database), undefined, new DrizzleOmnichannelRepository(database));
    await expect(inbox.addMessage({ ...A, actorId: 'ana', conversationId: old.conversationId, body: 'oi', direction: 'outbound', idempotencyKey: 'resposta-0000000000' })).rejects.toMatchObject({ code: 'INBOX_NUMBER_CHANGED' });
    expect(await rows(A, "SELECT 1 FROM public.inbox_messages WHERE conversation_id = $1 AND body = 'oi'", [old.conversationId])).toEqual([]);
  });

  it('contato com outro telefone ao lado: o número da conversa sai, o cadastro não volta a ele e o outro número segue com a pessoa', async () => {
    const { marina, rosa, old, others } = await office();
    await rows(A, "UPDATE public.inbox_contacts SET phone = '+5511977665544' WHERE id = $1", [old.contactId]);
    await expect(channels.numberChanged(A, old.conversationId, 'ana')).resolves.toMatchObject({ conversations: 1 });
    expect(await rows(A, 'SELECT phone FROM public.inbox_contacts WHERE id = $1', [old.contactId])).toEqual([{ phone: '+5511988776655 / +5511977665544' }]);
    await receive(A, 'm2', 'João');
    expect(await customer()).toBeNull();
    const [byOldNumber, byOther] = [await formerOwnersOf(database, A, number), await formerOwnersOf(database, A, '5511977665544')];
    expect(byOldNumber).toContain(marina);
    expect(byOther).toEqual([]);
    expect((await receive(A, 'r2', 'Rosa', '5511977665544')).conversationId).toBe(others[0]!.conversationId);
    expect(await findCustomerByChannelPhone(postgresCommercialContextReaders(database), { scope: A, actorId: 'dona', access, contactId: '5511977665544' })).toMatchObject({ id: rosa });
  });

  it('mensagem de envio incerto da conversa separada não é reenviada', async () => {
    const { old, messageId } = await office();
    await rows(A, "UPDATE public.inbox_messages SET delivery_status = 'uncertain' WHERE id = $1", [messageId]);
    await channels.numberChanged(A, old.conversationId, 'ana');
    await rows(A, "UPDATE public.inbox_messages SET delivery_status = 'uncertain' WHERE id = $1", [messageId]);
    const inbox = new InboxService(new DrizzleInboxRepository(database), undefined, new DrizzleOmnichannelRepository(database));
    await expect(inbox.resendUncertainMessage({ ...A, actorId: 'ana', conversationId: old.conversationId, messageId, idempotencyKey: 'reenvio-0000000000' })).rejects.toMatchObject({ code: 'INBOX_NUMBER_CHANGED' });
    expect(await rows(A, 'SELECT 1 FROM public.inbox_messages WHERE resend_of_message_id = $1', [messageId])).toEqual([]);
  });

  it('se alguma parte falha, nada muda', async () => {
    const { old } = await office();
    const failing = { withTenantScope: (scope: Scope, run: (tx: unknown) => Promise<unknown>) => database.withTenantScope(scope, async (tx) => { await run(tx); throw new Error('interrompida'); }) } as unknown as DatabaseService;
    await expect(new OmnichannelService(new DrizzleOmnichannelRepository(failing)).numberChanged(A, old.conversationId, 'ana')).rejects.toThrow('interrompida');
    const result = await database.withTenantScope(A, (tx) => tx.execute(sql`SELECT count(*)::int AS n FROM public.inbox_contacts WHERE external_id = ${number}`));
    expect((result as unknown as { rows: unknown[] }).rows).toEqual([{ n: 1 }]);
    expect((await receive(A, 'm2', 'Marina')).conversationId).toBe(old.conversationId);
  });
});
