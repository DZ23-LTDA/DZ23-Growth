import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { withAuditTriggersDisabled } from './helpers/audit-fixture-cleanup.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresLinksStore, resolveChannelContact } from '../api/src/inbox/links/index.js';
import { ConsentService, DrizzleMessagingPolicyRepository, MessagingPolicyService, TemplatesService, readMetaTemplate } from '../api/src/messaging-policy/index.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ChannelIdentityInput } from '../api/src/inbox/links/index.js';
import type { PolicyRequest, RecordConsentInput, RemoteTemplate } from '../api/src/messaging-policy/index.js';

/*
 * F7-A3 (REQ-F7-007, 008, 009 e 065) no Postgres real, com o papel da aplicação e RLS forçado. Os contatos são resolvidos e
 * juntados pelo código da A1. Dados SINTETICO; nenhuma rede.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101000200_f7_politica_mensagens.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101000200_f7_politica_mensagens.sql', scripts), 'utf8');

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

type Scope = { tenantId: string; companyId: string };
type PgError = { code?: string; message?: string };
const TABLES = ['messaging_consent_events', 'messaging_consents', 'messaging_templates'];
const NOTICE = 'Aceito receber mensagens da Loja SINTETICA pelo WhatsApp.';
const grant: RecordConsentInput = { action: 'concedido', purpose: 'todas', origin: 'presencial', noticeText: NOTICE };
const revoke: RecordConsentInput = { action: 'revogado', purpose: 'todas', origin: 'telefone' };

describeWithDatabase('F7-A3: política de mensagens no Postgres real', () => {
  const tenantId = randomUUID();
  const A: Scope = { tenantId, companyId: randomUUID() };
  const B: Scope = { tenantId, companyId: randomUUID() };
  const C: Scope = { tenantId: randomUUID(), companyId: randomUUID() };
  const admin = new Client({ connectionString: migrationUrl });
  const repository = new DrizzleMessagingPolicyRepository();
  const policy = new MessagingPolicyService<DatabaseTransaction>(repository);
  let database: DatabaseService;
  let links: PostgresLinksStore;
  let consents: ConsentService<DatabaseTransaction>;
  const queues = new Map<string, string>();
  let sequence = Number.parseInt(randomUUID().slice(0, 6), 16) % 1_000_000;
  const phone = () => `55119${String(80_000_000 + (sequence += 1))}`;
  const bsuid = () => `BR.${tenantId.slice(0, 8)}${(sequence += 1)}`;

  async function as<T>(scope: Scope, work: () => Promise<T>): Promise<T> {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await admin.query('COMMIT');
      return result;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }
  const rows = (scope: Scope, text: string, ...values: unknown[]) => as(scope, async () => (await admin.query<Record<string, unknown>>(text, values)).rows);
  const appError = (scope: Scope, statement: string) => database.withTenantScope(scope, (tx) => tx.execute(statement)).then(() => 'sem erro', (error: { cause?: PgError }) => error.cause?.code);
  const within = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);

  const resolve = (scope: Scope, input: { phone?: string; bsuid?: string }) => {
    const identities: ChannelIdentityInput[] = [...(input.phone ? [{ kind: 'telefone' as const, value: input.phone }] : []), ...(input.bsuid ? [{ kind: 'bsuid' as const, value: input.bsuid }] : [])];
    return links.transaction(scope, (tx) => resolveChannelContact(links, tx, {
      scope, channel: 'meta_whatsapp', externalId: input.phone ?? input.bsuid!, displayName: 'Pessoa SINTETICA', phone: input.phone ?? null, identities, newContactId: randomUUID(), at: new Date(),
    }));
  };
  async function conversation(scope: Scope, contactId: string) {
    const id = randomUUID();
    await rows(scope, `INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, customer_name, channel, status, priority, version, unread_count, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'SINTETICO', 'meta_whatsapp', 'open', 'normal', 1, 0, now(), now())`, id, scope.tenantId, scope.companyId, contactId, queues.get(scope.companyId));
    return id;
  }
  async function message(scope: Scope, conversationId: string, body: string, age = '0 seconds', over: { direction?: string; kind?: string } = {}) {
    const id = randomUUID();
    await rows(scope, `INSERT INTO public.inbox_messages (id, tenant_id, company_id, conversation_id, direction, kind, body, mentions, delivery_status, idempotency_key, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, '[]', 'accepted', $8, clock_timestamp() - $9::interval)`, id, scope.tenantId, scope.companyId, conversationId, over.direction ?? 'inbound', over.kind ?? 'text', body, `sintetico-${id}`, age);
    return id;
  }
  async function person(scope: Scope, input: { phone?: string; bsuid?: string } = { phone: phone() }) {
    const { contact } = await resolve(scope, input);
    return { contactId: contact.id, conversationId: await conversation(scope, contact.id), ...input };
  }
  async function party(scope: Scope, mobile: string | null) {
    const id = randomUUID();
    await rows(scope, `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, mobile, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer']::text[], 'Cliente SINTETICO', $4, 'u1', 'teste:f7a3', 'teste:f7a3')`, id, scope.tenantId, scope.companyId, mobile);
    return id;
  }
  const link = (scope: Scope, contactId: string, partyId: string) => rows(scope, "UPDATE public.inbox_contacts SET party_id = $2, party_link_status = 'confirmado', party_linked_by = 'u1', party_linked_at = now() WHERE id = $1", contactId, partyId);
  const remote = (over: Record<string, unknown> = {}): RemoteTemplate => readMetaTemplate({
    id: '1', name: 'cobranca_vencida', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Olá {{1}}' }], ...over,
  })!;
  const record = (scope: Scope, contactId: string, input: RecordConsentInput) => consents.record(scope, { contactId }, input, { actorId: 'u1' });
  const word = (scope: Scope, messageId: string) => within(scope, (tx) => consents.applyInboundMessage(tx, scope, messageId));
  const can = (scope: Scope, to: PolicyRequest['to'], over: Partial<PolicyRequest> = {}) => within(scope, async (tx) => {
    const decision = await policy.canSend(tx, scope, {
      to, channel: 'meta_whatsapp', kind: 'modelo', initiative: 'empresa', category: 'utilidade', template: { name: 'cobranca_vencida', language: 'pt_BR', params: ['Ana'] }, ...over,
    });
    return decision.allowed ? decision.mode : decision.code;
  });
  const reply = { kind: 'livre', initiative: 'resposta', template: null } as const;

  beforeAll(async () => {
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    links = new PostgresLinksStore(database);
    consents = new ConsentService({ repository, transaction: (scope, work) => database.withTenantScope(scope, work) });
    await admin.connect();
    for (const scope of [A, B, C]) {
      const id = randomUUID();
      queues.set(scope.companyId, id);
      await rows(scope, "INSERT INTO public.inbox_queues (id, tenant_id, company_id, name, routing_mode, max_concurrent_per_agent, timezone, active) VALUES ($1, $2, $3, 'Fila SINTETICO', 'manual', 5, 'UTC', true)", id, scope.tenantId, scope.companyId);
    }
    await new TemplatesService({ repository, transaction: (scope, work) => database.withTenantScope(scope, work) }, { fetchAll: async () => [remote()] }).sync(A);
  });

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    for (const scope of [A, B, C]) await as(scope, () => withAuditTriggersDisabled(admin as never, async () => {
      for (const table of ['messaging_consents', 'messaging_consent_events', 'messaging_templates', 'fin_party_dunning_prefs', 'inbox_audit_events', 'inbox_messages', 'inbox_conversations', 'inbox_contacts', 'inbox_queues', 'parties']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [scope.tenantId]);
      }
    }));
    await Promise.all([admin.end(), database.shutdown()]);
  });

  it('a janela conta pelo relógio do banco, da última mensagem do cliente, dos dois lados do limite', async () => {
    const one = await person(A);
    const to = { contactId: one.contactId };
    expect(await can(A, to, reply)).toBe('MESSAGING_WINDOW_CLOSED');
    await message(A, one.conversationId, 'nossa', '0 seconds', { direction: 'outbound' });
    await message(A, one.conversationId, 'aviso', '0 seconds', { kind: 'system' });
    await message(A, one.conversationId, 'velha', '24 hours');
    expect(await can(A, to, reply)).toBe('MESSAGING_WINDOW_CLOSED');
    await message(A, one.conversationId, 'quase', '23 hours 59 minutes 30 seconds');
    // Relógio do servidor da API adiantado três dias: não muda nada, vale o do banco.
    vi.useFakeTimers({ now: Date.now() + 3 * 86_400_000, toFake: ['Date'] });
    try { expect(await can(A, to, reply)).toBe('livre'); } finally { vi.useRealTimers(); }
    const future = await person(A);
    await message(A, future.conversationId, 'relógio errado', '-1 day');
    expect(await can(A, { contactId: future.contactId }, reply)).toBe('MESSAGING_WINDOW_CLOSED');
  });

  it('SAIR bloqueia e, repetido ao mesmo tempo, vira um evento só; escrever de novo libera a resposta, não a cobrança', async () => {
    const one = await person(A);
    const to = { contactId: one.contactId };
    await record(A, one.contactId, grant);
    expect(await can(A, to)).toBe('modelo');
    expect(await word(A, await message(A, one.conversationId, 'vou sair às 18h'))).toEqual({ optOut: false });
    const leaving = await message(A, one.conversationId, ' Sair! 🙏');
    const results = await Promise.all(Array.from({ length: 6 }, () => word(A, leaving)));
    expect(results.filter((result) => result.optOut && result.created)).toHaveLength(1);
    expect(await rows(A, 'SELECT action, origin, created_by, notice_text FROM public.messaging_consent_events WHERE evidence_message_id = $1', leaving)).toEqual([{ action: 'revogado', origin: 'palavra', created_by: 'sistema:opt-out', notice_text: null }]);
    expect([await can(A, to), await can(A, to, reply), await can(A, to, { ...reply, initiative: 'confirmacao_saida' })]).toEqual(['MESSAGING_OPTED_OUT', 'MESSAGING_OPTED_OUT', 'livre']);
    await message(A, one.conversationId, 'Oi de novo');
    expect([await can(A, to), await can(A, to, reply)]).toEqual(['MESSAGING_OPTED_OUT', 'livre']);
  });

  it('duas revogações simultâneas: 1 situação, 2 eventos; vinte registros misturados terminam no último evento', async () => {
    const one = await person(A);
    await Promise.all([record(A, one.contactId, revoke), record(A, one.contactId, revoke)]);
    const count = async () => rows(A, `SELECT (SELECT count(*)::int FROM public.messaging_consent_events WHERE contact_id = $1) AS events,
      (SELECT count(DISTINCT (s.status, s.last_event_id))::int FROM public.messaging_consents s JOIN public.messaging_consent_events e ON e.id = s.last_event_id WHERE e.contact_id = $1) AS states`, one.contactId);
    expect(await count()).toEqual([{ events: 2, states: 1 }]);
    await Promise.all(Array.from({ length: 20 }, (_, index) => record(A, one.contactId, index % 2 ? grant : revoke)));
    expect(await count()).toEqual([{ events: 22, states: 1 }]);
    const [last] = await rows(A, 'SELECT action FROM public.messaging_consent_events WHERE contact_id = $1 ORDER BY seq DESC LIMIT 1', one.contactId);
    expect((await consents.view(A, { contactId: one.contactId })).status.utilidade.status).toBe(last!.action);
  });

  it('a mesma chave ao mesmo tempo grava um evento', async () => {
    const one = await person(A);
    const results = await Promise.all(Array.from({ length: 6 }, () => record(A, one.contactId, { ...grant, idempotencyKey: `chave-${one.contactId}` })));
    expect(new Set(results.map((result) => result.event.id)).size).toBe(1);
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
  });

  it('juntar contatos (código da A1): basta um ter saído, em qualquer direção, mesmo com consentimento mais novo do outro', async () => {
    for (const leaves of ['telefone', 'bsuid'] as const) {
      const [value, stable] = [phone(), bsuid()];
      const byPhone = await person(A, { phone: value });
      const byStable = await person(A, { bsuid: stable });
      const [gone, stays] = leaves === 'telefone' ? [byPhone, byStable] : [byStable, byPhone];
      await word(A, await message(A, gone.conversationId, 'PARAR'));
      await record(A, stays.contactId, grant);
      expect(await can(A, { contactId: stays.contactId })).toBe('modelo');
      expect((await resolve(A, { phone: value, bsuid: stable })).outcome).toBe('unido');
      for (const contactId of [byPhone.contactId, byStable.contactId]) expect(await can(A, { contactId }), leaves).toBe('MESSAGING_OPTED_OUT');
      const view = await consents.view(A, { contactId: byStable.contactId });
      expect(view.events.map((event) => event.action)).toEqual(['concedido', 'revogado']);
      await record(A, byPhone.contactId, grant);
      expect(await can(A, { contactId: byStable.contactId })).toBe('modelo');
    }
  });

  it('J-4 (código da A1): só um tem registro; o bloqueio passa e o consentimento não, seja quem for o absorvido', async () => {
    for (const owner of ['telefone', 'bsuid'] as const) for (const order of ['telefone primeiro', 'bsuid primeiro'] as const) for (const action of [grant, revoke]) {
      const [value, stable] = [phone(), bsuid()];
      const people = order === 'telefone primeiro'
        ? { telefone: await person(A, { phone: value }), bsuid: await person(A, { bsuid: stable }) }
        : await person(A, { bsuid: stable }).then(async (second) => ({ telefone: await person(A, { phone: value }), bsuid: second }));
      await record(A, people[owner].contactId, action);
      const { contact, outcome } = await resolve(A, { phone: value, bsuid: stable });
      expect(outcome).toBe('unido');
      const kept = contact.id === people[owner].contactId;
      const expected = action.action === 'revogado' ? 'MESSAGING_OPTED_OUT' : kept ? 'modelo' : 'MESSAGING_CONSENT_REQUIRED';
      for (const { contactId } of Object.values(people)) expect(await can(A, { contactId }), `${owner}, ${order}, ${action.action}`).toBe(expected);
    }
  });

  it('J-4 (código da A1): três contatos, junções e SAIR ao mesmo tempo; o bloqueio de qualquer um sobrevive', async () => {
    for (let round = 0; round < 9; round += 1) {
      const [value, stable] = [phone(), bsuid()];
      // Dois contatos antigos do mesmo número, sem identidade gravada, e um só com BSUID.
      const legacy = await Promise.all([value, `+${value}`].map(async (externalId) => {
        const id = randomUUID();
        await rows(A, "INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone, created_at, updated_at) VALUES ($1, $2, $3, 'meta_whatsapp', $4, 'SINTETICO', $4, now(), now())", id, A.tenantId, A.companyId, externalId);
        return { contactId: id, conversationId: await conversation(A, id) };
      }).map((work, index, all) => (index === 0 ? work : all[0]!.then(() => work))));
      const people = [...legacy, await person(A, { bsuid: stable })];
      const leaving = await message(A, people[round % 3]!.conversationId, 'SAIR');
      for (const [index, one] of people.entries()) if (index !== round % 3) await record(A, one.contactId, grant);
      const results = await Promise.all([
        resolve(A, { phone: value, bsuid: stable }), resolve(A, { phone: value }), ...(round < 6 ? [] : [resolve(A, { bsuid: stable })]), word(A, leaving), resolve(A, { phone: value, bsuid: stable }),
      ]);
      expect(results).toHaveLength(round < 6 ? 4 : 5);
      await resolve(A, { phone: value, bsuid: stable });
      const alive = await rows(A, 'SELECT id FROM public.inbox_contacts WHERE merged_into_id IS NULL AND id = ANY ($1::uuid[])', people.map((one) => one.contactId));
      expect(alive, `rodada ${round}`).toHaveLength(1);
      for (const { contactId } of people) expect(await can(A, { contactId }), `rodada ${round}`).toBe('MESSAGING_OPTED_OUT');
    }
  });

  it('número reciclado (código da A1): o novo dono não herda permissão, e quem saiu continua fora', async () => {
    const value = phone();
    const old = await person(A, { phone: value, bsuid: bsuid() });
    await record(A, old.contactId, grant);
    const fresh = await resolve(A, { phone: value, bsuid: bsuid() });
    expect(fresh.outcome).toBe('numero_reatribuido');
    expect(await can(A, { contactId: fresh.contact.id })).toBe('MESSAGING_CONSENT_REQUIRED');
    await word(A, await message(A, old.conversationId, 'SAIR'));
    await record(A, fresh.contact.id, grant);
    expect(await can(A, { contactId: fresh.contact.id })).toBe('modelo');
    expect(await can(A, { contactId: old.contactId })).toBe('MESSAGING_OPTED_OUT');
  });

  it('régua: cadastro sem conversa, contato ligado, saída da régua e WhatsApp fora dos canais', async () => {
    const one = await person(A);
    const partyId = await party(A, `(${one.phone!.slice(2, 4)}) ${one.phone!.slice(4)}`);
    const to = { partyId, phone: one.phone! };
    expect(await can(A, to)).toBe('MESSAGING_CONSENT_REQUIRED');
    await consents.record(A, { partyId }, { ...grant, purpose: 'utilidade' }, { actorId: 'u1' });
    expect(await can(A, to)).toBe('modelo');
    expect(await can(A, { partyId, phone: phone() })).toBe('MESSAGING_CONSENT_REQUIRED');
    // O contato ainda não está ligado ao cadastro: o SAIR dele já barra a cobrança.
    await word(A, await message(A, one.conversationId, 'SAIR'));
    expect(await can(A, to)).toBe('MESSAGING_OPTED_OUT');
    await link(A, one.contactId, partyId);
    await record(A, one.contactId, grant);
    expect(await can(A, to)).toBe('modelo');
    await rows(A, "INSERT INTO public.fin_party_dunning_prefs (party_id, tenant_id, company_id, opted_out, opted_out_at, opted_out_via, created_by) VALUES ($1, $2, $3, true, now(), 'link', 'teste:f7a3')", partyId, A.tenantId, A.companyId);
    expect([await can(A, to), await can(A, { contactId: one.contactId })]).toEqual(['MESSAGING_OPTED_OUT', 'MESSAGING_OPTED_OUT']);
    // Sem o vínculo, vale o telefone do cadastro.
    await rows(A, "UPDATE public.inbox_contacts SET party_id = NULL, party_link_status = 'recusado', party_linked_by = NULL, party_linked_at = NULL WHERE id = $1", one.contactId);
    expect(await can(A, { contactId: one.contactId })).toBe('MESSAGING_OPTED_OUT');
    await rows(A, "UPDATE public.fin_party_dunning_prefs SET opted_out = false, opted_out_at = NULL, opted_out_via = NULL, channels = ARRAY['email'] WHERE party_id = $1", partyId);
    expect(await can(A, { contactId: one.contactId })).toBe('MESSAGING_OPTED_OUT');
    await rows(A, "UPDATE public.fin_party_dunning_prefs SET channels = ARRAY['email', 'whatsapp'] WHERE party_id = $1", partyId);
    expect(await can(A, { contactId: one.contactId })).toBe('modelo');
  });

  it('régua: quem saiu só com BSUID e depois teve o telefone revelado também não é cobrado; o consentimento do contato ligado serve à cobrança', async () => {
    const [value, stable] = [phone(), bsuid()];
    const partyId = await party(A, value);
    const to = { partyId, phone: value };
    const one = await person(A, { bsuid: stable });
    await consents.record(A, { partyId }, grant, { actorId: 'u1' });
    await word(A, await message(A, one.conversationId, 'SAIR'));
    expect(await can(A, to)).toBe('modelo');
    expect((await resolve(A, { phone: value, bsuid: stable })).contact.id).toBe(one.contactId);
    expect(await can(A, to)).toBe('MESSAGING_OPTED_OUT');

    const two = await person(A);
    const other = await party(A, two.phone!);
    await record(A, two.contactId, grant);
    expect(await can(A, { partyId: other, phone: two.phone! })).toBe('MESSAGING_CONSENT_REQUIRED');
    await link(A, two.contactId, other);
    expect(await can(A, { partyId: other, phone: two.phone! })).toBe('modelo');
  });

  it('modelos: pausa vale na hora; retrato mais velho não desfaz o mais novo; sumiu da Meta fica como removido', async () => {
    const one = await person(B);
    await record(B, one.contactId, grant);
    const service = (templates: RemoteTemplate[], before: () => Promise<unknown> = async () => undefined) => new TemplatesService(
      { repository, transaction: (scope: Scope, work: (tx: DatabaseTransaction) => Promise<never>) => database.withTenantScope(scope, work) } as ConstructorParameters<typeof TemplatesService<DatabaseTransaction>>[0],
      { fetchAll: async () => { await before(); return templates; } });
    expect(await can(B, { contactId: one.contactId })).toBe('MESSAGING_TEMPLATE_NOT_APPROVED');
    await service([remote()]).sync(B);
    expect(await can(B, { contactId: one.contactId })).toBe('modelo');
    // A leitura que começou antes termina depois, com o modelo ainda aprovado.
    await service([remote()], () => service([remote({ status: 'PAUSED' })]).sync(B)).sync(B);
    expect(await can(B, { contactId: one.contactId })).toBe('MESSAGING_TEMPLATE_NOT_APPROVED');
    expect(await service([]).sync(B)).toEqual({ total: 0, approved: 0, removed: 1 });
    expect((await service([]).list(B)).map((row) => row.status)).toEqual(['REMOVIDO']);
  });

  // FIX-F7-W2B. Fica nesta suíte porque ela derruba e recria as tabelas: em arquivo separado, as duas brigariam pela trava.
  describe('modelos: duas leituras no mesmo milissegundo', () => {
    const D: Scope = { tenantId, companyId: randomUUID() };
    type Backend = ConstructorParameters<typeof TemplatesService<DatabaseTransaction>>[0];
    const service = (source: Backend['repository'], templates: RemoteTemplate[], before: () => Promise<unknown> = async () => undefined) => new TemplatesService<DatabaseTransaction>(
      { repository: source, transaction: (scope, work) => within(scope, work) }, { fetchAll: async () => { await before(); return templates; } });
    const status = async () => (await service(repository, []).list(D)).map((row) => `${row.name}:${row.status}`);
    const clean = () => rows(D, 'DELETE FROM public.messaging_templates WHERE company_id = $1', D.companyId);
    beforeEach(clean);
    afterAll(clean);

    /** Todas as leituras começam em 12:00:00.123; só a ordem dentro do milissegundo as separa. Não depende de sorte. */
    const sameMillisecond = (): Backend['repository'] => {
      let started = 0;
      return Object.assign(Object.create(repository) as DrizzleMessagingPolicyRepository, {
        now: async () => new Date('2027-01-04T12:00:00.123Z'),
        snapshotMark: async () => `2027-01-04T12:00:00.123${String((started += 1)).padStart(3, '0')}Z`,
      });
    };

    it('a que começou antes e termina depois não volta o modelo pausado para aprovado', async () => {
      const tie = sameMillisecond();
      await service(tie, [remote()], () => service(tie, [remote({ status: 'PAUSED' })]).sync(D)).sync(D);
      expect(await status()).toEqual(['cobranca_vencida:PAUSED']);
    });

    it('a nova que termina por último é gravada, e não se perde', async () => {
      const tie = sameMillisecond();
      await service(tie, [remote()]).sync(D);
      await service(tie, [remote({ status: 'PAUSED' })]).sync(D);
      expect(await status()).toEqual(['cobranca_vencida:PAUSED']);
    });

    it('a velha não ressuscita modelo removido, não remove modelo novo nem inclui o que a nova já não trouxe', async () => {
      const tie = sameMillisecond();
      await service(tie, [remote()]).sync(D);
      await service(tie, [remote(), remote({ name: 'sumiu_antes' })], () => service(tie, [remote({ name: 'novo_modelo' })]).sync(D)).sync(D);
      expect(await status()).toEqual(['cobranca_vencida:REMOVIDO', 'novo_modelo:APPROVED']);
    });

    it('a marca do banco tem microssegundo, cresce a cada leitura e volta igual da tabela', async () => {
      const marks: string[] = [];
      for (let index = 0; index < 50; index += 1) marks.push(await within(D, (tx) => repository.snapshotMark(tx)));
      expect(marks.every((mark) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(mark))).toBe(true);
      expect(marks.some((mark) => !mark.endsWith('000Z'))).toBe(true);
      expect(marks.every((mark, index) => index === 0 || mark > marks[index - 1]!)).toBe(true);
      await within(D, (tx) => repository.replaceTemplates(tx, D, [remote()], marks[0]!));
      expect(await rows(D, `SELECT to_char(synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS mark FROM public.messaging_templates WHERE company_id = $1`, D.companyId)).toEqual([{ mark: marks[0] }]);
    });

    it('200 repetições com o relógio do banco: a pausa nunca é desfeita nem a leitura nova se perde', async () => {
      const wrong: number[] = [];
      let ties = 0;
      for (let round = 0; round < 200; round += 1) {
        // As duas marcas saem do relógio do banco uma logo após a outra: a maioria cai no mesmo milissegundo.
        const marks = await within(D, async (tx) => [await repository.snapshotMark(tx), await repository.snapshotMark(tx)]);
        if (marks[0]!.slice(0, 23) === marks[1]!.slice(0, 23)) ties += 1;
        const issued = [...marks];
        const real = Object.assign(Object.create(repository) as DrizzleMessagingPolicyRepository, { snapshotMark: async () => issued.shift()! });
        await service(real, [remote()], () => service(real, [remote({ status: 'PAUSED' })]).sync(D)).sync(D);
        if ((await status())[0] !== 'cobranca_vencida:PAUSED') wrong.push(round);
        await service(repository, [remote()]).sync(D);
        if ((await status())[0] !== 'cobranca_vencida:APPROVED') wrong.push(round);
      }
      console.info(`200 repetições: ${wrong.length} erradas; ${ties} pares caíram no mesmo milissegundo`);
      expect(wrong).toEqual([]);
    });
  });

  it('empresa B e outro inquilino não leem nem gravam; evento não muda nem apaga; situação não volta atrás', async () => {
    const one = await person(A);
    const { event } = await record(A, one.contactId, revoke);
    for (const table of TABLES) {
      const seen = (scope: Scope) => within(scope, async (tx) => Number((await tx.execute(`SELECT count(*)::int AS n FROM public.${table} WHERE company_id = '${A.companyId}'`)).rows[0]!.n));
      expect([await seen(A) > 0, await seen(B), await seen(C)], table).toEqual([true, 0, 0]);
      expect((await database.getClient().execute(`SELECT 1 FROM public.${table}`)).rows, table).toEqual([]);
      for (const statement of [`DELETE FROM public.${table}`, `TRUNCATE public.${table}`, `UPDATE public.${table} SET tenant_id = tenant_id`]) expect(await appError(A, statement), statement).toBe('42501');
    }
    expect(await appError(A, "UPDATE public.messaging_consent_events SET action = 'concedido'")).toBe('42501');
    await expect(as(A, () => admin.query("UPDATE public.messaging_consent_events SET action = 'concedido' WHERE id = $1", [event.id]))).rejects.toThrow();
    await expect(as(A, () => admin.query('DELETE FROM public.messaging_consent_events WHERE id = $1', [event.id]))).rejects.toThrow();
    expect(await appError(A, "UPDATE public.messaging_consents SET status = 'concedido'")).toBe('23514');
    const insert = (scope: Scope, contactId: string, extra = "'revogado', 'telefone', NULL") => `INSERT INTO public.messaging_consent_events (tenant_id, company_id, contact_id, purpose, action, origin, notice_text, subject_hashes, idempotency_key, occurred_at, created_by)
      VALUES ('${scope.tenantId}', '${scope.companyId}', '${contactId}', 'todas', ${extra}, '["x"]', 'sintetico-${randomUUID()}', now(), 'x')`;
    expect(await appError(B, insert(A, one.contactId))).toBe('42501');
    expect(await appError(B, insert(B, one.contactId))).toBe('23503');
    expect(await appError(A, insert(A, one.contactId, "'concedido', 'presencial', ' '"))).toBe('23514');
    for (const scope of [B, C]) {
      await expect(record(scope, one.contactId, grant)).rejects.toMatchObject({ code: 'MESSAGING_CONTACT_NOT_FOUND', statusCode: 404 });
      await expect(consents.view(scope, { contactId: one.contactId })).rejects.toMatchObject({ statusCode: 404 });
      await expect(can(scope, { contactId: one.contactId })).rejects.toMatchObject({ statusCode: 404 });
    }
    // A mesma pessoa na empresa B começa do zero.
    const inB = await person(B, { phone: one.phone! });
    expect((await consents.view(B, { contactId: inB.contactId })).status.utilidade.status).toBe('sem_registro');
  });

  it('nada do telefone, do BSUID nem do texto do cliente fica nas tabelas; a anonimização do cadastro não esbarra na trilha', async () => {
    const [value, stable] = [phone(), bsuid()];
    const one = await person(A, { phone: value, bsuid: stable });
    const partyId = await party(A, value);
    await link(A, one.contactId, partyId);
    await word(A, await message(A, one.conversationId, 'Descadastrar!!'));
    await consents.record(A, { partyId }, revoke, { actorId: 'u1' });
    for (const table of TABLES) {
      const dump = JSON.stringify(await rows(A, `SELECT * FROM public.${table}`));
      for (const secret of [value, value.slice(2), stable, 'Descadastrar', 'Pessoa SINTETICA']) expect(dump, table).not.toContain(secret);
    }
    await rows(A, "UPDATE public.parties SET anonymized_at = now(), name = 'Titular anonimizado SINTETICO', mobile = NULL WHERE id = $1", partyId);
    expect(await can(A, { contactId: one.contactId })).toBe('MESSAGING_OPTED_OUT');
    await expect(can(A, { partyId, phone: value })).rejects.toMatchObject({ statusCode: 404 });
    // Mesmo com o endereço do contato mascarado, o número que saiu continua fora se voltar.
    await rows(A, "UPDATE public.inbox_contact_identities SET replaced_at = now() WHERE contact_id = $1", one.contactId);
    await rows(A, "UPDATE public.inbox_contacts SET external_id = 'anonimizado-' || id, phone = NULL, display_name = 'Titular anonimizado', party_id = NULL, party_link_status = 'recusado', party_linked_by = NULL, party_linked_at = NULL WHERE id = $1", one.contactId);
    const back = await person(A, { phone: value });
    expect(back.contactId).not.toBe(one.contactId);
    expect(await can(A, { contactId: back.contactId })).toBe('MESSAGING_OPTED_OUT');
  });

  it('down recusa fora de transação e com dado; up → down → up', async () => {
    const guard = downSql.slice(downSql.indexOf('DO $f7a3_down$'), downSql.lastIndexOf('SET LOCAL search_path'));
    const errorOf = (work: Promise<unknown>) => work.then(() => 'sem erro', (error: PgError) => error.message);
    expect(await errorOf(admin.query(guard))).toContain('DOWN_NOT_IN_TRANSACTION');
    await admin.query('BEGIN');
    expect(await errorOf(admin.query(downSql))).toContain('DZ23_F7_POLITICA_MENSAGENS_DOWN_COM_DADOS');
    await admin.query('ROLLBACK');
    await admin.query('BEGIN');
    try {
      await withAuditTriggersDisabled(admin as never, async () => { for (const table of ['messaging_consents', 'messaging_consent_events', 'messaging_templates']) await admin.query(`DELETE FROM public.${table}`); });
      const exists = async () => (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_catalog.pg_class WHERE relkind = 'r' AND relname = ANY ($1::text[])", [TABLES])).rows[0]!.n;
      await admin.query(downSql);
      expect(await exists()).toBe(0);
      await admin.query(upSql);
      expect(await exists()).toBe(3);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
