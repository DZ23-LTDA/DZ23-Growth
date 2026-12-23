import { createServer } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { deliverDeveloperWebhook, sendSignedWebhook, signWebhookBody } from '../api/src/developer/developer-webhook.delivery.js';
import { IntegrationCredentialCrypto } from '../api/src/integration-connections/integration-credential.crypto.js';
import { WebhookDispatcher } from '../api/src/integration-events/delivery.job.js';
import { InMemoryWebhookDeliveryRepository } from '../api/src/integration-events/in-memory-delivery.repository.js';
import { WEBHOOK_CREDENTIAL_KEY_ID, registeredWebhook } from '../api/src/integration-events/legacy-webhooks.import.js';
import { INTEGRATIONS_JOBS, webhookRetentionDays } from '../api/src/scheduler/integrations-jobs.js';

import type { AddressInfo } from 'node:net';
import type { Server, ServerResponse } from 'node:http';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { WebhookNetwork } from '../api/src/developer/developer-webhook.delivery.js';
import type { WebhookSender } from '../api/src/integration-events/delivery.job.js';
import type { WebhookFact } from '../api/src/integration-events/event-catalog.js';

/* F7-B5: assinatura, rede, tentativas, isolamento entre destinos e pausa. Servidores só em 127.0.0.1. Dados SINTETICOS. */
const SECRET = 'whsec_teste_SINTETICO';
const crypto = new IntegrationCredentialCrypto({ secret: 'segredo-de-teste-SINTETICO-com-32-bytes', keyId: WEBHOOK_CREDENTIAL_KEY_ID });
const A = { tenantId: 't1', companyId: 'A' };
const B = { tenantId: 't1', companyId: 'B' };
const owner: EffectiveAccess = { profileId: 'p', profileName: 'dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise((done) => { server.close(done); }); } });

async function listen(handler: (response: ServerResponse, body: string, headers: NodeJS.Dict<string | string[]>) => void): Promise<number> {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => handler(response, body, request.headers));
  });
  servers.push(server);
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  return (server.address() as AddressInfo).port;
}
/** Exceção SÓ do teste: http e 127.0.0.1. O padrão do produto não tem como ligar isto por configuração. */
const local = (resolve: WebhookNetwork['resolve'] = async () => [{ address: '127.0.0.1', family: 4 }]): WebhookNetwork => ({ protocols: ['http:'], isAllowed: (address) => address === '127.0.0.1', resolve });
const message = (url: string, extra: Partial<Parameters<typeof sendSignedWebhook>[0]> = {}) => ({
  url, secret: SECRET, event: 'sale.confirmed', eventId: 'evt_1', deliveryId: 'ent_1', body: '{"id":"evt_1"}', timeoutMs: 1_000, now: () => new Date('2027-01-04T12:00:00.000Z'), ...extra,
});

describe('F7-B5: assinatura', () => {
  it('confere com o valor calculado fora do código', () => {
    expect(signWebhookBody(SECRET, '2027-01-04T12:00:00.000Z', '{"id":"evt_1"}')).toBe('sha256=720878941b794ac0050c32d4f5cf5783f2094e938457783ad9627e8de86c4323');
  });
  it('envia os cinco cabeçalhos e o corpo exato que foi assinado', async () => {
    let seen: { body: string; headers: NodeJS.Dict<string | string[]> } | undefined;
    const port = await listen((response, body, headers) => { seen = { body, headers }; response.end('ok'); });
    expect(await sendSignedWebhook(message(`http://destino.exemplo:${port}/x`, { network: local() }))).toMatchObject({ ok: true, status: 200 });
    expect(seen?.body).toBe('{"id":"evt_1"}');
    expect(seen?.headers).toMatchObject({ 'x-dz23-event': 'sale.confirmed', 'x-dz23-event-id': 'evt_1', 'x-dz23-delivery-id': 'ent_1', 'x-dz23-timestamp': '2027-01-04T12:00:00.000Z',
      'x-dz23-signature': 'sha256=720878941b794ac0050c32d4f5cf5783f2094e938457783ad9627e8de86c4323' });
  });
});

describe('F7-B5: rede interna em cada tentativa', () => {
  it.each(['127.0.0.1', '127.1', '2130706433', '0x7f000001', '0177.0.0.1', '10.0.0.5', '169.254.169.254', '0.0.0.0', '[::1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[64:ff9b::a00:5]',
    '[fd00::1]', '[fe80::1]', 'localhost', 'localhost.', 'x.localhost', 'metadata.google.internal', 'metadata.google.internal.'])('recusa https://%s sem conectar', async (host) => {
    await expect(sendSignedWebhook(message(`https://${host}/x`))).rejects.toMatchObject({ code: 'DEVELOPER_WEBHOOK_DESTINATION_BLOCKED' });
  });
  it('recusa http, e endereço com usuário e senha', async () => {
    await expect(sendSignedWebhook(message('http://93.184.216.34/x'))).rejects.toMatchObject({ code: 'DEVELOPER_WEBHOOK_URL_INVALID' });
    await expect(sendSignedWebhook(message('https://usuario:placeholder@93.184.216.34/x'))).rejects.toMatchObject({ code: 'DEVELOPER_WEBHOOK_URL_INVALID' });
  });
  it('um endereço interno no meio dos públicos basta para recusar', async () => {
    const resolve = async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
    await expect(sendSignedWebhook(message('https://destino.exemplo/x', { network: { protocols: ['https:'], isAllowed: (address) => !address.startsWith('10.'), resolve } })))
      .rejects.toMatchObject({ code: 'DEVELOPER_WEBHOOK_DESTINATION_BLOCKED' });
  });
  it('conecta no endereço conferido (uma só resolução) e reconfere na tentativa seguinte', async () => {
    let calls = 0;
    const port = await listen((response) => { calls += 1; response.end(); });
    const answers = ['127.0.0.1', '10.0.0.5'];
    const resolve = vi.fn(async () => [{ address: answers.shift() ?? '10.0.0.5', family: 4 }]);
    const target = message(`http://destino.exemplo:${port}/x`, { network: local(resolve) });
    expect(await sendSignedWebhook(target)).toMatchObject({ ok: true });
    expect(resolve).toHaveBeenCalledTimes(1);
    await expect(sendSignedWebhook(target)).rejects.toMatchObject({ code: 'DEVELOPER_WEBHOOK_DESTINATION_BLOCKED' });
    expect(calls).toBe(1);
  });
  it('não segue redirecionamento, e ele não conta como entregue', async () => {
    let internal = 0;
    const inside = await listen((response) => { internal += 1; response.end(); });
    const port = await listen((response) => { response.writeHead(307, { location: `http://127.0.0.1:${inside}/` }); response.end(); });
    expect(await sendSignedWebhook(message(`http://destino.exemplo:${port}/x`, { network: local() }))).toMatchObject({ ok: false, status: 307 });
    expect(internal).toBe(0);
  });
});

describe('F7-B5: resposta e tempo com limite', () => {
  it('resposta que nunca termina: para no tamanho ou no tempo', async () => {
    const flood = await listen((response) => { const timer = setInterval(() => response.write('x'.repeat(4_096)), 1); response.on('close', () => clearInterval(timer)); });
    const started = Date.now();
    expect(await sendSignedWebhook(message(`http://destino.exemplo:${flood}/x`, { network: local(), timeoutMs: 5_000 }))).toMatchObject({ ok: true, status: 200 });
    expect(Date.now() - started).toBeLessThan(3_000);
    const drip = await listen((response) => { const timer = setInterval(() => response.write('x'), 50); response.on('close', () => clearInterval(timer)); });
    expect(await sendSignedWebhook(message(`http://destino.exemplo:${drip}/x`, { network: local(), timeoutMs: 400 }))).toMatchObject({ ok: false, status: 0, responseSnippet: 'delivery_timeout' });
  });
  it('a consulta de nome que não responde também cabe no tempo', async () => {
    const started = Date.now();
    expect(await sendSignedWebhook(message('http://destino.exemplo/x', { network: local(() => new Promise(() => undefined)), timeoutMs: 200 }))).toMatchObject({ ok: false, responseSnippet: 'delivery_timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
  it('a entrega antiga segue pela mesma porta', async () => {
    await expect(deliverDeveloperWebhook({ url: 'https://[::ffff:10.0.0.5]/x', secret: SECRET, event: 'contact.created', payload: {}, timeoutMs: 500 })).rejects.toMatchObject({ code: 'DEVELOPER_WEBHOOK_DESTINATION_BLOCKED' });
  });
});

function setup(options: { send?: WebhookSender; access?: (scope: typeof A, userId: string) => Promise<EffectiveAccess | null>; enabled?: () => Promise<boolean>; limits?: { perCompany?: number; total?: number } } = {}) {
  let clock = Date.parse('2027-01-04T12:00:00.000Z');
  const logs: unknown[] = [];
  const repository = new InMemoryWebhookDeliveryRepository();
  const sent: Array<{ url: string; body: string; deliveryId: string; secret: string }> = [];
  const send: WebhookSender = async (input) => {
    sent.push({ url: input.url, body: input.body, deliveryId: input.deliveryId, secret: input.secret });
    return options.send ? options.send(input) : { ok: true, status: 200, durationMs: 1, responseSnippet: '' };
  };
  const log = (payload: Record<string, unknown>, text?: string) => { logs.push([payload, text]); };
  const dispatcher = new WebhookDispatcher({ repository, crypto, send, access: options.access ?? (async () => owner), enabled: options.enabled ?? (async () => true), now: () => new Date(clock),
    logger: { info: log, warn: log, error: log }, ...(options.limits ? { limits: options.limits } : {}) });
  const register = (scope: typeof A, id: string, extra: Record<string, unknown> = {}) => repository.register(scope, registeredWebhook({ id, createdBy: 'dona', createdAt: new Date(clock - 60_000), data: {
    recordType: 'developer_webhook', url: `https://93.184.216.34/${id}`, events: ['sale.confirmed'], active: true, environment: 'production', timeoutMs: 1_000, secretDigest: `digest-${id}`,
    secretCredential: crypto.encrypt(`whsec_${id}`, { ...scope, providerId: 'developer-webhook', connectionId: `digest-${id}` }), subscribedAt: { 'sale.confirmed': new Date(clock - 60_000).toISOString() }, ...extra } })!);
  const fact = (scope: typeof A, extra: Partial<WebhookFact> = {}) => repository.addFact(scope, { sourceKind: 'trilha', sourceId: `f${Math.random()}`, type: 'sale.confirmed', area: 'sales', recordId: 'venda-1', occurredAt: new Date(clock), ...extra });
  const round = async (scope: typeof A = A) => { await dispatcher.runCompany(scope); await dispatcher.settled(); };
  return { repository, dispatcher, sent, logs, register, fact, round, advance: (ms: number) => { clock += ms; }, at: () => new Date(clock) };
}

describe('F7-B5: um fato, um evento, uma entrega por destino', () => {
  it('três rodadas não repetem, e cada destino usa o próprio segredo', async () => {
    const s = setup();
    s.register(A, 'd1');
    s.register(A, 'd2');
    s.fact(A);
    for (let i = 0; i < 3; i += 1) await s.round();
    expect(s.sent.map((item) => item.secret).sort()).toEqual(['whsec_d1', 'whsec_d2']);
    expect(new Set(s.sent.map((item) => (JSON.parse(item.body) as { id: string }).id)).size).toBe(1);
  });
  it('empresa B não recebe o da A; tipo não escolhido, desligado e ambiente de teste não recebem', async () => {
    const s = setup();
    s.register(B, 'da-b');
    s.register(A, 'outro-tipo', { events: ['contact.created'] });
    s.register(A, 'desligado', { active: false });
    s.register(A, 'teste', { environment: 'sandbox' });
    s.fact(A);
    await s.round(A);
    await s.round(B);
    expect(s.sent).toEqual([]);
  });
  it('fato de antes da escolha não é enviado', async () => {
    const s = setup();
    s.register(A, 'd1');
    s.fact(A, { occurredAt: new Date(s.at().getTime() - 120_000) });
    await s.round();
    expect(s.sent).toEqual([]);
  });
  it('quem cadastrou precisa poder ver: ao nascer e em cada tentativa', async () => {
    let allowed: EffectiveAccess | null = { ...owner, isOwner: false, grants: [{ resource: 'customers', actions: ['view'], ownOnly: false }] };
    const s = setup({ access: async () => allowed });
    s.register(A, 'd1');
    s.fact(A);
    await s.round();
    expect(s.sent).toEqual([]);
    expect(await s.repository.list(A, {})).toEqual([]);

    let reads = 0;
    const late = setup({ access: async () => { reads += 1; return reads === 1 ? owner : allowed; } });
    allowed = null;
    late.register(A, 'd1');
    late.fact(A);
    await late.round();
    expect(late.sent).toEqual([]);
    expect(await late.repository.list(A, {})).toMatchObject([{ state: 'cancelada', errorCode: 'WEBHOOK_ACCESS_DENIED' }]);
  });
  it('não conseguir ler o acesso adia, sem gastar tentativa nem enviar', async () => {
    let reads = 0;
    const s = setup({ access: async () => { reads += 1; if (reads === 2) throw new Error('banco fora'); return owner; } });
    s.register(A, 'd1');
    s.fact(A);
    await s.round();
    expect(s.sent).toEqual([]);
    expect(await s.repository.list(A, {})).toMatchObject([{ state: 'pendente', attempts: 0 }]);
    s.advance(61_000);
    await s.round();
    expect(s.sent).toHaveLength(1);
  });
  it('sem o direito do plano nada é lido nem enviado', async () => {
    const s = setup({ enabled: async () => false });
    s.register(A, 'd1');
    s.fact(A);
    await s.round();
    expect(s.sent).toEqual([]);
  });
});

describe('F7-B5: falhas', () => {
  it('12:00 → 12:01 → 12:06, e depois de sete vira não entregue; reenvio manual usa o mesmo id', async () => {
    let ok = false;
    const s = setup({ send: async () => ({ ok, status: ok ? 200 : 503, durationMs: 1, responseSnippet: 'corpo do destino SINTETICO' }) });
    s.register(A, 'd1');
    s.fact(A);
    await s.round();
    expect((await s.repository.list(A, {}))[0]?.nextAttemptAt?.toISOString()).toBe('2027-01-04T12:01:00.000Z');
    s.advance(60_000);
    await s.round();
    expect((await s.repository.list(A, {}))[0]?.nextAttemptAt?.toISOString()).toBe('2027-01-04T12:06:00.000Z');
    for (const ms of [5, 15, 60, 360, 1_440].map((minutes) => minutes * 60_000)) { s.advance(ms); await s.round(); }
    const [delivery] = await s.repository.list(A, {});
    expect(delivery).toMatchObject({ state: 'nao_entregue', attempts: 7, status: 503 });
    expect(s.sent).toHaveLength(7);
    s.advance(7 * 86_400_000);
    await s.round();
    expect(s.sent).toHaveLength(7);
    ok = true;
    expect(await s.repository.resend(B, delivery!.id, s.at())).toBe('nao_encontrada');
    expect(await s.repository.resend(A, delivery!.id, s.at())).toBe('ok');
    await s.repository.resume(A, 'd1', s.at());
    await s.round();
    expect(s.sent).toHaveLength(8);
    expect(new Set(s.sent.map((item) => item.deliveryId)).size).toBe(1);
    expect(await s.repository.resend(A, delivery!.id, s.at())).toBe('estado');
    expect(JSON.stringify(s.logs)).not.toMatch(/SINTETICO|whsec_|93\.184/u);
  });
  it('destino que só falha é pausado com aviso; o que chegou depois espera e sai ao retomar', async () => {
    let ok = false;
    const s = setup({ send: async () => ({ ok, status: ok ? 200 : 500, durationMs: 1, responseSnippet: '' }) });
    s.register(A, 'd1');
    for (let i = 0; i < 25; i += 1) s.fact(A);
    await s.round();
    for (let i = 0; i < 4; i += 1) { s.advance(20 * 60_000); await s.round(); }
    expect(await s.repository.endpoints(A)).toMatchObject([{ id: 'd1', status: 'pausado' }]);
    expect(s.repository.notices).toEqual([expect.objectContaining({ endpointId: 'd1' })]);
    const before = s.sent.length;
    s.advance(86_400_000);
    await s.round();
    expect(s.sent).toHaveLength(before);
    ok = true;
    expect(await s.repository.resume(A, 'd1', s.at())).toBe(true);
    await s.round();
    expect((await s.repository.list(A, { state: 'pendente' }))).toEqual([]);
  });
  it('destino que não responde não segura os outros nem a outra empresa', async () => {
    const release: Array<() => void> = [];
    const s = setup({ limits: { perCompany: 4, total: 6 }, send: async (input) => {
      if (input.url.includes('lento')) await new Promise<void>((done) => { release.push(done); });
      return { ok: true, status: 200, durationMs: 1, responseSnippet: '' };
    } });
    for (let i = 0; i < 3; i += 1) s.register(A, `lento-${i}`);
    s.register(A, 'rapido');
    s.register(B, 'da-b');
    for (let i = 0; i < 5; i += 1) { s.fact(A); s.fact(B); }
    await s.dispatcher.runCompany(A);
    await s.dispatcher.runCompany(B);
    await vi.waitFor(() => {
      expect(s.sent.filter((item) => item.url.includes('rapido'))).toHaveLength(5);
      expect(s.sent.filter((item) => item.url.includes('da-b'))).toHaveLength(5);
    });
    expect(s.sent.filter((item) => item.url.includes('lento'))).toHaveLength(3);
    const free = setInterval(() => release.splice(0).forEach((done) => done()), 1);
    await s.dispatcher.settled();
    clearInterval(free);
  });
  it('segredo que não abre não derruba os outros e não aparece no log', async () => {
    const s = setup();
    s.register(A, 'quebrado', { secretCredential: crypto.encrypt('whsec_x', { ...B, providerId: 'developer-webhook', connectionId: 'digest-quebrado' }) });
    s.register(A, 'bom');
    s.fact(A);
    await s.round();
    expect(s.sent.map((item) => item.secret)).toEqual(['whsec_bom']);
    expect((await s.repository.list(A, {})).find((item) => item.endpointId === 'quebrado')).toMatchObject({ state: 'pendente', errorCode: 'WEBHOOK_CREDENTIAL_UNAVAILABLE' });
  });
});

describe('F7-B5: processo integrations', () => {
  it('registra os pedidos das lojas (B4) e a limpeza, com nomes únicos', () => {
    const names = INTEGRATIONS_JOBS.map((job) => job.name);
    expect(names).toEqual(['pedidos-das-lojas', 'limpeza-webhooks']);
    expect(INTEGRATIONS_JOBS.every((job) => job.everyMs >= 60_000)).toBe(true);
  });
  it('prazo da limpeza configurável, com piso de 7 dias', () => {
    expect(webhookRetentionDays({})).toBe(30);
    expect(webhookRetentionDays({ WEBHOOK_RETENTION_DAYS: '90' })).toBe(90);
    for (const bad of ['6', '0', '-1', '1.5', 'x', '366']) expect(() => webhookRetentionDays({ WEBHOOK_RETENTION_DAYS: bad })).toThrow(/WEBHOOK_RETENTION_DAYS/u);
  });
});
