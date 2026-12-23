import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MetaWhatsAppChannelAdapter } from '../api/src/ai/sofia/channels/sofia-channel.adapters.js';
import { sendWhatsAppForScope } from '../api/src/routes/whatsapp/whatsapp-outbound.handlers.js';
import { MetaWhatsAppClient } from '../api/src/whatsapp/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { InMemoryOmnichannelRepository } from '../api/src/omnichannel/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F7-B1 (R-F7-01; REQ-F7-001): a empresa conecta, ativa e usa a Meta com a conexão DELA. O número de suporte da DZ23 (credencial do
 * ambiente) nunca serve a uma empresa. Rede trocada por um dublê que falha em qualquer endereço que não seja o da Meta.
 * O corpo enviado é comparado com os exemplos das páginas oficiais, lidas em 22/12/2026 (README da B1). Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const NUMBER = 'numero-empresa-SINTETICO';
const COMPANY_TOKEN = 'token-da-empresa-SINTETICO';
const SUPPORT_TOKEN = 'token-do-suporte-SINTETICO';
const CREDENTIALS = { accessToken: COMPANY_TOKEN, phoneNumberId: NUMBER, wabaId: 'waba-empresa-SINTETICA', verifyToken: 'verificacao-SINTETICA-01', appSecret: 'segredo-app-SINTETICO-01' };
const PHONE = '5511987654321';

const token = (role: 'tenant_owner' | 'manager' | 'viewer' = 'tenant_owner', payload: Partial<JwtClaimsPayload> = {}) => new SignJWT({ tenantId: 'tenant_1', role, allowedRoles: [role], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }], ...payload })
  .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(role === 'tenant_owner' ? 'tenant_owner-1' : 'user-1').setIssuedAt().setExpirationTime('1h')
  .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function fixture(env: Record<string, string> = {}) {
  const posts: Array<{ url: string; authorization: string; body: Record<string, unknown> }> = [];
  let answer: () => Response = () => Response.json({ messaging_product: 'whatsapp', contacts: [{ input: PHONE, wa_id: PHONE }], messages: [{ id: `wamid.${posts.length}` }] });
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== 'graph.facebook.com') throw new Error('rede externa proibida no teste');
    if (url.pathname.endsWith('/phone_numbers')) return Response.json({ data: [{ id: NUMBER }] });
    if (init?.method !== 'POST') return Response.json({ id: url.pathname.split('/').at(-1), verified_name: 'Empresa SINTETICA', display_phone_number: '+55 11 0000-0000', status: 'CONNECTED' });
    posts.push({ url: url.href, authorization: new Headers(init.headers).get('authorization') ?? '', body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return answer();
  }));
  const context = await buildTestApp({ WHATSAPP_ACCESS_TOKEN: SUPPORT_TOKEN, WHATSAPP_PHONE_NUMBER_ID: 'numero-do-suporte-DZ23', ...env }, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1') });
  closers.push(() => context.close());
  const { app } = context;
  const repository = app.omnichannelDispatch.repository as InMemoryOmnichannelRepository;
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, role?: Parameters<typeof token>[0], headers: Record<string, string> = {}) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${await token(role)}`, ...headers }, ...(payload ? { payload } : {}) });
  const connect = () => call('PUT', '/api/integration-connections/meta_whatsapp/credentials', { credentials: CREDENTIALS });
  const queue = () => app.inbox.createQueue({ ...scope, actorId: 'dono', name: 'Fila SINTETICA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC' });
  const inbound = async (queueId: string, phone = PHONE) => app.omnichannel.ingest(scope, 'meta_whatsapp', queueId, { providerMessageId: `wamid.in-${phone}`, idempotencyKey: `entrada-${phone}-0001`, sender: { externalId: phone, phone }, kind: 'text', body: 'Oi', occurredAt: new Date() });
  return { context, app, repository, posts, call, connect, queue, inbound, answers: (value: () => Response) => { answer = value; } };
}

describe('F7-B1: a empresa conecta a Meta (os três pontos da R-F7-01)', () => {
  it('salva a credencial sem devolver segredo; quem não administra recebe 403', async () => {
    const f = await fixture();
    const denied = await f.call('PUT', '/api/integration-connections/meta_whatsapp/credentials', { credentials: CREDENTIALS }, 'viewer');
    expect(denied.statusCode).toBe(403);
    const saved = await f.connect();
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().data).toMatchObject({ providerId: 'meta_whatsapp', status: 'connected', webhookPath: expect.stringMatching(/^\/api\/webhooks\/integrations\/meta\/whatsapp\//u) });
    for (const secret of [COMPANY_TOKEN, CREDENTIALS.appSecret, CREDENTIALS.verifyToken]) expect(saved.body).not.toContain(secret);
  });

  it('o número de suporte da DZ23 não pode ser cadastrado por uma empresa', async () => {
    const f = await fixture({ WHATSAPP_PHONE_NUMBER_ID: NUMBER });
    const response = await f.connect();
    expect([response.statusCode, response.json().error.code]).toEqual([403, 'META_WHATSAPP_RESERVED_FOR_DZ23_SUPPORT']);
  });

  it('ativa a Sofia só com a conexão feita; apagar tira a conexão e a rota', async () => {
    const f = await fixture();
    const before = await f.call('POST', '/api/whatsapp/meta/activate');
    expect([before.statusCode, before.json().error.code]).toEqual([409, 'WHATSAPP_CONNECTION_REQUIRED']);
    await f.connect();
    const activated = await f.call('POST', '/api/whatsapp/meta/activate');
    expect(activated.statusCode, activated.body).toBe(200);
    expect(activated.json().data).toEqual({ phoneNumberId: NUMBER, active: true });
    await expect(f.context.sofiaOrchestrator.resolveRouteForScope('meta_whatsapp', NUMBER, scope.tenantId, scope.companyId)).resolves.toMatchObject({ ...scope, status: 'active' });
    const removed = await f.call('DELETE', '/api/whatsapp/meta/connection');
    expect(removed.json().data).toEqual({ providerId: 'meta_whatsapp', deleted: true });
    await expect(f.context.sofiaOrchestrator.resolveRouteForScope('meta_whatsapp', NUMBER, scope.tenantId, scope.companyId)).resolves.toBeUndefined();
    await expect(f.app.integrationConnections.resolveRuntimeCredentialSet(scope, 'meta_whatsapp')).resolves.toBeUndefined();
  });

  it('número que já atende outra empresa não é tomado', async () => {
    const f = await fixture();
    await f.connect();
    await f.context.sofiaOrchestrator.saveManagedRoute({ provider: 'meta_whatsapp', channelKey: NUMBER, displayName: 'Outra', tenantId: 'tenant_1', companyId: 'company-2', project: 'dz23', qdrantCollection: 'dz23_outra', status: 'active' });
    const response = await f.call('POST', '/api/whatsapp/meta/activate');
    expect([response.statusCode, response.json().error.code]).toEqual([409, 'WHATSAPP_NUMBER_IN_USE']);
    await expect(f.context.sofiaOrchestrator.resolveRouteForScope('meta_whatsapp', NUMBER, 'tenant_1', 'company-2')).resolves.toBeDefined();
  });

  it('a Meta vira opção de canal, e só pode ser escolhida quando está conectada', async () => {
    const f = await fixture();
    const options = async () => (await f.call('GET', '/api/whatsapp/channel-preference')).json().data;
    expect((await options()).options).toContainEqual({ provider: 'meta_whatsapp', connected: false, label: 'WhatsApp oficial (Meta)', reasonCode: 'META_WHATSAPP_NOT_CONNECTED' });
    expect((await f.call('PUT', '/api/whatsapp/channel-preference', { provider: 'meta_whatsapp' })).statusCode).toBe(409);
    await f.connect();
    expect((await f.call('PUT', '/api/whatsapp/channel-preference', { provider: 'meta_whatsapp' })).json().data).toMatchObject({ provider: 'meta_whatsapp' });
    expect(await options()).toMatchObject({ provider: 'meta_whatsapp' });
  });
});

describe('F7-B1: envio pela Meta da empresa', () => {
  it('sem conexão → "Conecte o WhatsApp da empresa", e a credencial do ambiente nunca é usada', async () => {
    const f = await fixture();
    await f.inbound((await f.queue()).id);
    const response = await f.call('POST', '/api/whatsapp/test-message', { provider: 'meta_whatsapp', to: PHONE, text: 'Teste' });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'WHATSAPP_CONNECTION_REQUIRED', message: expect.stringContaining('Conecte o WhatsApp da empresa') });
    expect(f.posts).toEqual([]);
  });

  it('a mensagem que já estava na fila quando a conexão caiu também não usa o ambiente', async () => {
    const f = await fixture();
    const queue = await f.queue();
    await f.inbound(queue.id);
    await f.connect();
    const conversation = await f.app.inbox.create({ ...scope, actorId: 'dono', queueId: queue.id, customerName: 'Cliente', channel: 'meta_whatsapp', recipient: { externalId: PHONE, displayName: 'Cliente', phone: PHONE } });
    const message = await f.app.inbox.addMessage({ ...scope, actorId: 'dono', conversationId: conversation.id, body: 'oi', direction: 'outbound', idempotencyKey: 'conexao-caiu-SINTETICA-1' });
    await f.app.integrationConnections.disconnect({ ...scope, actorId: 'dono' }, 'meta_whatsapp');
    await f.app.omnichannelOutbox.runOnce(scope);
    expect(f.posts).toEqual([]);
    expect(f.repository.outbox.find((row) => row.messageId === message.id)).toMatchObject({ status: 'dead_letter', reasonCode: 'WHATSAPP_CONNECTION_REQUIRED' });
  });

  it('saída registrada enquanto o canal é preparado: a última conferência, colada na chamada, impede o envio', async () => {
    const f = await fixture();
    await f.inbound((await f.queue()).id);
    await f.connect();
    const resolve = f.app.integrationConnections.resolveRuntimeCredentialSet.bind(f.app.integrationConnections);
    let reads = 0;
    vi.spyOn(f.app.integrationConnections, 'resolveRuntimeCredentialSet').mockImplementation(async (...args) => {
      // 1ª: a rota confere a conexão; 2ª: a fila acha o canal; 3ª: o adaptador pega a credencial, depois da política.
      if ((reads += 1) === 3) for (const contact of f.repository.contacts) f.repository.consents.set(contact.id, 'revogado');
      return resolve(...args);
    });
    const response = await f.call('POST', '/api/whatsapp/test-message', { provider: 'meta_whatsapp', to: PHONE, text: 'Teste' });
    expect(reads).toBe(3);
    expect(response.json().data).toMatchObject({ status: 'failed', reason: { code: 'MESSAGING_OPTED_OUT' } });
    expect(f.posts).toEqual([]);
  });

  it('mensagem de teste entra pela fila, sai com o token da empresa e nunca responde "sent" na hora', async () => {
    const f = await fixture();
    await f.inbound((await f.queue()).id);
    await f.connect();
    const response = await f.call('POST', '/api/whatsapp/test-message', { provider: 'meta_whatsapp', to: '+55 (11) 98765-4321', text: 'Teste SINTETICO' }, undefined, { 'idempotency-key': 'teste-SINTETICO-000001' });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).toMatchObject({ provider: 'meta_whatsapp', status: 'accepted', label: 'Aceita pelo WhatsApp, sem confirmação de entrega' });
    expect(f.posts).toEqual([{ url: `https://graph.facebook.com/v27.0/${NUMBER}/messages`, authorization: `Bearer ${COMPANY_TOKEN}`, body: {
      // Página "send-messages": campos comuns + objeto `text`. `biz_opaque_callback_data`: página do aviso de status.
      messaging_product: 'whatsapp', recipient_type: 'individual', to: PHONE, type: 'text', text: { body: expect.stringContaining('Teste SINTETICO'), preview_url: false },
      biz_opaque_callback_data: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    } }]);
    const again = await f.call('POST', '/api/whatsapp/test-message', { provider: 'meta_whatsapp', to: '+55 (11) 98765-4321', text: 'Teste SINTETICO' }, undefined, { 'idempotency-key': 'teste-SINTETICO-000001' });
    expect(again.json().data.messageId).toBe(response.json().data.messageId);
    expect(f.posts).toHaveLength(1);
  });

  it('quem chama o envio direto, fora da fila e sem a política, não alcança a Meta', async () => {
    const f = await fixture();
    await f.connect();
    await expect(sendWhatsAppForScope(f.app, { ...scope, actorId: 'ferramenta', requestId: 'r', to: PHONE, text: 'oi', provider: 'meta_whatsapp' })).rejects.toMatchObject({ code: 'WHATSAPP_QUEUE_REQUIRED' });
    await expect(sendWhatsAppForScope(f.app, { ...scope, actorId: 'ferramenta', requestId: 'r', to: PHONE, text: 'oi' })).rejects.toMatchObject({ code: 'WHATSAPP_QUEUE_REQUIRED' });
    expect(f.posts).toEqual([]);
  });

  it('modelo pela rota da conversa: o texto e a categoria vêm do modelo guardado, e as variáveis não voltam na resposta', async () => {
    const f = await fixture();
    const { id: queueId } = await f.queue();
    await f.connect();
    const conversation = await f.app.inbox.create({ ...scope, actorId: 'dono', queueId, customerName: 'Cliente', channel: 'meta_whatsapp', recipient: { externalId: PHONE, displayName: 'Cliente', phone: PHONE } });
    f.repository.consents.set(f.repository.contacts[0]!.id, 'concedido');
    f.repository.templates.push({ ...scope, name: 'aviso', language: 'pt_BR', category: 'utilidade', bodyText: 'Oi {{nome}}.', variables: ['nome'], supported: true, status: 'APPROVED' });
    const send = (body: object, key: string) => f.call('POST', `/api/inbox/conversations/${conversation.id}/messages`, body, undefined, { 'idempotency-key': key });
    expect((await send({ direction: 'outbound', body: 'junto', template: { name: 'aviso', language: 'pt_BR', params: ['Maria'] } }, 'modelo-SINTETICO-00')).statusCode).toBe(400);
    const response = await send({ direction: 'outbound', template: { name: 'aviso', language: 'pt_BR', params: ['Maria'] } }, 'modelo-SINTETICO-01');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).toMatchObject({ body: 'Oi Maria.', category: 'utilidade', deliveryLabel: 'Na fila', template: { name: 'aviso', language: 'pt_BR' } });
    expect(response.json().data.template).not.toHaveProperty('params');
    await vi.waitFor(() => expect(f.posts).toHaveLength(1));
    expect(f.posts[0]!.body).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: PHONE, type: 'template',
      template: { name: 'aviso', language: { code: 'pt_BR' }, components: [{ type: 'body', parameters: [{ type: 'text', parameter_name: 'nome', text: 'Maria' }] }] } });
  });

  it('teste para quem não autorizou e não escreveu é recusado com o motivo', async () => {
    const f = await fixture();
    await f.queue();
    await f.connect();
    const response = await f.call('POST', '/api/whatsapp/test-message', { provider: 'meta_whatsapp', to: PHONE, text: 'Teste' });
    expect([response.statusCode, response.json().code]).toEqual([409, 'MESSAGING_WINDOW_CLOSED']);
    expect(f.posts).toEqual([]);
  });

  it.each([
    [131042, 400, 'failed', 'WHATSAPP_PAYMENT_METHOD_REQUIRED'], [190, 401, 'failed', 'WHATSAPP_CONNECTION_INVALID'], [131047, 400, 'failed', 'MESSAGING_WINDOW_CLOSED'],
    [130429, 429, 'queued', 'WHATSAPP_RATE_LIMITED'], [131056, 400, 'queued', 'WHATSAPP_RATE_LIMITED'], [131000, 500, 'uncertain', 'OMNICHANNEL_DISPATCH_UNCERTAIN'],
  ])('erro %i da Meta (HTTP %i) → %s, com motivo público e sem o texto dela', async (code, http, status, reasonCode) => {
    const f = await fixture();
    await f.inbound((await f.queue()).id);
    await f.connect();
    f.answers(() => Response.json({ error: { message: 'TEXTO CRU DO PROVEDOR', type: 'OAuthException', code, fbtrace_id: 'A1' } }, { status: http }));
    const response = await f.call('POST', '/api/whatsapp/test-message', { provider: 'meta_whatsapp', to: PHONE, text: 'Teste' });
    expect(response.json().data).toMatchObject({ status, reason: { code: reasonCode } });
    const listed = await f.call('GET', '/api/inbox/conversations');
    const [message] = listed.json().data[0].messages.filter((item: { direction: string }) => item.direction === 'outbound');
    expect(message).toMatchObject({ deliveryStatus: status, reason: { code: reasonCode, message: expect.any(String), nextStep: expect.any(String) } });
    expect(message.deliveryLabel).not.toBe('Enviada');
    expect(response.body + listed.body).not.toContain('TEXTO CRU');
    expect(f.posts).toHaveLength(1);
  });

  it('FIX-F7-W2 (R-F7-55): na lista de conversas, a mensagem que espera a da frente diz por quê e o que fazer', async () => {
    const f = await fixture();
    await f.inbound((await f.queue()).id);
    await f.connect();
    f.answers(() => Response.json({ error: { message: 'TEXTO CRU DO PROVEDOR', code: 131056 } }, { status: 400 }));
    await f.call('POST', '/api/whatsapp/test-message', { provider: 'meta_whatsapp', to: PHONE, text: 'primeira' });
    const [{ id }] = (await f.call('GET', '/api/inbox/conversations')).json().data;
    await f.app.inbox.addMessage({ ...scope, actorId: 'dono', conversationId: id, body: 'segunda', direction: 'outbound', idempotencyKey: 'segunda-SINTETICA-0001' });
    const listed = (await f.call('GET', '/api/inbox/conversations')).json().data[0].messages as Array<{ body: string; deliveryLabel?: string; reason?: { code: string } }>;
    expect(listed.find((item) => item.body === 'segunda')).toMatchObject({ deliveryLabel: 'Na fila', reason: { code: 'MESSAGE_WAITING_PREVIOUS', message: expect.stringContaining('anterior'), nextStep: expect.stringContaining('sozinho') } });
    expect(listed.find((item) => item.body === 'primeira')).toMatchObject({ reason: { code: 'WHATSAPP_RATE_LIMITED' } });
  });

  it('modelo: o corpo é o do exemplo oficial; variável com nome leva parameter_name', async () => {
    const seen: unknown[] = [];
    const client = new MetaWhatsAppClient({ accessToken: 'x'.repeat(20), phoneNumberId: '1', fetch: async (_url, init) => { seen.push(JSON.parse(String(init!.body))); return Response.json({ messages: [{ id: 'wamid.1' }] }); } });
    await client.sendTemplateMessage({ to: '16505551234', name: 'reservation_confirmation', languageCode: 'en_US', components: [{ type: 'body', parameters: [{ type: 'text', parameter_name: 'day', text: 'Saturday' }] }] });
    // Página "utility-templates", exemplo de envio. Sem biz_opaque_callback_data: a Meta só o documenta para mensagem livre.
    expect(seen).toEqual([{ messaging_product: 'whatsapp', recipient_type: 'individual', to: '16505551234', type: 'template', template: { name: 'reservation_confirmation', language: { code: 'en_US' },
      components: [{ type: 'body', parameters: [{ type: 'text', parameter_name: 'day', text: 'Saturday' }] }] } }]);
  });

  it('a Sofia: só o número de suporte usa a credencial do ambiente; número de empresa sem conexão não envia', async () => {
    const f = await fixture();
    const adapter = new MetaWhatsAppChannelAdapter(f.app.config, fetch, f.app.integrationConnections);
    const event = (channelKey: string) => ({ provider: 'meta_whatsapp' as const, channel: 'whatsapp' as const, channelKey, contactWaId: PHONE, messages: [], statuses: [], rawEventHash: 'x',
      resolvedRoute: { id: 'r', provider: 'meta_whatsapp' as const, channelKey, displayName: 'x', ...scope, project: 'dz23', qdrantCollection: 'x', autoReplyEnabled: true, status: 'active' as const, createdAt: '', updatedAt: '' } });
    await expect(adapter.send({ to: PHONE, text: 'oi', messageType: 'text' }, event('numero-de-empresa-sem-conexao'))).resolves.toEqual({ status: 'skipped', reasonCode: 'SOFIA_META_WHATSAPP_NOT_CONFIGURED' });
    await expect(adapter.send({ to: PHONE, text: 'oi', messageType: 'text', credentials: 'empresa' }, event('numero-do-suporte-DZ23'))).resolves.toMatchObject({ status: 'skipped' });
    expect(f.posts).toEqual([]);
    await expect(adapter.send({ to: PHONE, text: 'oi', messageType: 'text' }, event('numero-do-suporte-DZ23'))).resolves.toMatchObject({ status: 'sent' });
    expect(f.posts[0]!.authorization).toBe(`Bearer ${SUPPORT_TOKEN}`);
  });
});
