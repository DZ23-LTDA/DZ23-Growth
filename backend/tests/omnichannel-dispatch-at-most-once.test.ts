import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { OMNICHANNEL_WORKER_SERVICE_NAME, OmnichannelError } from '../api/src/omnichannel/index.js';
import { clienteEscreveuNoApp } from './helpers/cliente-escreveu.js';

import type { InMemoryOmnichannelRepository } from '../api/src/omnichannel/index.js';

/*
 * F0-D8c (DEC-52): envio ao WhatsApp no máximo uma vez automaticamente. Quando o envio começou
 * e não há provider_message_id, nada reenvia sozinho: a linha fica incerta (dead_letter com
 * OMNICHANNEL_DISPATCH_UNCERTAIN), a mensagem `uncertain`, com auditoria. Reenviar é ação
 * explícita de quem atende (nova mensagem, nova linha). Banco: repositório em memória da API.
 */
const workerToken = 'dz23-omni-worker-token-3b9f0c2d7e8a4f61a5c2e7d1';
const a = { tenantId: 'tenant-once-a', companyId: 'company-once-a' };
const b = { tenantId: 'tenant-once-b', companyId: 'company-once-b' };
const url = (id: string) => `/api/internal/omnichannel/outbox/${id}/dispatch`;
const workerHeaders = { 'x-internal-service-token': workerToken, 'x-internal-service-name': OMNICHANNEL_WORKER_SERVICE_NAME };

type Context = Awaited<ReturnType<typeof buildTestApp>>;
const contexts: Context[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (contexts.length) await contexts.pop()!.close();
});

async function dedicatedApp() {
  const context = await buildTestApp({ OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated', OMNICHANNEL_WORKER_SERVICE_TOKEN: workerToken });
  clienteEscreveuNoApp(context.app);
  contexts.push(context);
  await context.app.ready();
  return context;
}

const repo = (context: Context) => context.app.omnichannelDispatch.repository as InMemoryOmnichannelRepository;

async function outbound(context: Context, scope: { tenantId: string; companyId: string }, body: string) {
  const app = context.app;
  const queue = await app.inbox.createQueue({ ...scope, actorId: 'qa', name: `Fila ${body}`, routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const conversation = await app.inbox.create({
    ...scope, actorId: 'qa', queueId: queue.id, customerName: 'Contato controlado', channel: 'web_chat',
    providerConversationId: `controlled-${body}@example.invalid`, recipient: { externalId: `controlled-${body}@example.invalid` },
  });
  const message = await app.inbox.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body, direction: 'outbound', idempotencyKey: `once-${body}-0000001` });
  return { conversation, message };
}

async function claim(context: Context, scope: { tenantId: string; companyId: string }) {
  const [lease] = await repo(context).claimOutbox({ scope, workerId: 'dz23-worker-omnichannel-test', limit: 1, leaseMs: 30_000, maxAttempts: 5, now: new Date() });
  // Cópia: o repositório em memória devolve a própria linha, que muda depois.
  return lease ? { ...lease } : undefined;
}

/** Vence o lease da linha (como se o worker tivesse caído) para o próximo claim recuperar. */
function expire(context: Context, id: string) {
  repo(context).outbox.find((row) => row.id === id)!.leaseExpiresAt = new Date(Date.now() - 1_000);
}

function provider(context: Context, send: ReturnType<typeof vi.fn>) {
  vi.spyOn(context.app.omnichannel.providers, 'require').mockReturnValue({ channel: 'web_chat', health: async () => ({ state: 'healthy' }), send });
}

const dispatch = (context: Context, id: string, leaseToken: string) =>
  context.app.inject({ method: 'POST', url: url(id), headers: workerHeaders, payload: { leaseToken } });

describe('envio no máximo uma vez (F0-D8c, DEC-52)', () => {
  it('queda entre o envio ao provedor e o finish: o lease novo não reenvia, a linha fica incerta e só a Empresa A é tocada', async () => {
    const context = await dedicatedApp();
    const send = vi.fn(async () => ({ providerMessageId: 'EVO-QUEDA', status: 'accepted' as const }));
    provider(context, send);
    const { message } = await outbound(context, a, 'queda');
    const other = await outbound(context, b, 'intocada');
    const lease = (await claim(context, a))!;
    // O processo "cai" depois que o provedor aceitou e antes de gravar o id na linha.
    vi.spyOn(repo(context), 'finishOutboundDispatch').mockRejectedValueOnce(new Error('ECONNRESET'));
    const crashed = await dispatch(context, lease.id, lease.leaseToken);
    expect(crashed.statusCode).toBe(500);
    expect(send).toHaveBeenCalledTimes(1);

    expire(context, lease.id);
    const recovered = (await claim(context, a))!;
    expect(recovered.leaseToken).not.toBe(lease.leaseToken);
    const second = await dispatch(context, recovered.id, recovered.leaseToken);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: 'OMNICHANNEL_DISPATCH_UNCERTAIN' });
    expect(send).toHaveBeenCalledTimes(1);

    const row = repo(context).outbox.find((item) => item.id === lease.id)!;
    expect(row).toMatchObject({ status: 'dead_letter', reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN', dispatchToken: lease.leaseToken });
    expect(row.leaseToken).toBeUndefined();
    expect(repo(context).messages.find((item) => item.id === message.id)?.deliveryStatus).toBe('uncertain');
    const audit = await context.app.inbox.listAudit(a, { action: 'channel.message.uncertain' });
    expect(audit).toEqual([expect.objectContaining({ action: 'channel.message.uncertain', metadata: expect.objectContaining({ deliveryStatus: 'uncertain', outboxId: lease.id, reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN' }) })]);
    // Nem um claim depois disso pega a linha de novo.
    expect(await claim(context, a)).toBeUndefined();
    // A Empresa B segue pendente, sem auditoria de incerteza.
    expect(repo(context).outbox.find((item) => item.messageId === other.message.id)).toMatchObject({ status: 'pending' });
    expect(await context.app.inbox.listAudit(b, { action: 'channel.message.uncertain' })).toEqual([]);
  });

  it('erro de resultado desconhecido do provedor (timeout/5xx) vira incerto na hora, sem esperar o lease', async () => {
    const context = await dedicatedApp();
    const send = vi.fn(async () => { throw Object.assign(new OmnichannelError('SOFIA_CHANNEL_SEND_TIMEOUT', 'timeout', 502), { dispatchOutcome: 'uncertain' }); });
    provider(context, send);
    const { message } = await outbound(context, a, 'timeout-provedor');
    const lease = (await claim(context, a))!;
    const response = await dispatch(context, lease.id, lease.leaseToken);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'OMNICHANNEL_DISPATCH_UNCERTAIN', details: { reasonCode: 'SOFIA_CHANNEL_SEND_TIMEOUT' } });
    expect(repo(context).outbox.find((item) => item.id === lease.id)).toMatchObject({ status: 'dead_letter', reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN' });
    expect(repo(context).messages.find((item) => item.id === message.id)?.deliveryStatus).toBe('uncertain');
    // Erro sem classificação também é tratado como incerto (nunca libera reenvio).
    const unknown = await outbound(context, a, 'erro-sem-classe');
    send.mockRejectedValueOnce(new Error('qualquer coisa'));
    const lease2 = (await claim(context, a))!;
    expect((await dispatch(context, lease2.id, lease2.leaseToken)).json()).toMatchObject({ code: 'OMNICHANNEL_DISPATCH_UNCERTAIN' });
    expect(repo(context).messages.find((item) => item.id === unknown.message.id)?.deliveryStatus).toBe('uncertain');
  });

  it('falha comprovadamente antes do provedor libera o token: retry automático envia uma vez', async () => {
    const context = await dedicatedApp();
    const send = vi.fn()
      .mockRejectedValueOnce(Object.assign(new OmnichannelError('EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED', 'desconectado', 502), { dispatchOutcome: 'not_attempted' }))
      .mockResolvedValueOnce({ providerMessageId: 'EVO-RETRY', status: 'accepted' });
    provider(context, send);
    await outbound(context, a, 'nao-tentado');
    const lease = (await claim(context, a))!;
    const first = await dispatch(context, lease.id, lease.leaseToken);
    expect(first.statusCode).toBe(503);
    expect(first.json()).toMatchObject({ code: 'OUTBOUND_PROVIDER_NOT_ATTEMPTED', details: { reasonCode: 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED' } });
    expect(repo(context).outbox.find((item) => item.id === lease.id)?.dispatchToken).toBeUndefined();
    // O worker falha (transitório) e a próxima tentativa envia.
    const failed = await repo(context).failClaimedOutbox({ scope: a, id: lease.id, leaseToken: lease.leaseToken, maxAttempts: 5, reasonCode: 'OUTBOUND_PROVIDER_NOT_ATTEMPTED', now: new Date() });
    expect(failed).toMatchObject({ status: 'pending' });
    repo(context).outbox.find((item) => item.id === lease.id)!.nextAttemptAt = new Date(0);
    const next = (await claim(context, a))!;
    const second = await dispatch(context, next.id, next.leaseToken);
    expect(second.statusCode).toBe(200);
    expect(second.json().data).toMatchObject({ status: 'sent', providerMessageId: 'EVO-RETRY' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('rejeição do provedor (4xx) libera o token e vai para dead_letter failed, não incerto', async () => {
    const context = await dedicatedApp();
    provider(context, vi.fn(async () => { throw Object.assign(new OmnichannelError('SOFIA_EVOLUTION_SEND_FAILED_HTTP_400', 'rejeitado', 502), { dispatchOutcome: 'rejected' }); }));
    const { message } = await outbound(context, a, 'rejeitada');
    const lease = (await claim(context, a))!;
    const response = await dispatch(context, lease.id, lease.leaseToken);
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'OUTBOUND_PROVIDER_REJECTED' });
    await repo(context).failClaimedOutbox({ scope: a, id: lease.id, leaseToken: lease.leaseToken, maxAttempts: 5, reasonCode: 'OUTBOUND_PROVIDER_REJECTED', now: new Date(), permanent: true });
    expect(repo(context).outbox.find((item) => item.id === lease.id)).toMatchObject({ status: 'dead_letter', reasonCode: 'OUTBOUND_PROVIDER_REJECTED' });
    expect(repo(context).messages.find((item) => item.id === message.id)?.deliveryStatus).toBe('failed');
  });

  it('fail de linha com envio iniciado não volta para pending nem zera o token', async () => {
    const context = await dedicatedApp();
    const send = vi.fn(() => new Promise<never>(() => undefined));
    provider(context, send);
    const { message } = await outbound(context, a, 'fail-iniciado');
    const lease = (await claim(context, a))!;
    void dispatch(context, lease.id, lease.leaseToken);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const failed = await repo(context).failClaimedOutbox({ scope: a, id: lease.id, leaseToken: lease.leaseToken, maxAttempts: 5, reasonCode: 'OUTBOX_DISPATCH_TIMEOUT', now: new Date() });
    expect(failed).toMatchObject({ status: 'dead_letter', reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN' });
    expect(repo(context).outbox.find((item) => item.id === lease.id)?.dispatchToken).toBe(lease.leaseToken);
    expect(repo(context).messages.find((item) => item.id === message.id)?.deliveryStatus).toBe('uncertain');
  });

  it('o envio incerto que termina com o id do provedor reconcilia: a linha conclui e a mensagem sai de incerta', async () => {
    const context = await dedicatedApp();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const send = vi.fn(async () => { await gate; return { providerMessageId: 'EVO-TARDIO', status: 'accepted' as const }; });
    provider(context, send);
    const { message } = await outbound(context, a, 'tardio');
    const lease = (await claim(context, a))!;
    const slow = dispatch(context, lease.id, lease.leaseToken);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expire(context, lease.id);
    const recovered = (await claim(context, a))!;
    expect((await dispatch(context, recovered.id, recovered.leaseToken)).json()).toMatchObject({ code: 'OMNICHANNEL_DISPATCH_UNCERTAIN' });
    release();
    expect((await slow).statusCode).toBe(200);
    expect(repo(context).outbox.find((item) => item.id === lease.id)).toMatchObject({ status: 'completed', providerMessageId: 'EVO-TARDIO' });
    expect(repo(context).messages.find((item) => item.id === message.id)).toMatchObject({ deliveryStatus: 'accepted', providerMessageId: 'EVO-TARDIO' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('already_sent responde antes de carregar o conteúdo (conteúdo indisponível não mata uma mensagem enviada)', async () => {
    const context = await dedicatedApp();
    const send = vi.fn(async () => ({ providerMessageId: 'EVO-ANTES', status: 'accepted' as const }));
    provider(context, send);
    await outbound(context, a, 'antes-do-load');
    const lease = (await claim(context, a))!;
    repo(context).outbox.find((item) => item.id === lease.id)!.providerMessageId = 'EVO-ANTES';
    const load = vi.spyOn(repo(context), 'loadOutboundDispatch').mockResolvedValue(undefined);
    const response = await dispatch(context, lease.id, lease.leaseToken);
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({ status: 'already_sent', providerMessageId: 'EVO-ANTES' });
    expect(send).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalled();
  });

  it('already_sent com correlação recusada por outro motivo não conclui em silêncio (500, sem reenvio)', async () => {
    const context = await dedicatedApp();
    const send = vi.fn();
    provider(context, send);
    const { message } = await outbound(context, a, 'correlacao-recusada');
    const lease = (await claim(context, a))!;
    repo(context).outbox.find((item) => item.id === lease.id)!.providerMessageId = 'EVO-CERTO';
    // A mensagem já está correlacionada com OUTRO id do provedor.
    repo(context).messages.find((item) => item.id === message.id)!.providerMessageId = 'EVO-OUTRO';
    const response = await dispatch(context, lease.id, lease.leaseToken);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ code: 'OUTBOUND_DISPATCH_CORRELATION_FAILED' });
    expect(send).not.toHaveBeenCalled();
    // Já correlacionada com o MESMO id: conclui normalmente.
    repo(context).messages.find((item) => item.id === message.id)!.providerMessageId = 'EVO-CERTO';
    const same = await dispatch(context, lease.id, lease.leaseToken);
    expect(same.json().data).toEqual({ status: 'already_sent', providerMessageId: 'EVO-CERTO', correlated: true });
  });

  it('conteúdo indisponível antes do envio libera o token (422 sem incerteza)', async () => {
    const context = await dedicatedApp();
    const send = vi.fn();
    provider(context, send);
    const { message } = await outbound(context, a, 'sem-conteudo');
    const lease = (await claim(context, a))!;
    vi.spyOn(repo(context), 'loadOutboundDispatch').mockResolvedValueOnce(undefined);
    const response = await dispatch(context, lease.id, lease.leaseToken);
    expect(response.statusCode).toBe(422);
    expect(repo(context).outbox.find((item) => item.id === lease.id)?.dispatchToken).toBeUndefined();
    await repo(context).failClaimedOutbox({ scope: a, id: lease.id, leaseToken: lease.leaseToken, maxAttempts: 5, reasonCode: 'OUTBOUND_DISPATCH_NOT_FOUND', now: new Date(), permanent: true });
    expect(repo(context).messages.find((item) => item.id === message.id)?.deliveryStatus).toBe('failed');
    expect(send).not.toHaveBeenCalled();
  });

  it('lease esgotado marca a mensagem e audita: failed sem envio iniciado, uncertain com envio iniciado', async () => {
    const context = await dedicatedApp();
    const plain = await outbound(context, a, 'esgotada');
    const started = await outbound(context, a, 'esgotada-iniciada');
    for (const item of [plain, started]) {
      const row = repo(context).outbox.find((value) => value.messageId === item.message.id)!;
      Object.assign(row, { status: 'processing', attempts: 4, leaseOwner: 'w', leaseToken: crypto.randomUUID(), leaseExpiresAt: new Date(Date.now() - 1_000) });
      if (item === started) row.dispatchToken = row.leaseToken;
    }
    expect(await repo(context).claimOutbox({ scope: a, workerId: 'w2', limit: 10, leaseMs: 30_000, maxAttempts: 5, now: new Date() })).toEqual([]);
    expect(repo(context).outbox.find((row) => row.messageId === plain.message.id)).toMatchObject({ status: 'dead_letter', reasonCode: 'OUTBOX_LEASE_EXHAUSTED' });
    expect(repo(context).outbox.find((row) => row.messageId === started.message.id)).toMatchObject({ status: 'dead_letter', reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN' });
    expect(repo(context).messages.find((item) => item.id === plain.message.id)?.deliveryStatus).toBe('failed');
    expect(repo(context).messages.find((item) => item.id === started.message.id)?.deliveryStatus).toBe('uncertain');
    const failedAudit = await context.app.inbox.listAudit(a, { action: 'channel.message.failed' });
    expect(failedAudit).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ reasonCode: 'OUTBOX_LEASE_EXHAUSTED', cause: 'OUTBOX_LEASE_EXHAUSTED' }) })]);
    const uncertainAudit = await context.app.inbox.listAudit(a, { action: 'channel.message.uncertain' });
    expect(uncertainAudit).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN', cause: 'OUTBOX_LEASE_EXHAUSTED' }) })]);
  });
});

async function token(actorId = 'manager-1', role: 'manager' | 'viewer' = 'manager', companyId = 'company-1') {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: 'tenant_1', role, allowedRoles: [role], allowedCompanyIds: [{ companyId, tenantId: 'tenant_1' }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(actorId)
    .setIssuedAt(now).setExpirationTime(now + 3600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('reenvio manual de mensagem incerta (F0-D8c)', () => {
  it('cria uma NOVA mensagem e uma nova linha, envia uma vez, audita e é idempotente; só no escopo e com permissão', async () => {
    // F0-G (DEC-65): o reenvio é escrita no inbox; exige licença válida.
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1') });
    clienteEscreveuNoApp(context.app);
    contexts.push(context);
    const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
    const send = vi.fn(async (input: { idempotencyKey: string }) => ({ providerMessageId: `web:${input.idempotencyKey}`, status: 'accepted' as const }));
    const { conversation, message } = await outbound(context, scope, 'incerta-reenviar');
    // Envio começou e o resultado ficou desconhecido (como na queda): a linha fica incerta.
    const lease = (await claim(context, scope))!;
    expect(await repo(context).beginOutboundDispatch({ id: lease.id, leaseToken: lease.leaseToken, now: new Date() })).toMatchObject({ outcome: 'dispatch' });
    expect(await repo(context).markOutboundDispatchUncertain({ id: lease.id, leaseToken: lease.leaseToken, cause: 'SOFIA_CHANNEL_SEND_TIMEOUT' })).toBe(true);
    expect(repo(context).messages.find((item) => item.id === message.id)?.deliveryStatus).toBe('uncertain');
    provider(context, send);
    const headers = { authorization: `Bearer ${await token()}`, 'idempotency-key': 'resend-incerta-000001' };
    const path = `/api/inbox/conversations/${conversation.id}/messages/${message.id}/resend?companyId=company-1`;

    const resent = await context.app.inject({ method: 'POST', url: path, headers });
    expect(resent.statusCode, resent.body).toBe(200);
    const created = resent.json().data;
    expect(created).toMatchObject({ direction: 'outbound', body: 'incerta-reenviar', deliveryStatus: 'queued' });
    expect(created.id).not.toBe(message.id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(repo(context).outbox.filter((item) => item.effect === 'outbound_send')).toHaveLength(2);
    expect(repo(context).outbox.find((item) => item.messageId === created.id)).toMatchObject({ status: 'completed' });
    // A original continua incerta (o histórico não é reescrito).
    expect(repo(context).messages.find((item) => item.id === message.id)?.deliveryStatus).toBe('uncertain');
    const audit = await context.app.inbox.listAudit(scope, { action: 'message.resent' });
    expect(audit).toEqual([expect.objectContaining({ actorId: 'manager-1', conversationId: conversation.id, metadata: expect.objectContaining({ resendOfMessageId: message.id }) })]);

    // Mesmo Idempotency-Key: devolve a mesma, sem novo envio.
    const replay = await context.app.inject({ method: 'POST', url: path, headers });
    expect(replay.json().data.id).toBe(created.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(send).toHaveBeenCalledTimes(1);

    // Só mensagem incerta pode ser reenviada.
    const notUncertain = await context.app.inject({ method: 'POST', url: `/api/inbox/conversations/${conversation.id}/messages/${created.id}/resend?companyId=company-1`, headers: { ...headers, 'idempotency-key': 'resend-incerta-000002' } });
    expect(notUncertain.statusCode).toBe(409);
    expect(notUncertain.json()).toMatchObject({ code: 'INBOX_MESSAGE_NOT_UNCERTAIN' });

    // Sem permissão de atendimento (viewer) e outra empresa: recusado, sem envio.
    const viewer = await context.app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${await token('viewer-1', 'viewer')}`, 'idempotency-key': 'resend-incerta-000003' } });
    expect(viewer.statusCode).toBe(403);
    const otherCompany = await context.app.inject({ method: 'POST', url: `/api/inbox/conversations/${conversation.id}/messages/${message.id}/resend?companyId=company-2`,
      headers: { authorization: `Bearer ${await token('manager-1', 'manager', 'company-2')}`, 'idempotency-key': 'resend-incerta-000004' } });
    expect([401, 403, 404]).toContain(otherCompany.statusCode);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
