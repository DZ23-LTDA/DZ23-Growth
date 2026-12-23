import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { withAuditTriggersDisabled } from './helpers/audit-fixture-cleanup.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { backfillContacts } from '../api/src/inbox/links/backfill-contacts.job.js';
import { PostgresLinksStore } from '../api/src/inbox/links/links.repository.js';
import { ConsentService, DrizzleMessagingPolicyRepository } from '../api/src/messaging-policy/index.js';
import { DrizzleOmnichannelRepository, OmnichannelService } from '../api/src/omnichannel/index.js';

import type { ChannelIdentity } from '../api/src/omnichannel/omnichannel.types.js';

/*
 * F7-A1 + F7-A2 (junção J-3; REQ-F7-004 e 013): a mesma pessoa ora com telefone, ora só com BSUID, pela entrada de produção do
 * omnichannel no Postgres real. Dados SINTETICO.
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('J-3: identidades do canal na entrada real', () => {
  const run = randomUUID().slice(0, 8);
  const scope = { tenantId: `f7j3-${run}`, companyId: `f7j3-${run}` };
  const actor = { ...scope, actorId: 'atendente-SINTETICO' };
  const migrator = new Pool({ connectionString: migrationUrl, max: 1 });
  let database: DatabaseService;
  let inbox: InboxService;
  let omnichannel: OmnichannelService;
  let repository: DrizzleOmnichannelRepository;
  let queueId = '';
  let sequence = 0;
  const phone = () => `55119${String(70_000_000 + (sequence += 1))}`;
  const bsuid = () => `BR.${run}${String((sequence += 1)).padStart(8, '0')}`;

  const receive = (input: { phone?: string; bsuid?: string }, id = `wamid.${run}.${(sequence += 1)}`) => {
    const identities: ChannelIdentity[] = [...(input.phone ? [{ kind: 'telefone' as const, value: input.phone }] : []), ...(input.bsuid ? [{ kind: 'bsuid' as const, value: input.bsuid }] : [])];
    const externalId = input.phone ?? input.bsuid!;
    return omnichannel.ingest(scope, 'meta_whatsapp', queueId, {
      providerMessageId: id, providerConversationId: externalId, idempotencyKey: `meta:${id}`, kind: 'text', body: 'Oi SINTETICO', occurredAt: new Date(),
      sender: { externalId, displayName: 'Pessoa SINTETICA', ...(input.phone ? { phone: input.phone } : {}), identities },
    });
  };
  const open = (recipient: { externalId: string; phone?: string }) => inbox.create({ ...actor, queueId, customerName: 'SINTETICO', channel: 'meta_whatsapp', recipient: { displayName: 'SINTETICO', ...recipient } });
  const rows = async (text: string, ...values: unknown[]) => {
    const client = await migrator.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await client.query<Record<string, unknown>>(text, values);
      await client.query('COMMIT');
      return result.rows;
    } finally { client.release(); }
  };

  beforeAll(async () => {
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    repository = new DrizzleOmnichannelRepository(database);
    inbox = new InboxService(new DrizzleInboxRepository(database), undefined, repository);
    omnichannel = new OmnichannelService(repository);
    queueId = (await inbox.createQueue({ ...actor, name: `Fila ${run}`, routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC' })).id;
  });

  afterAll(async () => {
    const client = await migrator.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      await withAuditTriggersDisabled(client, async () => {
        for (const table of ['messaging_consents', 'messaging_consent_events', 'inbox_audit_events', 'inbox_channel_events', 'inbox_channel_outbox', 'inbox_messages', 'inbox_conversations', 'inbox_contacts', 'inbox_queues']) await client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [scope.tenantId]);
      });
      await client.query('COMMIT');
    } finally {
      client.release();
      await Promise.all([database.shutdown(), migrator.end()]);
    }
  });

  it('telefone, depois os dois, depois só o BSUID: um contato e uma conversa', async () => {
    const [value, stable] = [phone(), bsuid()];
    const results = [await receive({ phone: value }), await receive({ phone: value, bsuid: stable }), await receive({ bsuid: stable })];
    expect(new Set(results.map((row) => row.contactId)).size).toBe(1);
    expect(new Set(results.map((row) => row.conversationId)).size).toBe(1);
  });

  it('duas conversas já abertas: as duas ficam com o mesmo contato e a mensagem nova vai a uma só', async () => {
    const [value, stable] = [phone(), bsuid()];
    const [one, two] = [await receive({ phone: value }), await receive({ bsuid: stable })];
    expect(one.contactId).not.toBe(two.contactId);
    const joined = await receive({ phone: value, bsuid: stable });
    expect([one.conversationId, two.conversationId]).toContain(joined.conversationId);
    expect((await receive({ bsuid: stable })).conversationId).toBe(joined.conversationId);
    expect((await receive({ phone: value })).conversationId).toBe(joined.conversationId);
    expect(await rows('SELECT DISTINCT contact_id FROM public.inbox_conversations WHERE id = ANY ($1::uuid[])', [one.conversationId, two.conversationId])).toEqual([{ contact_id: joined.contactId }]);
    expect(await rows('SELECT count(*)::int AS n FROM public.inbox_messages WHERE conversation_id = ANY ($1::uuid[])', [one.conversationId, two.conversationId])).toEqual([{ n: 5 }]);
  });

  const masked = (value: string) => `+55 (11) ${value.slice(4, 9)}-${value.slice(9)}`;

  it('FIX-F7-W1: telefone digitado com máscara é a mesma pessoa: quem pediu para sair continua bloqueado', async () => {
    const value = phone();
    const first = await receive({ phone: value });
    const policy = new DrizzleMessagingPolicyRepository();
    const consents = new ConsentService({ repository: policy, transaction: (target, work) => database.withTenantScope(target, work) });
    await consents.record(scope, { contactId: first.contactId }, { action: 'revogado', purpose: 'todas', origin: 'telefone' }, { actorId: actor.actorId });
    const opened = await open({ externalId: masked(value) });
    expect(await rows('SELECT DISTINCT contact_id FROM public.inbox_conversations WHERE id = ANY ($1::uuid[])', [first.conversationId, opened.id])).toEqual([{ contact_id: first.contactId }]);
    const fresh = phone();
    const created = await open({ externalId: masked(fresh), phone: masked(fresh) });
    expect(await rows('SELECT c.external_id, c.phone FROM public.inbox_contacts c JOIN public.inbox_conversations v ON v.contact_id = c.id WHERE v.id = $1', created.id)).toEqual([{ external_id: fresh, phone: fresh }]);
  });

  it('FIX-F7-W1: contato antigo gravado com máscara: quando o número muda de dono, a conversa antiga não responde para o dono novo', async () => {
    const [value, before, after] = [phone(), bsuid(), bsuid()];
    const oldId = randomUUID();
    await rows(`INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone, created_at, updated_at) VALUES ($1, $2, $3, 'meta_whatsapp', $4, 'Antiga SINTETICA', $4, now(), now())`,
      oldId, scope.tenantId, scope.companyId, masked(value));
    await backfillContacts(new PostgresLinksStore(database), scope, { dryRun: false });
    expect((await receive({ phone: value, bsuid: before })).contactId).toBe(oldId);
    expect((await receive({ phone: value, bsuid: after })).contactId).not.toBe(oldId);
    expect(await rows('SELECT external_id, phone FROM public.inbox_contacts WHERE id = $1', oldId)).toEqual([{ external_id: before, phone: null }]);
  });

  it('FIX-F7-W1: duas junções do mesmo par e uma mensagem de cada lado, tudo ao mesmo tempo: um contato, nenhuma mensagem perdida', async () => {
    for (let round = 0; round < 8; round += 1) {
      const [value, stable] = [phone(), bsuid()];
      const [one, two] = [await receive({ phone: value }), await receive({ bsuid: stable })];
      expect(one.contactId).not.toBe(two.contactId);
      await Promise.all([receive({ phone: value, bsuid: stable }), receive({ bsuid: stable }), receive({ phone: value }), receive({ phone: value, bsuid: stable })]);
      const last = await receive({ bsuid: stable });
      expect((await receive({ phone: value })).contactId).toBe(last.contactId);
      expect(await rows('SELECT count(*)::int AS n FROM public.inbox_contacts WHERE id = ANY ($1::uuid[]) AND merged_into_id IS NULL', [one.contactId, two.contactId])).toEqual([{ n: 1 }]);
      expect(await rows('SELECT count(*)::int AS n FROM public.inbox_messages m JOIN public.inbox_conversations v ON v.id = m.conversation_id WHERE v.contact_id = $1', last.contactId)).toEqual([{ n: 8 }]);
    }
  });

  it('avisos simultâneos: 5 mensagens, 1 contato, 1 conversa; o mesmo aviso repetido junto é 1 mensagem', async () => {
    for (let round = 0; round < 6; round += 1) {
      const [value, stable] = [phone(), bsuid()];
      const again = `wamid.${run}.repetido.${round}`;
      await receive({ phone: value, bsuid: stable });
      await Promise.all([receive({ phone: value }), receive({ bsuid: stable }), receive({ phone: value, bsuid: stable }), receive({ bsuid: stable }, again), receive({ bsuid: stable }, again)]);
      const last = await receive({ bsuid: stable });
      expect(await rows('SELECT count(*)::int AS n FROM public.inbox_messages WHERE conversation_id = $1', last.conversationId)).toEqual([{ n: 6 }]);
      expect(await rows('SELECT count(*)::int AS n FROM public.inbox_conversations WHERE contact_id = $1', last.contactId)).toEqual([{ n: 1 }]);
    }
  });

  it('o número mudou de dono: a pessoa nova tem conversa própria e a resposta na antiga não vai para ela', async () => {
    const value = phone();
    const [first, second] = [bsuid(), bsuid()];
    const old = await receive({ phone: value, bsuid: first });
    const fresh = await receive({ phone: value, bsuid: second });
    expect(fresh.conversationId).not.toBe(old.conversationId);
    expect((await repository.findConversationRecipient(scope, old.conversationId))!).toMatchObject({ recipient: { externalId: first }, providerConversationId: first });
    expect((await repository.findConversationRecipient(scope, fresh.conversationId))!).toMatchObject({ recipient: { externalId: value } });
    expect((await receive({ bsuid: first })).conversationId).toBe(old.conversationId);
  });

  it('saída nova, com "+", para quem já escreveu: a mesma conversa', async () => {
    const [value, stable] = [phone(), bsuid()];
    const inbound = await receive({ phone: value, bsuid: stable });
    expect((await open({ externalId: `+${value}`, phone: `+${value}` })).id).toBe(inbound.conversationId);
    expect((await open({ externalId: stable })).id).toBe(inbound.conversationId);
  });

  it('troca de BSUID avisada: a identidade antiga aponta a nova', async () => {
    const [before, after] = [bsuid(), bsuid()];
    const inbound = await receive({ bsuid: before });
    expect(await repository.recordIdentityChange({ scope, channel: 'meta_whatsapp', providerEventId: `troca-${run}`, eventType: 'user_changed_user_id', payloadHash: 'a'.repeat(64), previousUserId: before, userId: after, occurredAt: new Date() })).toBe('updated');
    expect((await receive({ bsuid: after })).conversationId).toBe(inbound.conversationId);
    expect(await rows('SELECT n.value FROM public.inbox_contact_identities o JOIN public.inbox_contact_identities n ON n.id = o.replaced_by WHERE o.value = $1', before)).toEqual([{ value: after }]);
  });
});
