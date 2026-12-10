import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MESSAGES_SIMULATOR_CREDENTIALS, MessageChannelError, normalizeBrazilPhone, readDunningChannelsEnv } from '../api/src/dunning/channels/channel.port.js';
import { ResendCompatibleEmailChannel } from '../api/src/dunning/channels/email.channel.js';
import { dunningSmsHealthEntry, verifyZenviaStatusCallback, ZenviaSmsChannel } from '../api/src/dunning/channels/sms.channel.js';
import { MetaWhatsAppTemplateChannel, verifyMetaStatusCallback } from '../api/src/dunning/channels/whatsapp.channel.js';
import { createDunningChannelResolver } from '../api/src/dunning/dunning.job.js';
import { startMessagesSimulator, type MessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';

/*
 * F3-E7: contrato dos canais da régua contra o SIMULADOR local de mensagens (mesmo contrato HTTP dos
 * provedores, conferido na documentação pública em 2026-12-08):
 *   - SMS = Zenvia API v2 (`POST /v2/channels/sms/messages`, `X-API-TOKEN`, `{ from, to, contents: [{ type: 'text', text }] }`,
 *     200 `{ id, … }`; erro `{ code, message }`; status de entrega `MESSAGE_STATUS` pela assinatura (webhook) com o
 *     cabeçalho secreto que a própria assinatura manda — a Zenvia não assina o corpo);
 *   - WhatsApp = Meta Cloud API (`POST /{versão}/{phone-number-id}/messages`, `type: template`; status de entrega
 *     assinado com `X-Hub-Signature-256: sha256=HMAC(app secret, corpo)`);
 *   - e-mail no simulador = API compatível com a Resend (`POST /emails`, `idempotency-key`).
 * Nenhuma chamada à rede real. O sandbox real só roda com ZENVIA_SANDBOX_TOKEN (senão: aguardando credencial).
 */
const SCOPE = { tenantId: 'tenant-e7', companyId: 'company-a' };
const KEY = 'dunning-dispatch-0001';
let simulator: MessagesSimulator;

beforeAll(async () => {
  simulator = await startMessagesSimulator();
});
afterAll(async () => {
  await simulator.close();
});

const sms = (overrides: Partial<ConstructorParameters<typeof ZenviaSmsChannel>[0]> = {}) => new ZenviaSmsChannel({
  baseUrl: simulator.url, apiToken: MESSAGES_SIMULATOR_CREDENTIALS.smsApiToken, from: MESSAGES_SIMULATOR_CREDENTIALS.smsFrom, provider: 'simulador', ...overrides,
});
const whatsapp = (overrides: Partial<ConstructorParameters<typeof MetaWhatsAppTemplateChannel>[0]> = {}) => new MetaWhatsAppTemplateChannel({
  graphApiBaseUrl: simulator.url, accessToken: MESSAGES_SIMULATOR_CREDENTIALS.whatsappAccessToken, phoneNumberId: MESSAGES_SIMULATOR_CREDENTIALS.whatsappPhoneNumberId,
  languageCode: 'pt_BR', provider: 'simulador', ...overrides,
});

describe('F3-E7: SMS (Zenvia v2) contra o simulador', () => {
  it('envia no formato da Zenvia e devolve o id do provedor; a chave vai em externalId', async () => {
    const result = await sms().send(SCOPE, { to: '5511987654321', body: 'Padaria: Ola, Maria. R$ 10,00 vence hoje.', idempotencyKey: KEY });
    const request = simulator.requests.at(-1)!;
    expect(request).toMatchObject({ method: 'POST', path: '/v2/channels/sms/messages' });
    expect(request.headers['x-api-token']).toBe(MESSAGES_SIMULATOR_CREDENTIALS.smsApiToken);
    expect(request.json).toEqual({ from: 'DZ23', to: '5511987654321', externalId: KEY, contents: [{ type: 'text', text: 'Padaria: Ola, Maria. R$ 10,00 vence hoje.' }] });
    expect(result.providerMessageId).toBe(simulator.sent.sms.at(-1)!.id);
  });

  it('retorno de entrega: o simulador manda MESSAGE_STATUS com o cabeçalho secreto; o canal confere em tempo constante', async () => {
    const { providerMessageId } = await sms().send(SCOPE, { to: '5511987654321', body: 'Teste de entrega.', idempotencyKey: `${KEY}-b` });
    const callback = simulator.statusCallbacks.filter((item) => item.channel === 'sms').at(-1)!;
    const receipts = verifyZenviaStatusCallback(callback.body, callback.headers, MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken);
    expect(receipts).toEqual([{ providerMessageId, status: 'entregue', at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u) }]);
    expect(() => verifyZenviaStatusCallback(callback.body, callback.headers, 'outro-token-de-webhook-000000000001')).toThrow(/DUNNING_RECEIPT_INVALID/u);
    expect(() => verifyZenviaStatusCallback(callback.body, {}, MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken)).toThrow(/DUNNING_RECEIPT_INVALID/u);
    expect(() => verifyZenviaStatusCallback('{nao e json', callback.headers, MESSAGES_SIMULATOR_CREDENTIALS.zenviaWebhookToken)).toThrow(/DUNNING_RECEIPT_INVALID/u);
  });

  it('erros: token errado → recusado (401); 400 → recusado; 500 → incerto (pode ter saído); fora do ar → não tentado', async () => {
    await expect(sms({ apiToken: 'token-errado-da-zenvia-0000000001' }).send(SCOPE, { to: '5511987654321', body: 'x', idempotencyKey: KEY }))
      .rejects.toMatchObject({ code: 'SMS_PROVIDER_AUTH', kind: 'rejected' });
    simulator.failNext(400);
    await expect(sms().send(SCOPE, { to: '5511987654321', body: 'x', idempotencyKey: KEY })).rejects.toMatchObject({ code: 'SMS_PROVIDER_REJECTED', kind: 'rejected' });
    simulator.failNext(500);
    await expect(sms().send(SCOPE, { to: '5511987654321', body: 'x', idempotencyKey: KEY })).rejects.toMatchObject({ code: 'SMS_PROVIDER_UNAVAILABLE', kind: 'uncertain' });
    await expect(sms({ baseUrl: 'http://127.0.0.1:9' }).send(SCOPE, { to: '5511987654321', body: 'x', idempotencyKey: KEY }))
      .rejects.toBeInstanceOf(MessageChannelError);
    await expect(sms().send(SCOPE, { to: 'nao-e-telefone', body: 'x', idempotencyKey: KEY })).rejects.toMatchObject({ code: 'SMS_RECIPIENT_INVALID', kind: 'not_attempted' });
  });

  it('saúde sem custo: GET das assinaturas (sem mandar mensagem)', async () => {
    const before = simulator.sent.sms.length;
    await expect(sms().healthCheck(SCOPE)).resolves.toMatchObject({ status: 'ok' });
    expect(simulator.requests.at(-1)).toMatchObject({ method: 'GET', path: '/v2/subscriptions' });
    expect(simulator.sent.sms.length).toBe(before);
    await expect(sms({ apiToken: 'token-errado-da-zenvia-0000000001' }).healthCheck(SCOPE)).resolves.toMatchObject({ status: 'falha' });
  });
});

describe('F3-E7: WhatsApp (modelo aprovado, Meta Cloud API) contra o simulador', () => {
  it('envia o MODELO com os parâmetros do corpo e devolve o wamid', async () => {
    const result = await whatsapp().send(SCOPE, { to: '5511987654321', body: 'texto para hash', templateName: 'cobranca_lembrete', templateParams: ['Maria', 'Padaria', 'R$ 10,00', '10/12/2026', '-'], idempotencyKey: KEY });
    const request = simulator.requests.at(-1)!;
    expect(request.path).toBe(`/v23.0/${MESSAGES_SIMULATOR_CREDENTIALS.whatsappPhoneNumberId}/messages`);
    expect(request.headers.authorization).toBe(`Bearer ${MESSAGES_SIMULATOR_CREDENTIALS.whatsappAccessToken}`);
    expect(request.json).toMatchObject({
      messaging_product: 'whatsapp', to: '5511987654321', type: 'template',
      template: { name: 'cobranca_lembrete', language: { code: 'pt_BR' }, components: [{ type: 'body', parameters: [
        { type: 'text', text: 'Maria' }, { type: 'text', text: 'Padaria' }, { type: 'text', text: 'R$ 10,00' }, { type: 'text', text: '10/12/2026' }, { type: 'text', text: '-' },
      ] }] },
    });
    expect(result.providerMessageId).toMatch(/^wamid\./u);
  });

  it('retorno de entrega assinado (X-Hub-Signature-256): confere; corpo alterado ou segredo errado → recusado', async () => {
    const { providerMessageId } = await whatsapp().send(SCOPE, { to: '5511987654321', body: 'x', templateName: 'cobranca_lembrete', templateParams: ['a'], idempotencyKey: KEY });
    const callback = simulator.statusCallbacks.filter((item) => item.channel === 'whatsapp').at(-1)!;
    expect(callback.headers['x-hub-signature-256']).toMatch(/^sha256=[0-9a-f]{64}$/u);
    expect(verifyMetaStatusCallback(callback.body, callback.headers, MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret))
      .toEqual([{ providerMessageId, status: 'entregue', at: expect.stringMatching(/^\d{4}-/u) }]);
    expect(() => verifyMetaStatusCallback(callback.body.replace('delivered', 'read'), callback.headers, MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret)).toThrow(/DUNNING_RECEIPT_INVALID/u);
    expect(() => verifyMetaStatusCallback(callback.body, callback.headers, 'outro-segredo-do-app-meta-000000001')).toThrow(/DUNNING_RECEIPT_INVALID/u);
  });

  it('sem modelo → não tenta; modelo que a Meta não conhece → recusado; 500 → incerto', async () => {
    await expect(whatsapp().send(SCOPE, { to: '5511987654321', body: 'x', idempotencyKey: KEY })).rejects.toMatchObject({ code: 'WHATSAPP_TEMPLATE_REQUIRED', kind: 'not_attempted' });
    await expect(whatsapp().send(SCOPE, { to: '5511987654321', body: 'x', templateName: 'modelo_inexistente', templateParams: [], idempotencyKey: KEY }))
      .rejects.toMatchObject({ code: 'WHATSAPP_PROVIDER_REJECTED', kind: 'rejected' });
    simulator.failNext(500);
    await expect(whatsapp().send(SCOPE, { to: '5511987654321', body: 'x', templateName: 'cobranca_lembrete', templateParams: [], idempotencyKey: KEY }))
      .rejects.toMatchObject({ kind: 'uncertain' });
    await expect(whatsapp().healthCheck(SCOPE)).resolves.toMatchObject({ status: 'ok' });
  });
});

describe('F3-E7: e-mail (compatível com a Resend) contra o simulador', () => {
  const email = () => new ResendCompatibleEmailChannel({ baseUrl: simulator.url, apiKey: MESSAGES_SIMULATOR_CREDENTIALS.emailApiKey, from: MESSAGES_SIMULATOR_CREDENTIALS.emailFrom, provider: 'simulador' });

  it('envia com idempotency-key; repetir a chave devolve o MESMO id (não duplica no provedor)', async () => {
    const first = await email().send(SCOPE, { to: 'maria@cliente.test', subject: 'Lembrete', body: 'Olá', idempotencyKey: 'email-key-0001' });
    const again = await email().send(SCOPE, { to: 'maria@cliente.test', subject: 'Lembrete', body: 'Olá', idempotencyKey: 'email-key-0001' });
    expect(again.providerMessageId).toBe(first.providerMessageId);
    expect(simulator.sent.email.filter((item) => item.id === first.providerMessageId)).toHaveLength(1);
    expect(simulator.requests.at(-1)!.headers['idempotency-key']).toBe('email-key-0001');
    await expect(email().send(SCOPE, { to: 'nao-e-email', subject: 's', body: 'b', idempotencyKey: 'email-key-0002' })).rejects.toMatchObject({ code: 'EMAIL_RECIPIENT_INVALID', kind: 'not_attempted' });
  });
});

describe('F3-E7: ambiente e contato', () => {
  it('produção recusa o simulador; simulador só em loopback; padrão = SMS desligado, e-mail e WhatsApp pela conexão da empresa', () => {
    expect(() => readDunningChannelsEnv({ NODE_ENV: 'production', SMS_PROVIDER: 'simulador' })).toThrow(/simulador/iu);
    expect(() => readDunningChannelsEnv({ NODE_ENV: 'development', SMS_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: 'http://10.0.0.5:4660' })).toThrow(/127\.0\.0\.1/u);
    expect(readDunningChannelsEnv({ NODE_ENV: 'test' })).toMatchObject({ SMS_PROVIDER: 'none', WHATSAPP_DUNNING_PROVIDER: 'conexao', DUNNING_EMAIL_PROVIDER: 'conexao' });
  });

  it('celular brasileiro em E.164 sem "+"; fixo/estrangeiro/curto → sem contato', () => {
    expect(normalizeBrazilPhone('(11) 98765-4321')).toBe('5511987654321');
    expect(normalizeBrazilPhone('+55 21 3456-7890')).toBe('552134567890');
    expect(normalizeBrazilPhone('12345')).toBeNull();
    expect(normalizeBrazilPhone('+1 415 555 0100')).toBeNull();
  });
});

const sandboxToken = process.env.ZENVIA_SANDBOX_TOKEN;
describe.skipIf(!sandboxToken)('F3-E7: contrato contra a Zenvia real (aguardando credencial: só roda com ZENVIA_SANDBOX_TOKEN)', () => {
  it('saúde sem custo (GET /v2/subscriptions)', async () => {
    const channel = new ZenviaSmsChannel({ baseUrl: 'https://api.zenvia.com', apiToken: sandboxToken!, from: process.env.ZENVIA_SANDBOX_FROM ?? 'DZ23', provider: 'zenvia' });
    await expect(channel.healthCheck(SCOPE)).resolves.toMatchObject({ status: 'ok' });
  });
});

describe('F3-E7: roteador de canais (ambiente + conexões da empresa)', () => {
  const env = (over: Record<string, string> = {}) => readDunningChannelsEnv({ NODE_ENV: 'test', ...over });

  it('padrão: SMS desligado; e-mail e WhatsApp só com conexão da empresa (sem conexão → pulado com motivo, sem erro)', async () => {
    const resolver = createDunningChannelResolver({ env: env(), connections: { resolveRuntimeCredentialSet: async () => undefined }, emailConsumer: { sendResendEmail: async () => ({ id: 'x', accepted: true, provider: 'resend' }), sendSmtpEmail: async () => ({ id: 'y', accepted: true, provider: 'smtp' }) } });
    for (const channel of ['email', 'sms', 'whatsapp'] as const) await expect(resolver.resolve(SCOPE, channel)).resolves.toEqual({ skip: 'canal_sem_provedor' });
  });

  it('conexões: resend antes de smtp; meta_whatsapp vira canal de modelo; credencial quebrada → pulado', async () => {
    const asked: string[] = [];
    const connections = { resolveRuntimeCredentialSet: async (_scope: unknown, provider: string) => {
      asked.push(provider);
      if (provider === 'smtp') return { credentials: { host: 'smtp.exemplo.test' } };
      if (provider === 'meta_whatsapp') return { credentials: { accessToken: 'token-meta-com-mais-de-16', phoneNumberId: '123456', wabaId: '654321', verifyToken: 'verify-token-16-chars', appSecret: 'app-secret-16-chars-x' } };
      return undefined;
    } };
    const resolver = createDunningChannelResolver({ env: env(), connections, emailConsumer: { sendResendEmail: async () => ({ id: 'x', accepted: true, provider: 'resend' }), sendSmtpEmail: async () => ({ id: 'y', accepted: true, provider: 'smtp' }) } });
    const email = await resolver.resolve(SCOPE, 'email');
    expect('channel' in email && email.channel.provider).toBe('smtp');
    expect(asked.slice(0, 2)).toEqual(['resend', 'smtp']);
    const whatsapp = await resolver.resolve(SCOPE, 'whatsapp');
    expect('channel' in whatsapp && whatsapp.channel.provider).toBe('meta_whatsapp');
    const broken = createDunningChannelResolver({ env: env(), connections: { resolveRuntimeCredentialSet: async () => ({ credentials: { accessToken: 'x' } }) } });
    await expect(broken.resolve(SCOPE, 'whatsapp')).resolves.toEqual({ skip: 'canal_sem_provedor' });
  });

  it('modo simulador: os três canais apontam para o simulador local; Zenvia sem token → pulado (aguardando credencial)', async () => {
    const resolver = createDunningChannelResolver({ env: env({ SMS_PROVIDER: 'simulador', WHATSAPP_DUNNING_PROVIDER: 'simulador', DUNNING_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: simulator.url }) });
    for (const channel of ['email', 'sms', 'whatsapp'] as const) {
      const resolution = await resolver.resolve(SCOPE, channel);
      expect('channel' in resolution && resolution.channel.provider, channel).toBe('simulador');
    }
    const zenvia = createDunningChannelResolver({ env: env({ SMS_PROVIDER: 'zenvia' }) });
    await expect(zenvia.resolve(SCOPE, 'sms')).resolves.toEqual({ skip: 'canal_sem_provedor' });
  });
});

describe('F3-E7: cartão de saúde do SMS da régua', () => {
  const entry = (source: Record<string, string>) => dunningSmsHealthEntry(MESSAGES_SIMULATOR_CREDENTIALS, () => readDunningChannelsEnv(source))({ env: {} as Parameters<ReturnType<typeof dunningSmsHealthEntry>>[0]['env'] });

  it('desligado por padrão; Zenvia sem token = aguardando credencial; simulador responde sem mandar mensagem; ambiente inválido = falha', async () => {
    await expect(entry({ NODE_ENV: 'test' }).mode(SCOPE)).resolves.toBe('desligado');
    const zenvia = entry({ NODE_ENV: 'test', SMS_PROVIDER: 'zenvia' });
    await expect(zenvia.mode(SCOPE)).resolves.toBe('sem_credencial');
    await expect(zenvia.check(SCOPE)).resolves.toMatchObject({ status: 'nao_configurado' });
    const sent = simulator.sent.sms.length;
    await expect(entry({ NODE_ENV: 'test', SMS_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: simulator.url }).check(SCOPE)).resolves.toMatchObject({ status: 'ok' });
    expect(simulator.sent.sms.length).toBe(sent);
    await expect(entry({ NODE_ENV: 'production', SMS_PROVIDER: 'simulador' }).check(SCOPE)).resolves.toMatchObject({ status: 'falha' });
  });
});
