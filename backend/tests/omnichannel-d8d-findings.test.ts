import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import {
  ChannelProviderRegistry,
  createOmnichannelOutboxProcessor,
  InMemoryOmnichannelRepository,
  OMNICHANNEL_WORKER_SERVICE_NAME,
  OmnichannelError,
  OmnichannelOutboxWorker,
} from '../api/src/omnichannel/index.js';
import { readOmnichannelWorkerSettings, startOmnichannelOutboxWorker } from '../api/src/scheduler/omnichannel-outbox.runtime.js';
import { clienteEscreveu, clienteEscreveuNoApp } from './helpers/cliente-escreveu.js';

import type { ChannelOutboxLease, InMemoryOmnichannelRepository as Repo, OmnichannelOutboxLeaseStore } from '../api/src/omnichannel/index.js';

/*
 * F0-D8d: achados não bloqueantes das auditorias da D8c (Codex, Qwen, DeepSeek).
 */
const serviceToken = 'dz23-omni-worker-token-3b9f0c2d7e8a4f61a5c2e7d1';
const scope = { tenantId: 'tenant-d8d-a', companyId: 'company-d8d-a' };

afterEach(() => { vi.restoreAllMocks(); });

// ---------------------------------------------------------------------------------------------
// Item 1: modo api no compose (worker recebe a URL da API sempre). O worker sobe, ignora a rota
// e avisa; não reclama outbound_send (quem envia é a API).
// ---------------------------------------------------------------------------------------------
describe('item 1: worker no modo api com URL/token do compose (F0-D8d)', () => {
  const base = { DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23' };

  it('aceita URL e token no modo api, ignora os dois e marca que ignorou', () => {
    const settings = readOmnichannelWorkerSettings({ ...base, OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'api', OMNICHANNEL_API_INTERNAL_URL: 'http://dz23-api:3333', OMNICHANNEL_WORKER_SERVICE_TOKEN: serviceToken });
    expect(settings).toMatchObject({ apiInternalUrl: undefined, serviceToken: undefined, dispatchRouteIgnored: true });
    expect(readOmnichannelWorkerSettings({ ...base, OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'api' })).toMatchObject({ dispatchRouteIgnored: false });
    // URL inválida continua recusada (não é "ignorar qualquer coisa").
    expect(() => readOmnichannelWorkerSettings({ ...base, OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'api', OMNICHANNEL_API_INTERNAL_URL: 'ftp://x' })).toThrow(/OMNICHANNEL_API_INTERNAL_URL/u);
  });

  it('sobe, avisa no log (sem o token) e só reclama inbound_received', async () => {
    // F0-D8e item 7: a fila tem uma linha outbound_send DE VERDADE ao lado da entrada; o teste
    // prova que ela não é reclamada nem despachada (antes a fila vinha vazia e nada era provado).
    const row = (id: string, effect: string) => ({
      id, tenant_id: scope.tenantId, company_id: scope.companyId, message_id: `${id.slice(0, -1)}m`, effect, status: 'processing', attempts: 0,
      next_attempt_at: new Date(0), lease_owner: 'w', lease_token: `${id.slice(0, -1)}t`, lease_expires_at: new Date(Date.now() + 30_000), correlation_id: `${id.slice(0, -1)}c`,
    });
    const inbound = row('00000000-0000-4000-8000-0000000000a1', 'inbound_received');
    const outbound = row('00000000-0000-4000-8000-0000000000b1', 'outbound_send');
    let pending = [outbound, inbound];
    const returned: string[] = [];
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const query = vi.fn(async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      if (text.includes('claim_omnichannel_outbox')) {
        // Mesma semântica das funções: a de dois argumentos só reclama inbound_received.
        const effects = text.includes('$3::text[]') ? values[2] as string[] : ['inbound_received'];
        const rows = pending.filter((item) => effects.includes(item.effect)).slice(0, 1);
        pending = pending.filter((item) => !rows.includes(item));
        returned.push(...rows.map((item) => item.id));
        return { rows };
      }
      if (text.includes('complete_omnichannel_outbox(')) return { rows: [{ ...inbound, status: 'completed', reason_code: null }] };
      return { rows: [] };
    });
    const lines: string[] = [];
    const at = (level: string) => (payload: Record<string, unknown>, message?: string) => { lines.push(JSON.stringify({ level, ...payload, message })); };
    const exit = vi.fn();
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 500 }));
    const settings = readOmnichannelWorkerSettings({ ...base, OUTBOX_WORKER_ONCE: 'true', OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'api', OMNICHANNEL_API_INTERNAL_URL: 'http://dz23-api:3333', OMNICHANNEL_WORKER_SERVICE_TOKEN: serviceToken });
    await startOmnichannelOutboxWorker({ settings, pool: { query, end: vi.fn(async () => undefined), connect: vi.fn(async () => ({ query, release: vi.fn() })) }, logger: { info: at('info'), warn: at('warn'), error: at('error') }, exit, fetch: fetchImpl as unknown as typeof fetch });
    expect(exit).toHaveBeenCalledWith(0);
    const claims = calls.filter((call) => call.text.includes('claim_omnichannel_outbox'));
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every((call) => call.text === 'SELECT * FROM public.claim_omnichannel_outbox($1::integer, $2::integer)')).toBe(true);
    // A entrada foi reclamada e concluída; a saída continua na fila, nunca reclamada nem enviada.
    expect(returned).toEqual([inbound.id]);
    expect(calls.filter((call) => call.text.includes('complete_omnichannel_outbox(')).map((call) => call.values[0])).toEqual([inbound.id]);
    expect(pending).toEqual([outbound]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(calls.some((call) => call.values.includes(outbound.id) || call.values.includes(outbound.lease_token))).toBe(false);
    expect(lines.some((line) => line.includes('"level":"warn"') && line.includes('omnichannel_outbox.dispatch_route_ignored'))).toBe(true);
    expect(lines.join(' ')).not.toContain(serviceToken);
  });
});

// ---------------------------------------------------------------------------------------------
// Item 3: erro de configuração da rota = pausa com backoff exponencial limitado e nova tentativa
// automática (nunca reenvia: a linha volta sem envio começado).
// ---------------------------------------------------------------------------------------------
function lease(id: string): ChannelOutboxLease {
  return {
    ...scope, id, messageId: `message-${id}`, effect: 'outbound_send', status: 'processing', attempts: 0,
    nextAttemptAt: new Date(0), leaseOwner: 'w', leaseToken: `token-${id}`, leaseExpiresAt: new Date(0), correlationId: `corr-${id}`,
  } as ChannelOutboxLease;
}

function pausingStore(ids: string[]) {
  const pending = [...ids];
  const claims: number[] = [];
  const store: OmnichannelOutboxLeaseStore = {
    // F0-D8e: respeita o filtro de efeitos (durante a pausa só inbound_received é pedido).
    claimOutbox: vi.fn(async (input) => {
      if (input.effects && !input.effects.includes('outbound_send')) return [];
      claims.push(1); const id = pending.shift(); return id ? [lease(id)] : [];
    }),
    completeOutbox: vi.fn(async () => true),
    renewOutbox: vi.fn(async () => true),
    failClaimedOutbox: vi.fn(async () => undefined),
    completeSentOutbox: vi.fn(async () => true),
    // Erro de configuração: a linha volta para a fila sem gastar tentativa.
    releaseClaimedOutbox: vi.fn(async (input) => { pending.unshift(input.id); return true; }),
  };
  return { store, claims, pending: () => pending };
}

const configError = () => Object.assign(new Error('INTERNAL_SERVICE_INVALID_TOKEN'), { name: 'OutboxDispatchFailed', reasonCode: 'INTERNAL_SERVICE_INVALID_TOKEN', configError: true });

describe('item 3: pausa com backoff em erro de configuração (F0-D8d)', () => {
  it('pausa, não reclama durante a pausa, tenta de novo sozinha e dobra a pausa até o teto', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const { store, claims } = pausingStore(['r1']);
    const process = vi.fn(async () => { throw configError(); });
    const worker = new OmnichannelOutboxWorker(store, process, { workerId: 'w-pausa', now: () => new Date(clock), configPause: { initialMs: 1_000, maxMs: 4_000 } });

    await worker.runOnce(scope);
    expect(process).toHaveBeenCalledTimes(1);
    expect(store.releaseClaimedOutbox).toHaveBeenCalledTimes(1);
    expect(store.failClaimedOutbox).not.toHaveBeenCalled();
    expect(worker.pause).toMatchObject({ reasonCode: 'INTERNAL_SERVICE_INVALID_TOKEN', consecutive: 1, until: new Date(clock + 1_000) });

    // Dentro da pausa: nenhum claim de outbound_send.
    clock += 999;
    const before = claims.length;
    await worker.runOnce(scope);
    expect(claims.length).toBe(before);

    // Pausa vencida: tenta de novo (a mesma linha, que voltou para a fila) e dobra a pausa.
    for (const [consecutive, expected] of [[2, 2_000], [3, 4_000], [4, 4_000]] as const) {
      clock = worker.pause!.until.getTime();
      await worker.runOnce(scope);
      expect(worker.pause).toMatchObject({ consecutive, until: new Date(clock + expected) });
    }
    expect(process).toHaveBeenCalledTimes(4);
    expect(store.failClaimedOutbox).not.toHaveBeenCalled();
  });

  it('a rota volta a responder: a linha é enviada uma vez e a pausa some', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const { store } = pausingStore(['r1']);
    const process = vi.fn()
      .mockRejectedValueOnce(configError())
      .mockResolvedValueOnce({ providerMessageId: 'EVO-VOLTOU' });
    const worker = new OmnichannelOutboxWorker(store, process, { workerId: 'w-volta', now: () => new Date(clock), configPause: { initialMs: 1_000, maxMs: 4_000 } });
    await worker.runOnce(scope);
    expect(worker.pause).toBeDefined();
    clock += 1_000;
    await worker.runOnce(scope);
    expect(worker.pause).toBeUndefined();
    expect(store.completeSentOutbox).toHaveBeenCalledTimes(1);
    expect(process).toHaveBeenCalledTimes(2);
  });

  it('health do processo dedicado: 503 durante a pausa, 200 quando a rota responde', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const row = {
      id: '00000000-0000-4000-8000-0000000000d1', tenant_id: scope.tenantId, company_id: scope.companyId, message_id: '00000000-0000-4000-8000-0000000000d2',
      effect: 'outbound_send', status: 'processing', attempts: 0, next_attempt_at: new Date(0), lease_owner: 'w', lease_token: '00000000-0000-4000-8000-0000000000d3',
      lease_expires_at: new Date(0), correlation_id: '00000000-0000-4000-8000-0000000000d4',
    };
    let pending = [row];
    const calls: string[] = [];
    const query = vi.fn(async (text: string, values: unknown[] = []) => {
      calls.push(text);
      if (/^(BEGIN|COMMIT|ROLLBACK)$/u.test(text) || text.startsWith("SELECT set_config('dz23.tenant_id'")) return { rows: [] };
      // A função de dois argumentos só reclama inbound_received (F0-D8e: usada durante a pausa).
      if (text.includes('claim_omnichannel_outbox($1::integer, $2::integer)')) return { rows: [] };
      if (text.includes('claim_omnichannel_outbox')) { const rows = pending.slice(0, 1); pending = pending.slice(rows.length); return { rows }; }
      if (text.includes('release_omnichannel_outbox')) { pending = [row]; return { rows: [{ ...row, status: 'pending', reason_code: values[2] }] }; }
      if (text.includes('complete_omnichannel_outbox_sent')) return { rows: [{ ...row, status: 'completed', reason_code: null, provider_message_id: values[2] }] };
      if (text.includes('omnichannel_outbox_backlog')) return { rows: [{ backlog: '0', oldest_pending_seconds: 0, dead_letter: '0' }] };
      throw new Error(`unexpected query: ${text}`);
    });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json(401, { success: false, code: 'INTERNAL_SERVICE_INVALID_TOKEN', error: { code: 'INTERNAL_SERVICE_INVALID_TOKEN' } }))
      .mockResolvedValueOnce(json(200, { success: true, data: { status: 'sent', providerMessageId: 'EVO-OK' } }));
    const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const handle = await startOmnichannelOutboxWorker({
      settings: readOmnichannelWorkerSettings({
        DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23', OMNICHANNEL_API_INTERNAL_URL: 'http://dz23-api:3333', OMNICHANNEL_WORKER_SERVICE_TOKEN: serviceToken,
        OUTBOX_WORKER_ONCE: 'false', OMNICHANNEL_WORKER_HEALTH_PORT: '0', OMNICHANNEL_WORKER_HEALTH_HOST: '127.0.0.1', OMNICHANNEL_WORKER_INTERVAL_MS: '100000',
      }),
      pool: { query, end: vi.fn(async () => undefined), connect: vi.fn(async () => ({ query, release: vi.fn() })) }, logger: quiet, exit: vi.fn(),
      fetch: fetchImpl as unknown as typeof fetch, now: () => new Date(clock),
    });
    try {
      const address = handle.server!.address() as { port: number };
      const health = async () => { const response = await fetch(`http://127.0.0.1:${address.port}/health`); return { status: response.status, body: await response.json() as Record<string, unknown> }; };
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(await health()).toMatchObject({ status: 503, body: { error: 'OUTBOX_DISPATCH_CONFIG_INVALID', code: 'INTERNAL_SERVICE_INVALID_TOKEN' } });
      // Ainda na pausa: o tick não reclama outbound_send (só a entrada, pela função de dois argumentos).
      const sendClaims = () => calls.filter((text) => text.includes('claim_omnichannel_outbox($1::integer, $2::integer, $3::text[])')).length;
      const claimsBefore = sendClaims();
      await handle.tick();
      expect(sendClaims()).toBe(claimsBefore);
      expect(calls.filter((text) => text.includes('claim_omnichannel_outbox($1::integer, $2::integer)')).length).toBeGreaterThan(0);
      expect((await health()).status).toBe(503);
      // Pausa vencida: tenta de novo sozinho, a rota responde, a linha conclui e o health volta a 200.
      clock += 60 * 60_000;
      await handle.tick();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(calls.filter((text) => text.includes('complete_omnichannel_outbox_sent'))).toHaveLength(1);
      expect(await health()).toMatchObject({ status: 200 });
    } finally {
      await handle.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Item 2 e 8 (mentions): reenvio manual no máximo uma vez por mensagem original.
// ---------------------------------------------------------------------------------------------
async function inboxFixture() {
  const inbox = new InMemoryInboxRepository();
  inbox.queues.push({ ...scope, id: 'queue-d8d', name: 'QA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const repository = clienteEscreveu(new InMemoryOmnichannelRepository(inbox));
  const service = new InboxService(inbox, () => new Date('2026-11-30T10:00:00Z'), repository);
  const conversation = await service.create({
    ...scope, actorId: 'qa', queueId: 'queue-d8d', customerName: 'Contato controlado', channel: 'web_chat',
    providerConversationId: 'd8d@example.invalid', recipient: { externalId: 'd8d@example.invalid' },
  });
  const other = await service.create({
    ...scope, actorId: 'qa', queueId: 'queue-d8d', customerName: 'Outro contato', channel: 'web_chat',
    providerConversationId: 'd8d-outro@example.invalid', recipient: { externalId: 'd8d-outro@example.invalid' },
  });
  const original = await service.addMessage({
    ...scope, actorId: 'qa', conversationId: conversation.id, body: 'oi @Ana tudo certo', direction: 'outbound',
    idempotencyKey: 'd8d-original-000001', mentions: [{ actorId: 'ana', offset: 3, length: 4 }],
  });
  inbox.messages.find((item) => item.id === original.id)!.deliveryStatus = 'uncertain';
  const resend = (messageId: string, idempotencyKey: string, conversationId = conversation.id) =>
    service.resendUncertainMessage({ ...scope, actorId: 'qa', conversationId, messageId, idempotencyKey });
  return { inbox, repository, service, conversation, other, original, resend };
}

describe('item 2: reenvio manual só uma vez por mensagem original (F0-D8d)', () => {
  it('dois reenvios da mesma original com chaves diferentes: só uma mensagem nova; o segundo é 409', async () => {
    const { inbox, repository, original, resend } = await inboxFixture();
    const first = await resend(original.id, 'd8d-resend-key-00001');
    expect(first).toMatchObject({ direction: 'outbound', resendOfMessageId: original.id });
    await expect(resend(original.id, 'd8d-resend-key-00002')).rejects.toMatchObject({ code: 'INBOX_MESSAGE_ALREADY_RESENT', statusCode: 409 });
    expect(inbox.messages.filter((item) => item.resendOfMessageId === original.id)).toHaveLength(1);
    expect(repository.outbox.filter((item) => item.effect === 'outbound_send')).toHaveLength(2);
  });

  it('dois reenvios simultâneos com chaves diferentes: o repositório garante uma só', async () => {
    const { inbox, original, resend } = await inboxFixture();
    const results = await Promise.allSettled([resend(original.id, 'd8d-resend-race-0001'), resend(original.id, 'd8d-resend-race-0002')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'INBOX_MESSAGE_ALREADY_RESENT' } });
    expect(inbox.messages.filter((item) => item.resendOfMessageId === original.id)).toHaveLength(1);
  });

  it('replay pela mesma chave devolve o reenvio só se for da MESMA original; chave de envio normal não serve', async () => {
    const { service, conversation, original, resend } = await inboxFixture();
    const first = await resend(original.id, 'd8d-resend-replay-001');
    await expect(resend(original.id, 'd8d-resend-replay-001')).resolves.toMatchObject({ id: first.id });
    // Outra original incerta na mesma conversa, com a chave de um reenvio anterior: conflito.
    const second = await service.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body: 'segunda', direction: 'outbound', idempotencyKey: 'd8d-original-000002' });
    await expect(resend(second.id, 'd8d-resend-replay-001')).rejects.toMatchObject({ code: 'INBOX_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    // A chave de um envio normal (não reenvio) também não devolve aquela mensagem.
    await expect(resend(original.id, 'd8d-original-000002')).rejects.toMatchObject({ code: 'INBOX_IDEMPOTENCY_CONFLICT', statusCode: 409 });
  });

  it('a original pedida por outra conversa da mesma empresa: 404, sem mensagem nova', async () => {
    const { inbox, other, original, resend } = await inboxFixture();
    await expect(resend(original.id, 'd8d-resend-other-0001', other.id)).rejects.toMatchObject({ code: 'INBOX_MESSAGE_NOT_FOUND', statusCode: 404 });
    expect(inbox.messages.filter((item) => item.resendOfMessageId)).toHaveLength(0);
  });

  it('o reenvio mantém as menções da original (item 8)', async () => {
    const { original, resend } = await inboxFixture();
    const first = await resend(original.id, 'd8d-resend-mention-01');
    expect(first.mentions).toEqual([{ actorId: 'ana', offset: 3, length: 4 }]);
  });
});

// ---------------------------------------------------------------------------------------------
// Item 6: provedor não registrado é falha ANTES do envio: libera o token (not_attempted).
// ---------------------------------------------------------------------------------------------
describe('item 6: provedor não registrado não vira incerto (F0-D8d)', () => {
  it('libera o token e responde 503 OUTBOUND_PROVIDER_NOT_ATTEMPTED; a mensagem não fica incerta', async () => {
    const workerToken = serviceToken;
    const context = await buildTestApp({ OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated', OMNICHANNEL_WORKER_SERVICE_TOKEN: workerToken });
    try {
      await context.app.ready();
      const app = context.app;
      const repo = app.omnichannelDispatch.repository as Repo;
      clienteEscreveuNoApp(app);
      const queue = await app.inbox.createQueue({ ...scope, actorId: 'qa', name: 'Fila d8d', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
      const conversation = await app.inbox.create({ ...scope, actorId: 'qa', queueId: queue.id, customerName: 'Contato', channel: 'web_chat', providerConversationId: 'd8d-prov@example.invalid', recipient: { externalId: 'd8d-prov@example.invalid' } });
      const message = await app.inbox.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body: 'sem provedor', direction: 'outbound', idempotencyKey: 'd8d-provider-000001' });
      vi.spyOn(app.omnichannel.providers, 'require').mockImplementation(() => { throw new OmnichannelError('CHANNEL_PROVIDER_BLOCKED_EXTERNAL', 'no provider', 503); });
      const [claimed] = await repo.claimOutbox({ scope, workerId: 'w', limit: 1, leaseMs: 30_000, maxAttempts: 5, now: new Date() });
      const response = await app.inject({ method: 'POST', url: `/api/internal/omnichannel/outbox/${claimed!.id}/dispatch`,
        headers: { 'x-internal-service-token': workerToken, 'x-internal-service-name': OMNICHANNEL_WORKER_SERVICE_NAME }, payload: { leaseToken: claimed!.leaseToken } });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: 'OUTBOUND_PROVIDER_NOT_ATTEMPTED', details: { reasonCode: 'CHANNEL_PROVIDER_BLOCKED_EXTERNAL' } });
      // F0-D8e item 7: afirma a linha e o estado EXATO (antes: `?.` que passava com linha ausente
      // e `.not.toBe('uncertain')`, que aceitava qualquer outro estado).
      const row = repo.outbox.find((item) => item.id === claimed!.id);
      expect(row).toBeDefined();
      expect(row).toMatchObject({ status: 'processing', leaseToken: claimed!.leaseToken, attempts: 0 });
      expect(row!.dispatchToken).toBeUndefined();
      expect(row!.providerMessageId).toBeUndefined();
      const stored = repo.messages.find((item) => item.id === message.id);
      expect(stored).toBeDefined();
      expect(stored!.deliveryStatus).toBe('queued');
    } finally {
      await context.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Item 8: already_sent sem mensagem para correlacionar vira aviso com ids (sem conteúdo) no
// worker interno da API.
// ---------------------------------------------------------------------------------------------
describe('item 8: correlated:false registrado no worker interno (F0-D8d)', () => {
  it('avisa com ids e sem conteúdo', async () => {
    // F0-D8e item 7: cenário real (sem dublê do dispatcher). A mensagem tem corpo e destinatário
    // SENTINELA; o envio já saiu (id do provedor gravado) e o contato some, então o dispatcher
    // não consegue correlacionar. Nenhum campo de nenhum log pode carregar a sentinela.
    const sentinel = 'SENTINELA-CONTEUDO-7f3a9c';
    const inbox = new InMemoryInboxRepository();
    inbox.queues.push({ ...scope, id: 'queue-log', name: 'QA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
    const repository = clienteEscreveu(new InMemoryOmnichannelRepository(inbox));
    const service = new InboxService(inbox, () => new Date('2026-11-30T10:00:00Z'), repository);
    const conversation = await service.create({
      ...scope, actorId: 'qa', queueId: 'queue-log', customerName: `Cliente ${sentinel}`, channel: 'web_chat',
      providerConversationId: `${sentinel}@example.invalid`, recipient: { externalId: `${sentinel}@example.invalid`, email: `${sentinel}@example.invalid` },
    });
    const message = await service.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body: `corpo ${sentinel}`, direction: 'outbound', idempotencyKey: 'd8e-log-sentinel-0001' });
    const now = new Date('2026-11-30T10:00:01Z');
    const [claimed] = await repository.claimOutbox({ scope, workerId: 'w', limit: 1, leaseMs: 30_000, maxAttempts: 5, now });
    expect(claimed!.messageId).toBe(message.id);
    // Envio anterior concluiu no provedor (finish gravou o id); depois o contato sumiu.
    repository.outbox.find((item) => item.id === claimed!.id)!.providerMessageId = 'EVO-SEM-MSG';
    repository.contacts.splice(0, repository.contacts.length);
    const logged: unknown[] = [];
    const warn = vi.fn((...args: unknown[]) => { logged.push(args); });
    const processor = createOmnichannelOutboxProcessor(repository, new ChannelProviderRegistry(), () => now, { warn });
    await processor(claimed!, { idempotencyKey: claimed!.correlationId, correlationId: claimed!.correlationId, leaseToken: claimed!.leaseToken });
    expect(warn).toHaveBeenCalledTimes(1);
    const [payload] = warn.mock.calls[0]!;
    expect(payload).toEqual({ event: 'omnichannel_outbox.already_sent_uncorrelated', outboxId: claimed!.id, messageId: message.id,
      correlationId: claimed!.correlationId, tenantId: scope.tenantId, companyId: scope.companyId });
    // A sentinela existe no repositório (o teste é capaz de vê-la) mas não em nenhum log.
    expect(JSON.stringify(inbox.messages)).toContain(sentinel);
    expect(JSON.stringify(logged)).not.toContain(sentinel);
    expect(JSON.stringify(logged)).not.toContain('EVO-SEM-MSG');
  });
});
