import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { OMNICHANNEL_WORKER_SERVICE_NAME } from '../api/src/omnichannel/index.js';
import { clienteEscreveu } from './helpers/cliente-escreveu.js';

import type { InMemoryOmnichannelRepository } from '../api/src/omnichannel/index.js';

/*
 * F0-D8b (DEC-51): rota interna que o processo dedicado da fila usa para pedir o envio de um
 * `outbound_send`. A API confere token do serviço, nome do serviço, rota liberada para ele e
 * lease vivo daquela linha; carrega o conteúdo no escopo da própria linha e envia pelo
 * provedor da empresa. Aqui o banco é o repositório em memória da API de teste.
 */
const workerToken = 'dz23-omni-worker-token-3b9f0c2d7e8a4f61a5c2e7d1';
const internalToken = 'dz23-test-internal-token-7fcd6a9e4b218530';
const a = { tenantId: 'tenant-dispatch-a', companyId: 'company-dispatch-a' };
const b = { tenantId: 'tenant-dispatch-b', companyId: 'company-dispatch-b' };
const url = (id: string) => `/api/internal/omnichannel/outbox/${id}/dispatch`;
const workerHeaders = { 'x-internal-service-token': workerToken, 'x-internal-service-name': OMNICHANNEL_WORKER_SERVICE_NAME };

type Context = Awaited<ReturnType<typeof buildTestApp>>;
const contexts: Context[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (contexts.length) await contexts.pop()!.close();
});

async function dedicatedApp(extra: Record<string, string> = {}) {
  const context = await buildTestApp({
    OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated',
    OMNICHANNEL_WORKER_SERVICE_TOKEN: workerToken,
    ...extra,
  });
  contexts.push(context);
  await context.app.ready();
  return context;
}

/** Cria uma conversa web_chat + mensagem de saída no escopo e reclama a linha como o worker faria. */
async function claimedOutbound(context: Context, scope: { tenantId: string; companyId: string }, body: string) {
  const app = context.app;
  clienteEscreveu(app.omnichannelDispatch.repository as InMemoryOmnichannelRepository);
  const queue = await app.inbox.createQueue({ ...scope, actorId: 'qa', name: `Fila ${body}`, routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const conversation = await app.inbox.create({
    ...scope, actorId: 'qa', queueId: queue.id, customerName: 'Contato controlado', channel: 'web_chat',
    providerConversationId: `controlled-${body}@example.invalid`, recipient: { externalId: `controlled-${body}@example.invalid` },
  });
  const message = await app.inbox.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body, direction: 'outbound', idempotencyKey: `dispatch-${body}-0001` });
  const repository = app.omnichannelDispatch.repository as InMemoryOmnichannelRepository;
  const [lease] = await repository.claimOutbox({ scope, workerId: 'dz23-worker-omnichannel-test', limit: 1, leaseMs: 30_000, maxAttempts: 5, now: new Date() });
  if (!lease || lease.effect !== 'outbound_send') throw new Error('fixture without outbound lease');
  return { repository, lease, message };
}

function fakeProvider(context: Context) {
  const send = vi.fn(async (input: { idempotencyKey: string }) => ({ providerMessageId: `controlled:${input.idempotencyKey}`, status: 'accepted' as const }));
  vi.spyOn(context.app.omnichannel.providers, 'require').mockReturnValue({ channel: 'web_chat', health: async () => ({ state: 'healthy' }), send });
  return send;
}

describe('rota interna de envio da fila do omnichannel (F0-D8b)', () => {
  it('só existe com o modo dedicado ligado; o modo api segue sem a rota', async () => {
    const context = await buildTestApp();
    contexts.push(context);
    // Sem o modo dedicado o nome do worker nem é reconhecido, e a rota não existe.
    const named = await context.app.inject({ method: 'POST', url: url('00000000-0000-4000-8000-000000000001'), headers: workerHeaders, payload: { leaseToken: '00000000-0000-4000-8000-000000000002' } });
    expect(named.statusCode).toBe(403);
    const response = await context.app.inject({ method: 'POST', url: url('00000000-0000-4000-8000-000000000001'), headers: { 'x-internal-service-token': internalToken }, payload: { leaseToken: '00000000-0000-4000-8000-000000000002' } });
    expect(response.statusCode).toBe(404);
  });

  it('recusa sem token, com token errado, com nome de serviço errado e com o token interno padrão', async () => {
    const context = await dedicatedApp();
    const send = fakeProvider(context);
    const { lease } = await claimedOutbound(context, a, 'auth');
    const payload = { leaseToken: lease.leaseToken };

    const noToken = await context.app.inject({ method: 'POST', url: url(lease.id), payload });
    expect(noToken.statusCode).toBe(401);
    expect(noToken.json()).toMatchObject({ code: 'INTERNAL_SERVICE_AUTH_REQUIRED' });

    const wrongToken = await context.app.inject({ method: 'POST', url: url(lease.id), payload,
      headers: { ...workerHeaders, 'x-internal-service-token': `${workerToken.slice(0, -1)}0` } });
    expect(wrongToken.statusCode).toBe(401);

    const wrongName = await context.app.inject({ method: 'POST', url: url(lease.id), payload,
      headers: { ...workerHeaders, 'x-internal-service-name': 'dz23-outro-servico' } });
    expect(wrongName.statusCode).toBe(403);
    expect(wrongName.json()).toMatchObject({ code: 'INTERNAL_SERVICE_NOT_ALLOWED' });

    // O token do worker com o nome de serviço padrão também não serve (cada nome tem o seu token).
    const swappedName = await context.app.inject({ method: 'POST', url: url(lease.id), payload,
      headers: { ...workerHeaders, 'x-internal-service-name': 'dz23-internal' } });
    expect(swappedName.statusCode).toBe(403);

    // O token interno padrão autentica como dz23-internal, mas a rota é só do worker.
    const defaultService = await context.app.inject({ method: 'POST', url: url(lease.id), payload,
      headers: { 'x-internal-service-token': internalToken } });
    expect(defaultService.statusCode).toBe(403);
    expect(defaultService.json()).toMatchObject({ code: 'INTERNAL_SERVICE_NOT_ALLOWED' });

    expect(send).not.toHaveBeenCalled();
  });

  it('o nome de serviço do worker só alcança a própria rota (allowlist de rota)', async () => {
    const context = await dedicatedApp();
    const other = await context.app.inject({ method: 'GET', url: '/api/inbox/queues', headers: workerHeaders });
    expect(other.statusCode).toBe(403);
    expect(other.json()).toMatchObject({ code: 'INTERNAL_SERVICE_ROUTE_NOT_ALLOWED' });
    const health = await context.app.inject({ method: 'GET', url: '/api/health', headers: workerHeaders });
    expect(health.statusCode).toBe(403);
  });

  it('recusa lease de outra linha, lease vencido e corpo inválido, sem enviar e sem devolver conteúdo', async () => {
    const context = await dedicatedApp();
    const send = fakeProvider(context);
    const first = await claimedOutbound(context, a, 'conteudo-secreto-a');
    const second = await claimedOutbound(context, b, 'conteudo-secreto-b');

    // Token da linha da Empresa B usado no id da linha da Empresa A (e vice-versa).
    for (const [id, leaseToken] of [[first.lease.id, second.lease.leaseToken], [second.lease.id, first.lease.leaseToken]] as const) {
      const crossed = await context.app.inject({ method: 'POST', url: url(id), headers: workerHeaders, payload: { leaseToken } });
      expect(crossed.statusCode).toBe(409);
      expect(crossed.json()).toMatchObject({ code: 'OMNICHANNEL_OUTBOX_LEASE_INVALID' });
      expect(crossed.body).not.toMatch(/conteudo-secreto|controlled-|tenant-dispatch|company-dispatch/u);
    }

    // Lease vencido: a linha continua em processamento, mas o prazo passou.
    first.repository.outbox.find((row) => row.id === first.lease.id)!.leaseExpiresAt = new Date(Date.now() - 1_000);
    const expired = await context.app.inject({ method: 'POST', url: url(first.lease.id), headers: workerHeaders, payload: { leaseToken: first.lease.leaseToken } });
    expect(expired.statusCode).toBe(409);
    expect(expired.json()).toMatchObject({ code: 'OMNICHANNEL_OUTBOX_LEASE_INVALID' });

    const invalid = await context.app.inject({ method: 'POST', url: url('nao-e-uuid'), headers: workerHeaders, payload: { leaseToken: 'x' } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'OMNICHANNEL_OUTBOX_DISPATCH_INVALID' });

    expect(send).not.toHaveBeenCalled();
  });

  it('envia uma vez no escopo da própria linha e o reenvio do mesmo id + token não envia de novo', async () => {
    const context = await dedicatedApp();
    const send = fakeProvider(context);
    const { lease, repository, message } = await claimedOutbound(context, a, 'envio-unico');
    const untouched = await claimedOutbound(context, b, 'nao-tocar');

    const first = await context.app.inject({ method: 'POST', url: url(lease.id), headers: workerHeaders, payload: { leaseToken: lease.leaseToken } });
    expect(first.statusCode).toBe(200);
    const sent = first.json().data;
    expect(sent).toEqual({ status: 'sent', providerMessageId: `controlled:${lease.correlationId}`, deliveryStatus: 'accepted' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ scope: a, body: 'envio-unico', idempotencyKey: lease.correlationId });
    // A resposta não carrega conteúdo nem destinatário.
    expect(first.body).not.toMatch(/envio-unico|controlled-envio/u);

    const retry = await context.app.inject({ method: 'POST', url: url(lease.id), headers: workerHeaders, payload: { leaseToken: lease.leaseToken } });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().data).toEqual({ status: 'already_sent', providerMessageId: sent.providerMessageId, correlated: true });
    expect(send).toHaveBeenCalledTimes(1);

    const row = repository.outbox.find((item) => item.id === lease.id)!;
    expect(row).toMatchObject({ status: 'processing', providerMessageId: sent.providerMessageId });
    expect(repository.messages.find((item) => item.id === message.id)?.providerMessageId).toBe(sent.providerMessageId);
    expect(repository.deliveryEvents.filter((event) => event.providerMessageId === sent.providerMessageId)).toHaveLength(1);
    // A linha da Empresa B ficou como estava.
    expect(repository.outbox.find((item) => item.id === untouched.lease.id)).toMatchObject({ status: 'processing', leaseToken: untouched.lease.leaseToken });
    expect(repository.outbox.find((item) => item.id === untouched.lease.id)?.providerMessageId).toBeUndefined();
  });

  it('dois pedidos simultâneos do mesmo id + token enviam uma vez só', async () => {
    const context = await dedicatedApp();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const send = vi.fn(async (input: { idempotencyKey: string }) => { await gate; return { providerMessageId: `controlled:${input.idempotencyKey}`, status: 'accepted' as const }; });
    vi.spyOn(context.app.omnichannel.providers, 'require').mockReturnValue({ channel: 'web_chat', health: async () => ({ state: 'healthy' }), send });
    const { lease } = await claimedOutbound(context, a, 'concorrente');
    const request = () => context.app.inject({ method: 'POST', url: url(lease.id), headers: workerHeaders, payload: { leaseToken: lease.leaseToken } });
    const firstPromise = request();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const second = await request();
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: 'OMNICHANNEL_OUTBOX_DISPATCH_IN_PROGRESS' });
    release();
    expect((await firstPromise).statusCode).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('separa provedor não chamado (503, token liberado) de recusa do provedor (422), com código estável (F0-D8c)', async () => {
    const context = await dedicatedApp();
    const { lease } = await claimedOutbound(context, a, 'falhas');
    const provider = { channel: 'web_chat' as const, health: async () => ({ state: 'healthy' as const }), send: vi.fn() };
    vi.spyOn(context.app.omnichannel.providers, 'require').mockReturnValue(provider);

    provider.send.mockRejectedValueOnce(Object.assign(new Error('Evolution down'), { code: 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED', statusCode: 502, dispatchOutcome: 'not_attempted' }));
    const transient = await context.app.inject({ method: 'POST', url: url(lease.id), headers: workerHeaders, payload: { leaseToken: lease.leaseToken } });
    expect(transient.statusCode).toBe(503);
    expect(transient.json()).toMatchObject({ code: 'OUTBOUND_PROVIDER_NOT_ATTEMPTED', details: { reasonCode: 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED' } });

    // O provedor não foi chamado: o token foi liberado, e o worker devolve a linha com backoff.
    const repository = context.app.omnichannelDispatch.repository as InMemoryOmnichannelRepository;
    clienteEscreveu(repository);
    expect(repository.outbox.find((row) => row.id === lease.id)?.dispatchToken).toBeUndefined();
    await repository.failClaimedOutbox({ scope: a, id: lease.id, leaseToken: lease.leaseToken, maxAttempts: 5, reasonCode: 'OUTBOUND_PROVIDER_NOT_ATTEMPTED', now: new Date() });
    repository.outbox.find((row) => row.id === lease.id)!.nextAttemptAt = new Date(0);
    const [next] = await repository.claimOutbox({ scope: a, workerId: 'w', limit: 1, leaseMs: 30_000, maxAttempts: 5, now: new Date() });
    provider.send.mockRejectedValueOnce(Object.assign(new Error('rejected'), { code: 'WHATSAPP_TENANT_PROVIDER_FORBIDDEN', statusCode: 403, dispatchOutcome: 'rejected' }));
    const permanent = await context.app.inject({ method: 'POST', url: url(next!.id), headers: workerHeaders, payload: { leaseToken: next!.leaseToken } });
    expect(permanent.statusCode).toBe(422);
    expect(permanent.json()).toMatchObject({ code: 'OUTBOUND_PROVIDER_REJECTED', details: { reasonCode: 'WHATSAPP_TENANT_PROVIDER_FORBIDDEN' } });
  });

  it('recusa pedido que chegou pela borda (cabeçalho de proxy), sem enviar (F0-D8c)', async () => {
    const context = await dedicatedApp();
    const send = fakeProvider(context);
    const { lease } = await claimedOutbound(context, a, 'pela-borda');
    for (const header of ['x-forwarded-for', 'forwarded', 'x-real-ip']) {
      const response = await context.app.inject({ method: 'POST', url: url(lease.id), headers: { ...workerHeaders, [header]: '203.0.113.7' }, payload: { leaseToken: lease.leaseToken } });
      expect(response.statusCode, header).toBe(403);
      expect(response.json()).toMatchObject({ code: 'INTERNAL_ROUTE_EDGE_FORBIDDEN' });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('exige token próprio forte e diferente do interno quando o modo dedicado está ligado', async () => {
    await expect(buildTestApp({ OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated' })).rejects.toThrow(/OMNICHANNEL_WORKER_SERVICE_TOKEN/u);
    await expect(buildTestApp({ OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated', OMNICHANNEL_WORKER_SERVICE_TOKEN: internalToken })).rejects.toThrow(/OMNICHANNEL_WORKER_SERVICE_TOKEN/u);
  });

  it('com o modo dedicado, o worker interno da API não envia outbound_send', async () => {
    const context = await dedicatedApp();
    const send = fakeProvider(context);
    const app = context.app;
    clienteEscreveu(app.omnichannelDispatch.repository as InMemoryOmnichannelRepository);
    const queue = await app.inbox.createQueue({ ...a, actorId: 'qa', name: 'Fila api', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
    const conversation = await app.inbox.create({ ...a, actorId: 'qa', queueId: queue.id, customerName: 'C', channel: 'web_chat', providerConversationId: 'c@example.invalid', recipient: { externalId: 'c@example.invalid' } });
    await app.inbox.addMessage({ ...a, actorId: 'qa', conversationId: conversation.id, body: 'fica na fila', direction: 'outbound', idempotencyKey: 'dispatch-api-mode-0001' });
    const result = await app.omnichannelOutbox.runOnce(a);
    expect(result.claimed).toBe(0);
    expect(send).not.toHaveBeenCalled();
    const repository = app.omnichannelDispatch.repository as InMemoryOmnichannelRepository;
    expect(repository.outbox.find((row) => row.effect === 'outbound_send')).toMatchObject({ status: 'pending' });
  });
});
