import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { MESSAGES_SIMULATOR_CREDENTIALS } from '../api/src/dunning/channels/channel.port.js';
import { DunningConsentService, dunningConsentPolicy } from '../api/src/dunning/whatsapp-consent.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { ALL_TENANTS_OUTBOX_SCOPE, CallbackChannelProvider, ChannelProviderRegistry, createOmnichannelOutboxProcessor, DrizzleOmnichannelRepository, FunctionOmnichannelOutboxLeaseStore, OmnichannelOutboundDispatcher, OmnichannelOutboxWorker } from '../api/src/omnichannel/index.js';
import { postgresExistingEvolution } from '../api/src/omnichannel/channel-selection.js';
import { metaFailure } from '../api/src/omnichannel/provider-reasons.js';
import { startMessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import { clienteEscreveuNoBanco } from './helpers/cliente-escreveu.js';
import { buildDunningApp } from './helpers/dunning-fixtures.js';
import { validEnv } from './helpers/env.js';
import { createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ChannelProvider } from '../api/src/omnichannel/index.js';

/*
 * F7-B1 no Postgres real (migração 20270101000400), como dz23_app e como dz23_omnichannel_worker.
 *   1. migração: isolamento, privilégio, travas de mão única, estado herdado (Evolution, régua, fila viva), up → down → up;
 *   2. fila: vários processos e várias faixas ao mesmo tempo → cada mensagem sai uma vez, em ordem na conversa, e a empresa lenta não
 *      segura a outra; limite do provedor espera sem gastar tentativa;
 *   3. política na hora do envio: a saída da pessoa, gravada com a mensagem na fila, impede o envio;
 *   4. processo derrubado (SIGKILL) entre o provedor aceitar e o DZ23 gravar → incerta, e nunca reenvio;
 *   5. régua: transição, exigência, contagem, lote e "cobrar à mão".
 * Rede só no loopback. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL']);
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const workerUrl = process.env.RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL;
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101000400_f7_saida_mensagens.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101000400_f7_saida_mensagens.sql', scripts), 'utf8');

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

type Scope = { tenantId: string; companyId: string };
type Row = Record<string, unknown>;
type PgError = { code?: string; message?: string; cause?: PgError };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeWithDatabase('F7-B1: saída única de mensagens no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const workers = new Pool({ connectionString: workerUrl, max: 12 });
  let database: DatabaseService;
  let repository: DrizzleOmnichannelRepository;
  let inbox: InboxService;
  let A: Scope;
  let B: Scope;
  let C: Scope;
  let sequence = 0;
  const phone = () => `55119${String(50_000_000 + Math.floor(Math.random() * 9_000_000) + (sequence += 1)).slice(-8)}`;
  const key = (label: string) => `${label}-SINTETICO-${randomUUID()}`;

  const as = async <T>(scope: Scope, work: () => Promise<T>): Promise<T> => {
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
  };
  const rows = (scope: Scope, text: string, ...values: unknown[]) => as(scope, async () => (await admin.query<Row>(text, values)).rows);
  const appError = (scope: Scope, statement: string) => database.withTenantScope(scope, (tx) => tx.execute(statement)).then(() => 'sem erro', (error: PgError) => error.cause?.code ?? error.code);

  const queues = new Map<string, string>();
  async function conversation(scope: Scope, options: { channel?: 'meta_whatsapp' | 'web_chat'; wrote?: boolean } = {}) {
    if (!queues.has(scope.companyId)) queues.set(scope.companyId, (await inbox.createQueue({ ...scope, actorId: 'dono', name: `Fila ${randomUUID()}`, routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC' })).id);
    const number = phone();
    const created = await inbox.create({ ...scope, actorId: 'dono', queueId: queues.get(scope.companyId)!, customerName: 'Cliente SINTETICO', channel: options.channel ?? 'meta_whatsapp', recipient: { externalId: number, displayName: 'Cliente SINTETICO', phone: number } });
    if (options.wrote !== false) await as(scope, () => clienteEscreveuNoBanco(admin, scope, created.id));
    return { id: created.id, phone: number };
  }
  const write = (scope: Scope, conversationId: string, body = 'Resposta SINTETICA') => inbox.addMessage({ ...scope, actorId: 'dono', conversationId, body, direction: 'outbound', idempotencyKey: key('saida') });
  const state = async (scope: Scope, messageId: string) => (await rows(scope, `SELECT m.delivery_status, m.reason_code, m.provider_message_id, o.status, o.attempts, o.throttled_count, o.dispatch_token
    FROM public.inbox_messages m JOIN public.inbox_channel_outbox o ON o.message_id = m.id AND o.effect = 'outbound_send' WHERE m.id = $1`, messageId))[0]!;
  const registry = (send: ChannelProvider['send']) => {
    const providers = new ChannelProviderRegistry();
    for (const channel of ['meta_whatsapp', 'web_chat'] as const) providers.register(new CallbackChannelProvider(channel, async () => ({ state: 'healthy' }), send));
    return providers;
  };
  const dedicated = (send: ChannelProvider['send'], lanes: number, name: string) => {
    const dispatcher = new OmnichannelOutboundDispatcher(repository, repository, registry(send));
    return new OmnichannelOutboxWorker(new FunctionOmnichannelOutboxLeaseStore(workers, { effects: ['inbound_received', 'outbound_send'] }), async (record) => {
      if (record.effect === 'inbound_received') return undefined;
      return { providerMessageId: (await dispatcher.dispatch({ id: record.id, leaseToken: record.leaseToken })).providerMessageId };
    }, { workerId: name, lanes, batchSize: 100 });
  };
  const alive = async (scope: Scope) => Number((await rows(scope, "SELECT count(*) AS n FROM public.inbox_channel_outbox WHERE tenant_id = $1 AND company_id = $2 AND effect = 'outbound_send' AND status IN ('pending', 'processing')", scope.tenantId, scope.companyId))[0]!.n);

  beforeAll(async () => {
    await admin.connect();
    [A, B, C] = (await createTenantWithCompanies(admin, 'f7b1', 3)).scopes as [Scope, Scope, Scope];
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    repository = new DrizzleOmnichannelRepository(database);
    inbox = new InboxService(new DrizzleInboxRepository(database), undefined, repository);
  });

  // Consentimento e trilha são só-inserção: o banco da integração é descartável.
  afterAll(async () => { await Promise.allSettled([admin.end(), workers.end(), database?.shutdown()]); });

  it('1. a empresa B não lê nem grava o que é da A; sem DELETE; as travas de mão única valem até para quem escreve no banco', async () => {
    await admin.query("INSERT INTO public.inbox_channel_throttles (tenant_id, company_id, channel, paused_until, consecutive, reason_code) VALUES ($1, $2, 'web_chat', now(), 1, 'WHATSAPP_RATE_LIMITED')", [A.tenantId, A.companyId]);
    const seen = (scope: Scope) => database.withTenantScope(scope, async (tx) => (await tx.execute('SELECT * FROM public.inbox_channel_throttles')).rows.length);
    expect([await seen(A), await seen(B)]).toEqual([1, 0]);
    const consent = (scope: Scope, mode: string) => `INSERT INTO public.messaging_dunning_consent (tenant_id, company_id, mode, activated_at, activated_by, without_consent)
      VALUES ('${scope.tenantId}', '${scope.companyId}', '${mode}', ${mode === 'exigida' ? "now(), 'dono', 0" : 'NULL, NULL, NULL'})`;
    expect(await appError(B, consent(A, 'exigida'))).toBe('42501');
    expect(await appError(B, consent(B, 'transicao'))).toBe('23514'); // a transição só nasce na migração
    expect(await appError(B, consent(B, 'exigida'))).toBe('sem erro');
    expect(await appError(B, "UPDATE public.messaging_dunning_consent SET mode = 'transicao', activated_at = NULL, activated_by = NULL, without_consent = NULL")).toBe('23514');
    for (const table of ['inbox_channel_throttles', 'messaging_dunning_consent']) for (const statement of [`DELETE FROM public.${table}`, `TRUNCATE public.${table}`]) expect(await appError(A, statement), statement).toBe('42501');
    expect(await appError(A, 'UPDATE public.inbox_channel_throttles SET consecutive = 1')).toBe('42501');
  });

  it('1. Evolution: só a migração marca "já existia"; apagar a instância perde a marca', async () => {
    const existing = postgresExistingEvolution(database);
    const instance = `INSERT INTO public.evolution_tenant_instances (tenant_id, company_id, instance_name, lifecycle_status, connection_state`;
    expect(await appError(C, `${instance}, existing_since) VALUES ('${C.tenantId}', '${C.companyId}', 'f7b1-${randomUUID()}', 'ready', 'open', now())`)).toBe('23514');
    expect(await appError(C, `${instance}) VALUES ('${C.tenantId}', '${C.companyId}', 'f7b1-${randomUUID()}', 'ready', 'open')`)).toBe('sem erro');
    expect(await existing(C)).toBe(false);
    expect(await appError(C, 'UPDATE public.evolution_tenant_instances SET existing_since = now()')).toBe('23514');
    await rows(C, 'UPDATE public.evolution_tenant_instances SET existing_since = now() WHERE company_id = $1', C.companyId);
    expect([await existing(C), await existing(A)]).toEqual([true, false]);
    // Desconectar e reconectar mantém; apagar perde, e nem uma instância nova da mesma empresa herda.
    expect(await appError(C, "UPDATE public.evolution_tenant_instances SET connection_state = 'close', lifecycle_status = 'disconnected'")).toBe('sem erro');
    expect(await existing(C)).toBe(true);
    expect(await appError(C, 'UPDATE public.evolution_tenant_instances SET deleted_at = now()')).toBe('sem erro');
    expect(await existing(C)).toBe(false);
    expect((await rows(C, 'SELECT existing_since FROM public.evolution_tenant_instances WHERE company_id = $1', C.companyId))[0]).toEqual({ existing_since: null });
  });

  it('1. up → down → up: o estado herdado é marcado (Evolution em uso, régua que já cobrava, fila viva), e o down recusa com dado ou fora de transação', async () => {
    const errorOf = (work: Promise<unknown>) => work.then(() => 'sem erro', (error: PgError) => error.message);
    expect(await errorOf(admin.query(downSql.slice(downSql.indexOf('DO $f7b1_down$'), downSql.indexOf('$f7b1_down$;') + 12)))).toContain('DOWN_NOT_IN_TRANSACTION');
    await admin.query('BEGIN');
    expect(await errorOf(admin.query(downSql))).toContain('DZ23_F7_SAIDA_MENSAGENS_DOWN_COM_DADOS'); // a B já exige autorização
    await admin.query('ROLLBACK');

    const { scopes } = await createTenantWithCompanies(admin, 'f7b1-herdado', 4);
    const [used, open, waiting, plain] = scopes as [Scope, Scope, Scope, Scope];
    const inUse = await conversation(used, { channel: 'web_chat' });
    const queued = await conversation(plain);
    const [first, second] = [await write(plain, queued.id, 'um'), await write(plain, queued.id, 'dois')];
    await admin.query('BEGIN');
    try {
      const inside = async (scope: Scope, text: string, ...values: unknown[]) => {
        await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
        return (await admin.query<Row>(text, values)).rows;
      };
      await admin.query('ALTER TABLE public.messaging_dunning_consent DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.messaging_dunning_consent');
      await admin.query('ALTER TABLE public.messaging_dunning_consent ENABLE TRIGGER USER');
      // F7-B7: a cobrança e outros testes do mesmo banco deixam mensagens de modelo; o down recusa com elas. Só nesta transação.
      for (const text of ['ALTER TABLE public.inbox_messages NO FORCE ROW LEVEL SECURITY', 'ALTER TABLE public.inbox_messages DISABLE TRIGGER USER', 'UPDATE public.inbox_messages SET template = NULL WHERE template IS NOT NULL',
        'SET CONSTRAINTS ALL IMMEDIATE', 'ALTER TABLE public.inbox_messages ENABLE TRIGGER USER', 'ALTER TABLE public.inbox_messages FORCE ROW LEVEL SECURITY']) await admin.query(text);
      await admin.query(downSql);
      expect((await admin.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name IN ('inbox_messages', 'inbox_channel_outbox') AND column_name IN ('template', 'queue_seq', 'reason_code')")).rows[0]).toEqual({ n: 1 }); // só o da fila, de antes
      await inside(used, "UPDATE public.inbox_conversations SET channel = 'evolution' WHERE id = $1", inUse.id);
      for (const [scope, connection] of [[used, 'connecting'], [open, 'open'], [waiting, 'connecting']] as const) {
        await inside(scope, "INSERT INTO public.evolution_tenant_instances (tenant_id, company_id, instance_name, lifecycle_status, connection_state) VALUES ($1, $2, $3, 'ready', $4)", scope.tenantId, scope.companyId, `f7b1-${randomUUID()}`, connection);
      }
      for (const [scope, template] of [[used, 'cobranca_atraso'], [open, null]] as const) {
        await inside(scope, 'INSERT INTO public.fin_dunning_policies (id, tenant_id, company_id, name, is_default, whatsapp_template_name, created_by, updated_by) VALUES (gen_random_uuid(), $1, $2, $3, true, $4, $5, $5)', scope.tenantId, scope.companyId, 'Régua SINTETICA', template, 'teste:f7b1');
      }
      await admin.query(upSql);
      const marks = await Promise.resolve(inside(used, 'SELECT company_id::text AS id FROM public.evolution_tenant_instances WHERE tenant_id = $1 AND existing_since IS NOT NULL', used.tenantId));
      expect(marks.map((row) => row.id).sort()).toEqual([used.companyId, open.companyId].sort());
      expect(await inside(used, 'SELECT company_id, mode FROM public.messaging_dunning_consent WHERE tenant_id = $1', used.tenantId)).toEqual([{ company_id: used.companyId, mode: 'transicao' }]);
      const line = await inside(plain, 'SELECT message_id, conversation_id, channel FROM public.inbox_channel_outbox WHERE company_id = $1 ORDER BY queue_seq', plain.companyId);
      expect(line).toEqual([first, second].map((message) => ({ message_id: message.id, conversation_id: queued.id, channel: 'meta_whatsapp' })));
    } finally {
      await admin.query('ROLLBACK');
    }
    await rows(plain, "UPDATE public.inbox_channel_outbox SET status = 'completed' WHERE company_id = $1", plain.companyId);
  });

  it('2. três processos com quatro faixas cada: cada mensagem sai uma vez, em ordem na conversa, e a empresa lenta não segura a outra', async () => {
    const { scopes } = await createTenantWithCompanies(admin, 'f7b1-faixas', 2);
    const [slow, fast] = scopes as [Scope, Scope];
    const expected = new Map<string, string[]>();
    for (const scope of [slow, fast]) {
      for (let index = 0; index < 3; index += 1) {
        const { id, phone: number } = await conversation(scope);
        // Enfileiradas ao mesmo tempo: a ordem é a que o banco deu.
        await Promise.all(Array.from({ length: 6 }, (_, n) => write(scope, id, `${n}`)));
        const order = await rows(scope, "SELECT m.body FROM public.inbox_channel_outbox o JOIN public.inbox_messages m ON m.id = o.message_id WHERE o.conversation_id = $1 ORDER BY o.queue_seq", id);
        expected.set(number, order.map((row) => String(row.body)));
      }
    }
    const sent = new Map<string, string[]>();
    const finished = new Map<string, number>();
    let inFlight = 0;
    let most = 0;
    const busy = new Set<string>();
    const send: ChannelProvider['send'] = async (input) => {
      const number = input.recipient.externalId;
      expect(busy.has(number), 'duas da mesma conversa ao mesmo tempo').toBe(false);
      busy.add(number); inFlight += 1; most = Math.max(most, inFlight);
      await pause(input.scope.companyId === slow.companyId ? 250 : Math.random() * 15);
      sent.set(number, [...(sent.get(number) ?? []), input.body]);
      finished.set(input.scope.companyId, Date.now());
      busy.delete(number); inFlight -= 1;
      return { providerMessageId: `wamid.${randomUUID()}`, status: 'accepted' };
    };
    const processes = [1, 2, 3].map((n) => dedicated(send, 4, `f7b1-processo-${n}`));
    for (let round = 0; round < 60 && (await alive(slow)) + (await alive(fast)) > 0; round += 1) await Promise.all(processes.map((worker) => worker.runOnce(ALL_TENANTS_OUTBOX_SCOPE)));
    for (const [number, bodies] of expected) expect(sent.get(number), number).toEqual(bodies);
    expect([...sent.values()].flat()).toHaveLength(36);
    expect(finished.get(fast.companyId)!).toBeLessThan(finished.get(slow.companyId)! - 1_000);
    expect(most).toBeGreaterThan(1);
    expect(processes.reduce((total, worker) => total + worker.metrics.completed, 0)).toBeGreaterThanOrEqual(36);
  });

  it('2. limite do provedor: o canal da empresa espera, a outra empresa segue, nada gasta tentativa e a mensagem sai depois', async () => {
    const [mine, other] = [await conversation(A), await conversation(B)];
    const [held, free] = [await write(A, mine.id, 'espera'), await write(B, other.id, 'segue')];
    let refusals = 0;
    const send = vi.fn<ChannelProvider['send']>(async (input) => {
      if (input.scope.companyId === A.companyId && (refusals += 1) === 1) {
        const limit = metaFailure('130429')!;
        throw Object.assign(new Error('limite'), { code: limit.code, dispatchOutcome: limit.outcome, throttle: 'throttle' in limit ? limit.throttle : undefined });
      }
      return { providerMessageId: `wamid.${randomUUID()}`, status: 'accepted' };
    });
    const worker = dedicated(send, 2, 'f7b1-limite');
    await worker.runOnce(ALL_TENANTS_OUTBOX_SCOPE);
    expect(await state(A, held.id)).toMatchObject({ delivery_status: 'queued', reason_code: 'WHATSAPP_RATE_LIMITED', status: 'pending', attempts: 0, throttled_count: 1, dispatch_token: null });
    expect(await state(B, free.id)).toMatchObject({ delivery_status: 'accepted', status: 'completed' });
    expect(await rows(A, "SELECT consecutive FROM public.inbox_channel_throttles WHERE company_id = $1 AND channel = 'meta_whatsapp' AND paused_until > now()", A.companyId)).toEqual([{ consecutive: 1 }]);
    // Outra conversa da mesma empresa também espera: o limite é do número. Pausa esticada à mão para o teste não depender do relógio.
    await rows(A, "UPDATE public.inbox_channel_throttles SET paused_until = now() + interval '1 minute' WHERE company_id = $1 AND channel = 'meta_whatsapp'", A.companyId);
    const neighbour = await write(A, (await conversation(A)).id, 'vizinha');
    for (const round of [worker, new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, registry(send)), { workerId: 'f7b1-limite-api' })]) await round.runOnce(round === worker ? ALL_TENANTS_OUTBOX_SCOPE : A);
    expect(await state(A, neighbour.id)).toMatchObject({ delivery_status: 'queued', status: 'pending' });
    // FIX-F7-W2 (R-F7-55): o motivo que a tela mostra, lido das mesmas regras; a outra empresa não lê nada.
    const waiting = async (scope: Scope, ...messageIds: string[]) => { const found = await repository.waitingReasons({ scope, messageIds, now: new Date() }); return messageIds.map((id) => found.get(id)); };
    expect(await waiting(A, neighbour.id, held.id)).toEqual(['WHATSAPP_RATE_LIMITED', 'WHATSAPP_RATE_LIMITED']);
    expect(await waiting(B, neighbour.id, held.id, free.id)).toEqual([undefined, undefined, undefined]);
    const lone = await conversation(B);
    const [ahead, behind] = [await write(B, lone.id, 'na frente'), await write(B, lone.id, 'atrás')];
    expect(await waiting(B, ahead.id, behind.id)).toEqual(['MESSAGE_WAITING_TURN', 'MESSAGE_WAITING_PREVIOUS']);
    await rows(B, "UPDATE public.inbox_channel_outbox SET attempts = 1, next_attempt_at = now() + interval '1 minute' WHERE message_id = $1", ahead.id);
    expect(await waiting(B, ahead.id, behind.id)).toEqual(['MESSAGE_RETRY_SCHEDULED', 'MESSAGE_WAITING_PREVIOUS']);
    await rows(B, 'UPDATE public.inbox_channel_outbox SET attempts = 0, next_attempt_at = now() WHERE message_id = $1', ahead.id);
    await rows(A, "UPDATE public.inbox_channel_throttles SET paused_until = now() WHERE company_id = $1 AND channel = 'meta_whatsapp'", A.companyId);
    await vi.waitFor(async () => { await worker.runOnce(ALL_TENANTS_OUTBOX_SCOPE); expect(await state(A, neighbour.id)).toMatchObject({ delivery_status: 'accepted' }); expect(await state(A, held.id)).toMatchObject({ delivery_status: 'accepted', reason_code: null }); }, { timeout: 15_000, interval: 300 });
    expect(send.mock.calls.filter(([input]) => input.body === 'espera')).toHaveLength(2);
  });

  it('3. sem mensagem do cliente nada entra na fila; a saída gravada com a mensagem na fila impede o envio, com o motivo na mensagem', async () => {
    const silent = await conversation(A, { wrote: false });
    await expect(write(A, silent.id)).rejects.toMatchObject({ code: 'MESSAGING_WINDOW_CLOSED', statusCode: 409 });
    expect(await rows(A, 'SELECT 1 FROM public.inbox_messages WHERE conversation_id = $1', silent.id)).toEqual([]);

    const send = vi.fn<ChannelProvider['send']>(async () => ({ providerMessageId: `wamid.${randomUUID()}`, status: 'accepted' }));
    const person = await conversation(A);
    const message = await write(A, person.id);
    const { ConsentService, DrizzleMessagingPolicyRepository } = await import('../api/src/messaging-policy/index.js');
    const consents = new ConsentService<DatabaseTransaction>({ repository: new DrizzleMessagingPolicyRepository(), transaction: (scope, work) => database.withTenantScope(scope, work) });
    const contactId = String((await rows(A, 'SELECT contact_id FROM public.inbox_conversations WHERE id = $1', person.id))[0]!.contact_id);
    await pause(20);
    await consents.record(A, { contactId }, { action: 'revogado', purpose: 'todas', origin: 'telefone' }, { actorId: 'dono' });
    // Pelos dois caminhos: o worker da API e o dedicado.
    await new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, registry(send)), { workerId: 'f7b1-api' }).runOnce(A);
    expect(send).not.toHaveBeenCalled();
    expect(await state(A, message.id)).toMatchObject({ delivery_status: 'failed', reason_code: 'MESSAGING_OPTED_OUT', status: 'dead_letter', provider_message_id: null });
  });

  it('4. processo derrubado depois de o provedor aceitar e antes de o DZ23 gravar: 1 envio, incerta, nenhuma repetição', async () => {
    const simulator = await startMessagesSimulator();
    // Repassa ao simulador (que aceita e guarda) e segura a resposta: é a hora de derrubar.
    let accepted: () => void = () => undefined;
    const afterAccept = new Promise<void>((resolve) => { accepted = resolve; });
    const proxy = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => void (async () => {
        const answer = await fetch(`${simulator.url}${request.url}`, { method: 'POST', headers: { authorization: request.headers.authorization ?? '', 'content-type': 'application/json' }, body: Buffer.concat(chunks) });
        expect(answer.status).toBe(200);
        accepted();
        response.on('error', () => undefined);
      })());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const person = await conversation(C);
    simulator.openWindow(person.phone);
    const message = await write(C, person.id, 'Mensagem da queda SINTETICA');
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/f7-queda-processo.ts', import.meta.url))], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, F7_QUEDA_DATABASE_URL: appUrl, F7_QUEDA_TENANT: C.tenantId, F7_QUEDA_COMPANY: C.companyId, F7_QUEDA_PROVIDER_URL: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`,
        F7_QUEDA_ACCESS_TOKEN: MESSAGES_SIMULATOR_CREDENTIALS.whatsappAccessToken, F7_QUEDA_PHONE_NUMBER_ID: MESSAGES_SIMULATOR_CREDENTIALS.whatsappPhoneNumberId },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const exited = new Promise<NodeJS.Signals | number | null>((resolve) => child.on('exit', (code, signal) => resolve(signal ?? code)));
    try {
      await Promise.race([afterAccept, exited.then((code) => { throw new Error(`o processo terminou antes (${code}): ${output.slice(0, 500)}`); })]);
      child.kill('SIGKILL');
      expect(await exited).toBe('SIGKILL');
      expect(output).not.toContain('TERMINOU');
      expect(await state(C, message.id)).toMatchObject({ delivery_status: 'queued', status: 'processing', provider_message_id: null });
      await pause(1_200); // o lease do processo morto vence

      const send = vi.fn<ChannelProvider['send']>(async () => ({ providerMessageId: 'nunca', status: 'accepted' }));
      const api = new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, registry(send)), { workerId: 'f7b1-depois-da-queda' });
      for (let round = 0; round < 3; round += 1) { await api.runOnce(C); await dedicated(send, 4, 'f7b1-dedicado').runOnce(ALL_TENANTS_OUTBOX_SCOPE); }
      expect(send).not.toHaveBeenCalled();
      expect(simulator.sent.whatsapp.filter((item) => item.to === person.phone)).toHaveLength(1);
      expect(await state(C, message.id)).toMatchObject({ delivery_status: 'uncertain', reason_code: 'OMNICHANNEL_DISPATCH_UNCERTAIN', status: 'dead_letter', provider_message_id: null });
    } finally {
      child.kill('SIGKILL');
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
      await simulator.close();
    }
  });

  it('5. régua: transição continua como era e avisa; exigida só de ida; contagem, lote e "cobrar à mão"', async () => {
    const { scopes } = await createTenantWithCompanies(admin, 'f7b1-regua', 2);
    const [company, neighbour] = scopes as [Scope, Scope];
    const run = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
    const fx = await ledgerFixture({ repository: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository(), run, provision: (scope) => run(scope, (tx) => provisionFinanceDefaults(tx, scope)), freshScope: async () => company }, company);
    const customer = async (name: string, number: string | null) => {
      const id = randomUUID();
      await rows(company, `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, mobile, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pf', ARRAY['customer']::text[], $4, $5, 'dono', 'teste:f7b1', 'teste:f7b1')`, id, company.tenantId, company.companyId, name, number);
      const draft = titleDraft(fx, { partyId: id, parts: [12_345], dueDates: ['2026-12-01'], ownerId: 'dono' });
      await run(company, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, company, draft.doc, draft.allocations, draft.installments));
      return { id, installmentId: draft.installments[0]!.id, phone: number };
    };
    const number = () => phone().slice(2);
    const [ana, bia, caio, dora] = [await customer('Ana SINTETICA', number()), await customer('Bia SINTETICA', number()), await customer('Caio SINTETICO', number()), await customer('Dora SINTETICA', null)];
    await rows(company, "UPDATE public.fin_dunning_policies SET whatsapp_template_name = 'cobranca_atraso' WHERE company_id = $1", company.companyId);
    await admin.query("INSERT INTO public.messaging_dunning_consent (tenant_id, company_id, mode) VALUES ($1, $2, 'transicao')", [company.tenantId, company.companyId]);

    const policy = dunningConsentPolicy();
    const ask = (person: { id: string; phone: string | null }) => run(company, (tx) => policy(tx, company, { partyId: person.id, phone: `55${person.phone}`, template: { name: 'cobranca_atraso', language: 'pt_BR', params: ['a', 'b', 'c', 'd', 'e'] } }));
    const service = new DunningConsentService(run);
    const audits: string[] = [];
    const context = { actorId: 'dono', authorize: () => true, audit: async (_tx: DatabaseTransaction, event: { action: string; recordId?: string }) => { audits.push(`${event.action}:${event.recordId ?? ''}`); } };
    const batch = (ids: string[], batchKey: string, scope = company) => service.recordBatch(scope, { partyIds: ids, key: batchKey, origin: 'formulario', noticeText: 'Aceito receber cobranças da Loja SINTETICA pelo WhatsApp.' }, context);

    // Caio pediu para sair: em nenhum modo recebe.
    const { ConsentService, DrizzleMessagingPolicyRepository } = await import('../api/src/messaging-policy/index.js');
    const consents = new ConsentService<DatabaseTransaction>({ repository: new DrizzleMessagingPolicyRepository(), transaction: run });
    await consents.record(company, { partyId: caio.id }, { action: 'revogado', purpose: 'todas', origin: 'telefone' }, { actorId: 'dono' });
    expect([await ask(ana), await ask(bia), await ask(caio)]).toEqual([null, null, 'cliente_optou_por_nao_receber']);
    const before = await service.situation(company);
    expect(before).toMatchObject({ mode: 'transicao', activatedAt: null, customers: 2, withoutConsent: 2, template: { name: 'cobranca_atraso', approved: false }, warning: expect.stringContaining('2 cliente(s)') });

    // Lote: um evento por cliente, com origem e autor; repetir não duplica; quem saiu e o de outra empresa não entram.
    const outsider = randomUUID();
    expect(await batch([ana.id, caio.id, dora.id, outsider], 'lote-SINTETICO-1')).toEqual([
      { partyId: ana.id, status: 'registrada' }, { partyId: caio.id, status: 'nao_registrada', code: 'MESSAGING_OPTED_OUT' },
      { partyId: dora.id, status: 'nao_registrada', code: 'MESSAGING_PHONE_REQUIRED' }, { partyId: outsider, status: 'nao_registrada', code: 'MESSAGING_CONTACT_NOT_FOUND' },
    ]);
    expect(await batch([ana.id], 'lote-SINTETICO-1')).toEqual([{ partyId: ana.id, status: 'ja_registrada' }]);
    expect(await batch([ana.id], 'lote-SINTETICO-2', neighbour)).toEqual([{ partyId: ana.id, status: 'nao_registrada', code: 'MESSAGING_CONTACT_NOT_FOUND' }]);
    expect(audits).toEqual([`messaging.consent.granted:${ana.id}`]);
    expect(await rows(company, 'SELECT origin, created_by FROM public.messaging_consent_events WHERE party_id = $1', ana.id)).toEqual([{ origin: 'formulario', created_by: 'dono' }]);
    expect(await ask(caio)).toBe('cliente_optou_por_nao_receber');

    // Ligar: confere a contagem e o modelo; depois, não volta.
    await expect(service.activate(company, 2, context)).rejects.toMatchObject({ code: 'DUNNING_CONSENT_COUNT_CHANGED', details: { withoutConsent: 1 } });
    await expect(service.activate(company, 1, context)).rejects.toMatchObject({ code: 'DUNNING_CONSENT_TEMPLATE_NOT_APPROVED' });
    await rows(company, `INSERT INTO public.messaging_templates (tenant_id, company_id, meta_template_id, name, language, category, status, body_text, variables, supported, synced_at)
      VALUES ($1, $2, 'SINTETICO-1', 'cobranca_atraso', 'pt_BR', 'utilidade', 'APPROVED', '{{1}} {{2}} {{3}} {{4}} {{5}}', '["1","2","3","4","5"]'::jsonb, true, now())`, company.tenantId, company.companyId);
    expect(await service.activate(company, 1, context)).toMatchObject({ mode: 'exigida', activatedAt: expect.any(String), withoutConsent: 1, warning: null });
    await expect(service.activate(company, 1, context)).rejects.toMatchObject({ code: 'DUNNING_CONSENT_ALREADY_REQUIRED' });
    expect([await ask(ana), await ask(bia), await ask(caio)]).toEqual([null, 'whatsapp_sem_consentimento', 'cliente_optou_por_nao_receber']);
    expect((await service.situation(neighbour)).mode).toBe('exigida'); // sem linha, vale a regra

    // "Cobrar à mão": Bia só tem WhatsApp e foi pulada; com e-mail enviado, sai da lista; vizinha não vê.
    const stepId = (await rows(company, 'SELECT s.id FROM public.fin_dunning_steps s WHERE s.company_id = $1 ORDER BY s.position LIMIT 1', company.companyId))[0]!.id;
    const message = async (channel: string, status: string, reason: string | null) => {
      const id = randomUUID();
      await rows(company, `INSERT INTO public.fin_dunning_messages (id, tenant_id, company_id, installment_id, step_id, party_id, channel, status, scheduled_for, created_by, updated_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'agendada', now(), 'teste:f7b1', 'teste:f7b1')`, id, company.tenantId, company.companyId, bia.installmentId, stepId, bia.id, channel);
      if (status !== 'agendada') await rows(company, 'UPDATE public.fin_dunning_messages SET status = $2, skip_reason = $3 WHERE id = $1', id, status, reason);
    };
    const everything = { costCenterIds: 'all', bankAccountIds: 'all' } as const;
    await message('whatsapp', 'pulada', 'whatsapp_sem_consentimento');
    await message('email', 'pulada', 'sem_contato');
    expect(await service.manualCollection(company, everything)).toEqual({ count: 1, items: [{ partyId: bia.id, partyName: 'Bia SINTETICA', openCents: 12_345, oldestDueDate: '2026-12-01', installments: [{ installmentId: bia.installmentId, dueDate: '2026-12-01', openCents: 12_345 }] }] });
    expect((await service.manualCollection(company, { ...everything, ownerId: 'outra-pessoa' })).count).toBe(0);
    expect((await service.manualCollection(company, { ...everything, costCenterIds: [] })).count).toBe(0);
    expect((await service.manualCollection(neighbour, everything)).count).toBe(0);
    // Pelas rotas: "só os seus" não alcança o cadastro de outro dono; a chave é obrigatória; a trilha sai na mesma transação.
    const http = await buildDunningApp(company);
    Object.defineProperty(http.app, 'database', { value: database });
    try {
      const call = async (actor: string, method: 'GET' | 'POST', url: string, payload?: object, idempotencyKey?: string) => {
        const response = await http.app.inject({ method, url, headers: { 'x-test-actor': actor, ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) }, ...(payload ? { payload } : {}) });
        return { status: response.statusCode, data: (response.json() as { data: Row }).data };
      };
      const body = { partyIds: [bia.id], origin: 'presencial', noticeText: 'Aceito receber cobranças da Loja SINTETICA.' };
      expect((await call('dono', 'GET', '/api/finance/dunning/whatsapp-consent')).data).toMatchObject({ mode: 'exigida', withoutConsent: 1 });
      expect((await call('dono', 'GET', '/api/finance/dunning/manual-collection')).data).toMatchObject({ count: 1 });
      expect((await call('vendedor', 'GET', '/api/finance/dunning/manual-collection')).data).toMatchObject({ count: 0, items: [] });
      expect((await call('dono', 'POST', '/api/finance/dunning/consents', body)).status).toBe(400);
      expect((await call('vendedor', 'POST', '/api/finance/dunning/consents', body, 'lote-SINTETICO-rota-1')).data).toMatchObject({ registered: 0, results: [{ code: 'MESSAGING_CONTACT_NOT_FOUND' }] });
      expect((await call('dono', 'POST', '/api/finance/dunning/consents', body, 'lote-SINTETICO-rota-2')).data).toMatchObject({ registered: 1, results: [{ partyId: bia.id, status: 'registrada' }] });
      expect(http.auditStore.rows.filter((row) => row.action === 'messaging.consent.granted')).toHaveLength(1);
      expect((await call('dono', 'GET', '/api/finance/dunning/whatsapp-consent')).data).toMatchObject({ withoutConsent: 0 });
      expect(await ask(bia)).toBeNull();
      expect((await call('dono', 'POST', '/api/finance/dunning/whatsapp-consent/activate', { withoutConsent: 0 })).status).toBe(409);
    } finally { await http.app.close(); }

    await message('sms', 'agendada', null);
    expect((await service.manualCollection(company, everything)).count).toBe(0);
  });
});
