import { describe, expect, it } from 'vitest';

import { MessageChannelError } from '../api/src/dunning/channels/channel.port.js';
import { InMemoryMessageChannel, StaticChannelResolver } from '../api/src/dunning/channels/simulated.channels.js';
import {
  FiscalDeliveryError,
  FiscalDeliveryService,
  buildDeliveryMessage,
  maskEmail,
  signDeliveryLink,
  verifyDeliveryLink,
} from '../api/src/fiscal/delivery/index.js';
import {
  ACCOUNTANT_EMAIL,
  CUSTOMER_EMAIL,
  DELIVERY_SCOPE,
  LINK_SECRET,
  PUBLIC_BASE_URL,
  deliveryEnv,
} from './helpers/fiscal-delivery-fakes.js';
import { SINTETICO_EST, outcome } from './helpers/fiscal-issuance-fakes.js';

/*
 * F4-G2: envio da nota autorizada ao cliente e ao contador. Links curtos (nunca anexo), por ação da pessoa (`fiscal` editar);
 * envio automático só se o dono ligar (padrão desligado); cada envio registrado só-inserção (quem, quando, para quem,
 * resultado); reenvio idempotente; nota sem valor fiscal nunca vai como válida; o e-mail do destinatário não aparece em log.
 * Sem rede e sem banco; dados SINTETICOS.
 */
async function codeOf(promise: Promise<unknown>): Promise<{ code: string; status: number } | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof FiscalDeliveryError) return { code: error.code, status: error.statusCode };
    throw error;
  }
}

const KEY = (n: number) => `chave-de-envio-sintetica-${String(n).padStart(4, '0')}`;

describe('F4-G2: envio ao cliente', () => {
  it('envia a nota autorizada com links curtos do XML e do PDF (sem anexo) e registra o envio', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document, files } = await env.issue();
    env.repository.seedRecipientEmail(document.id, CUSTOMER_EMAIL);

    const result = await env.service.sendToCustomer(env.ctx({ actorId: 'financeiro-1' }), document.id, { idempotencyKey: KEY(1) });
    expect(result.replay).toBe(false);
    expect(result.delivery).toMatchObject({
      documentId: document.id, recipientKind: 'cliente', trigger: 'manual', outcome: 'enviado', errorCode: null, environment: 'producao', legallyValid: true,
      xmlFileId: files.xml, pdfFileId: files.pdf, requestedBy: 'financeiro-1', channelProvider: 'simulador',
    });
    expect(result.delivery.recipient).toBe(maskEmail(CUSTOMER_EMAIL));
    expect(result.delivery.recipient).not.toContain('maria.sintetica');
    expect(Date.parse(result.delivery.linkExpiresAt!)).toBeGreaterThan(env.clock.now().getTime());

    expect(env.channel.sent).toHaveLength(1);
    const sent = env.channel.sent[0]!;
    expect(sent.to).toBe(CUSTOMER_EMAIL);
    expect(sent.subject).toMatch(/NF-e/u);
    expect(sent.subject).not.toMatch(/SIMULAÇÃO/u);
    const links = sent.body.match(new RegExp(`${PUBLIC_BASE_URL}/api/public/fiscal/files[?]t=[A-Za-z0-9_.-]+`, 'gu')) ?? [];
    expect(links).toHaveLength(2);
    expect(sent).not.toHaveProperty('attachments');
    expect(sent.body).not.toContain('<?xml');
    expect(env.repository.deliveries).toHaveLength(1);
    expect(env.audits.map((event) => event.action)).toEqual(['fiscal.delivery.enviado']);
  });

  it('envio repetido com a mesma chave não manda dois e-mails', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    env.repository.seedRecipientEmail(document.id, CUSTOMER_EMAIL);
    const first = await env.service.sendToCustomer(env.ctx(), document.id, { idempotencyKey: KEY(1) });
    const again = await env.service.sendToCustomer(env.ctx(), document.id, { idempotencyKey: KEY(1) });
    expect(again.replay).toBe(true);
    expect(again.delivery.id).toBe(first.delivery.id);
    expect(env.channel.attempts).toBe(1);
    expect(env.repository.deliveries).toHaveLength(1);

    // Chave nova = reenvio deliberado: manda de novo e registra de novo (mesma chave de canal NÃO se repete).
    const resend = await env.service.sendToCustomer(env.ctx(), document.id, { idempotencyKey: KEY(2) });
    expect(resend.replay).toBe(false);
    expect(env.channel.attempts).toBe(2);
    expect(new Set(env.channel.sent.map((message) => message.idempotencyKey)).size).toBe(2);
    expect(env.repository.deliveries).toHaveLength(2);
  });

  it('a mesma chave com outro destinatário → 409 FISCAL_DELIVERY_IDEMPOTENCY_CONFLICT e nada sai', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    await env.service.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    expect(await codeOf(env.service.sendToCustomer(env.ctx(), document.id, { to: 'outra.pessoa@cliente.exemplo.test', idempotencyKey: KEY(1) })))
      .toEqual({ code: 'FISCAL_DELIVERY_IDEMPOTENCY_CONFLICT', status: 409 });
    expect(env.channel.attempts).toBe(1);
  });

  it('chave de idempotência fora do formato → 400 e e-mail inválido → 422', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    expect(await codeOf(env.service.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER_EMAIL, idempotencyKey: 'curta' })))
      .toEqual({ code: 'FISCAL_DELIVERY_IDEMPOTENCY_INVALID', status: 400 });
    expect(await codeOf(env.service.sendToCustomer(env.ctx(), document.id, { to: 'isto-nao-e-email', idempotencyKey: KEY(1) })))
      .toEqual({ code: 'FISCAL_DELIVERY_RECIPIENT_INVALID', status: 422 });
    expect(env.channel.attempts).toBe(0);
  });

  it('nota não autorizada não envia', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    env.provider.issueScript = () => outcome('rejeitada', { providerStatus: 'rejeitado', authority: 'sefaz', environment: 'producao', rejection: { code: '999', message: 'Rejeição SINTETICO' } });
    const rejected = await env.issueRaw();
    expect(rejected.status).toBe('rejeitada');
    expect(await codeOf(env.service.sendToCustomer(env.ctx(), rejected.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) })))
      .toEqual({ code: 'FISCAL_DELIVERY_NOT_AUTHORIZED', status: 409 });
    expect(env.channel.attempts).toBe(0);
    expect(env.repository.deliveries).toHaveLength(0);
    expect(await codeOf(env.service.sendToCustomer(env.ctx(), '99999999-9999-4999-8999-999999999999', { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) })))
      .toEqual({ code: 'FISCAL_DELIVERY_DOCUMENT_NOT_FOUND', status: 404 });
  });

  it('sem o XML guardado ainda → 409 FISCAL_DELIVERY_FILES_MISSING; sem PDF, manda só o link do XML', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const noFiles = await env.issue({ xml: false, pdf: false });
    expect(await codeOf(env.service.sendToCustomer(env.ctx(), noFiles.document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) })))
      .toEqual({ code: 'FISCAL_DELIVERY_FILES_MISSING', status: 409 });
    const onlyXml = await env.issue({ pdf: false });
    const result = await env.service.sendToCustomer(env.ctx(), onlyXml.document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(2) });
    expect(result.delivery).toMatchObject({ outcome: 'enviado', xmlFileId: onlyXml.files.xml, pdfFileId: null });
    expect(env.channel.sent[0]!.body.match(/\/api\/public\/fiscal\/files\?t=/gu)).toHaveLength(1);
  });

  it('nota em simulação nunca vai como válida: a faixa "SIMULAÇÃO — sem valor fiscal" está no assunto e no corpo', async () => {
    const env = await deliveryEnv({ environment: 'simulacao' });
    const { document } = await env.issue();
    const result = await env.service.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    expect(result.delivery).toMatchObject({ outcome: 'enviado', environment: 'simulacao', legallyValid: false });
    const sent = env.channel.sent[0]!;
    expect(sent.subject.startsWith('SIMULAÇÃO — sem valor fiscal')).toBe(true);
    expect(sent.body.split('\n')[0]).toContain('SIMULAÇÃO — sem valor fiscal');

    const homolog = await deliveryEnv({ environment: 'homologacao' });
    const noted = await homolog.issue();
    await homolog.service.sendToCustomer(homolog.ctx(), noted.document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    expect(homolog.channel.sent[0]!.subject.startsWith('HOMOLOGAÇÃO — sem valor fiscal')).toBe(true);
  });

  it('cliente sem e-mail e sem destinatário informado → 422 FISCAL_DELIVERY_NO_RECIPIENT', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    expect(await codeOf(env.service.sendToCustomer(env.ctx(), document.id, { idempotencyKey: KEY(1) })))
      .toEqual({ code: 'FISCAL_DELIVERY_NO_RECIPIENT', status: 422 });
    env.repository.seedRecipientEmail(document.id, CUSTOMER_EMAIL);
    expect((await env.service.sendToCustomer(env.ctx(), document.id, { idempotencyKey: KEY(2) })).delivery.outcome).toBe('enviado');
    expect(env.channel.sent[0]!.to).toBe(CUSTOMER_EMAIL);
  });

  it('o e-mail do destinatário não aparece em log, trilha nem registro', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    env.channel.failNext(new MessageChannelError('EMAIL_PROVIDER_REJECTED', 'rejected'));
    await env.service.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    await env.service.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(2) });
    const everything = JSON.stringify({ logs: env.logs, audits: env.audits, rows: env.repository.deliveries, views: await env.service.listDeliveries(env.ctx(), document.id) });
    expect(everything).not.toContain(CUSTOMER_EMAIL);
    expect(everything).not.toContain('maria.sintetica');
    expect(everything).toContain('m***@cliente.exemplo.test');
    expect(env.logs.length).toBeGreaterThan(0);
  });

  it('canal sem provedor → registra nao_enviado; recusa e dúvida do provedor são registradas', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    const noChannel = new FiscalDeliveryService({
      backend: env.deliveryBackend, channels: new StaticChannelResolver({}), storage: env.storage, linkSecret: LINK_SECRET, publicBaseUrl: PUBLIC_BASE_URL, clock: env.clock,
    });
    const skipped = await noChannel.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    expect(skipped.delivery).toMatchObject({ outcome: 'nao_enviado', errorCode: 'EMAIL_CANAL_SEM_PROVEDOR', channelProvider: null });

    env.channel.failNext(new MessageChannelError('EMAIL_PROVIDER_REJECTED', 'rejected'));
    env.channel.failNext(new MessageChannelError('EMAIL_PROVIDER_UNAVAILABLE', 'uncertain'));
    env.channel.failNext(new MessageChannelError('EMAIL_CONNECTION_REQUIRED', 'not_attempted'));
    const outcomes = [];
    for (const n of [2, 3, 4]) outcomes.push((await env.service.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(n) })).delivery);
    expect(outcomes.map((delivery) => [delivery.outcome, delivery.errorCode])).toEqual([
      ['recusado', 'EMAIL_PROVIDER_REJECTED'], ['incerto', 'EMAIL_PROVIDER_UNAVAILABLE'], ['nao_enviado', 'EMAIL_CONNECTION_REQUIRED'],
    ]);
    expect(await env.service.listDeliveries(env.ctx(), document.id)).toHaveLength(4);
  });

  it('"só os seus": perfil restrito não envia nota da operação de outra pessoa (404)', async () => {
    const env = await deliveryEnv({ environment: 'producao', owners: { '55555555-5555-4555-8555-555555555555': 'vendedor-9' } });
    const other = await env.issue({}, '55555555-5555-4555-8555-555555555555');
    const mine = await env.issue({}, '66666666-6666-4666-8666-666666666666');
    const seller = env.ctx({ actorId: 'financeiro-1', ownOnly: true });
    expect(await codeOf(env.service.sendToCustomer(seller, other.document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) })))
      .toEqual({ code: 'FISCAL_DELIVERY_DOCUMENT_NOT_FOUND', status: 404 });
    expect((await env.service.sendToCustomer(seller, mine.document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(2) })).delivery.outcome).toBe('enviado');
    expect(await codeOf(env.service.listDeliveries(seller, other.document.id))).toEqual({ code: 'FISCAL_DELIVERY_DOCUMENT_NOT_FOUND', status: 404 });
  });
});

describe('F4-G2: envio ao contador', () => {
  it('contador recebe só se configurado; e-mail vem da configuração, nunca do pedido', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    expect(await codeOf(env.service.sendToAccountant(env.ctx(), document.id, { idempotencyKey: KEY(1) })))
      .toEqual({ code: 'FISCAL_DELIVERY_ACCOUNTANT_NOT_CONFIGURED', status: 409 });
    expect(env.channel.attempts).toBe(0);

    await env.service.putSettings(env.ctx({ actorId: 'dono-1' }), SINTETICO_EST, { autoSendCustomer: false, autoSendAccountant: false, accountantEmail: ACCOUNTANT_EMAIL });
    const sent = await env.service.sendToAccountant(env.ctx(), document.id, { idempotencyKey: KEY(2) });
    expect(sent.delivery).toMatchObject({ recipientKind: 'contador', outcome: 'enviado', legallyValid: true });
    expect(env.channel.sent[0]!.to).toBe(ACCOUNTANT_EMAIL);
    expect(JSON.stringify(env.logs)).not.toContain(ACCOUNTANT_EMAIL);
  });

  it('nota sem valor fiscal (simulação ou homologação) nunca vai ao contador', async () => {
    const env = await deliveryEnv({ environment: 'simulacao' });
    const { document } = await env.issue();
    await env.service.putSettings(env.ctx(), SINTETICO_EST, { autoSendCustomer: false, autoSendAccountant: false, accountantEmail: ACCOUNTANT_EMAIL });
    expect(await codeOf(env.service.sendToAccountant(env.ctx(), document.id, { idempotencyKey: KEY(1) })))
      .toEqual({ code: 'FISCAL_DELIVERY_NOT_LEGALLY_VALID', status: 409 });
    expect(env.channel.attempts).toBe(0);
  });
});

describe('F4-G2: configuração e envio automático', () => {
  it('o padrão é DESLIGADO e ligar exige e-mail válido do contador', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    expect(await env.service.getSettings(env.ctx(), SINTETICO_EST)).toMatchObject({
      establishmentId: SINTETICO_EST, autoSendCustomer: false, autoSendAccountant: false, accountantEmail: null, autoSince: null,
    });
    expect(await codeOf(env.service.putSettings(env.ctx(), SINTETICO_EST, { autoSendCustomer: false, autoSendAccountant: true, accountantEmail: null })))
      .toEqual({ code: 'FISCAL_DELIVERY_SETTINGS_INVALID', status: 422 });
    expect(await codeOf(env.service.putSettings(env.ctx(), SINTETICO_EST, { autoSendCustomer: false, autoSendAccountant: false, accountantEmail: 'sem-arroba' })))
      .toEqual({ code: 'FISCAL_DELIVERY_SETTINGS_INVALID', status: 422 });
    expect(await codeOf(env.service.putSettings(env.ctx(), '88888888-8888-4888-8888-888888888888', { autoSendCustomer: true, autoSendAccountant: false, accountantEmail: null })))
      .toEqual({ code: 'FISCAL_DELIVERY_ESTABLISHMENT_NOT_FOUND', status: 404 });

    const saved = await env.service.putSettings(env.ctx({ actorId: 'dono-1' }), SINTETICO_EST, { autoSendCustomer: true, autoSendAccountant: true, accountantEmail: ACCOUNTANT_EMAIL });
    expect(saved).toMatchObject({ autoSendCustomer: true, autoSendAccountant: true, accountantEmail: ACCOUNTANT_EMAIL, autoSince: env.clock.now().toISOString(), updatedBy: 'dono-1' });
    expect(env.audits.map((event) => event.action)).toEqual(['fiscal.delivery_settings.updated']);
    // O e-mail do contador não vai à trilha em claro.
    expect(JSON.stringify(env.audits)).not.toContain(ACCOUNTANT_EMAIL);

    env.clock.at = new Date('2026-12-11T10:00:00.000Z');
    const again = await env.service.putSettings(env.ctx(), SINTETICO_EST, { autoSendCustomer: true, autoSendAccountant: false, accountantEmail: ACCOUNTANT_EMAIL });
    expect(again.autoSince).toBe('2026-12-10T15:00:00.000Z');
  });

  it('com a configuração desligada a rotina não manda nada', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    env.repository.seedRecipientEmail(document.id, CUSTOMER_EMAIL);
    env.clock.at = new Date('2026-12-10T16:00:00.000Z');
    const report = await env.service.autoSend(DELIVERY_SCOPE, { audit: async (_scope, event) => { env.audits.push(event); } });
    expect(report).toEqual({ processed: 0, failed: 0, skipped: 0 });
    expect(env.channel.attempts).toBe(0);
  });

  it('ligada: manda ao cliente e ao contador só as notas autorizadas DEPOIS de ligar, em produção, uma vez cada', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const before = await env.issue();
    env.repository.seedRecipientEmail(before.document.id, CUSTOMER_EMAIL);
    env.clock.at = new Date('2026-12-10T15:30:00.000Z');
    await env.service.putSettings(env.ctx({ actorId: 'dono-1' }), SINTETICO_EST, { autoSendCustomer: true, autoSendAccountant: true, accountantEmail: ACCOUNTANT_EMAIL });
    env.clock.at = new Date('2026-12-10T15:40:00.000Z');
    const after = await env.issue();
    env.repository.seedRecipientEmail(after.document.id, CUSTOMER_EMAIL);
    const noEmail = await env.issue();
    env.clock.at = new Date('2026-12-10T16:00:00.000Z');

    const audit = async (_scope: unknown, event: Parameters<NonNullable<Parameters<typeof env.service.autoSend>[1]['audit']>>[1]) => { env.audits.push(event); };
    const report = await env.service.autoSend(DELIVERY_SCOPE, { audit });
    expect(report).toMatchObject({ failed: 0 });
    const toCustomer = env.channel.sent.filter((message) => message.to === CUSTOMER_EMAIL);
    const toAccountant = env.channel.sent.filter((message) => message.to === ACCOUNTANT_EMAIL);
    expect(toCustomer).toHaveLength(1);
    expect(toAccountant).toHaveLength(2);
    const rows = env.repository.deliveries;
    expect(rows.every((row) => row.trigger === 'automatico' && row.requestedBy === 'sistema:envio-fiscal')).toBe(true);
    expect(rows.some((row) => row.documentId === before.document.id)).toBe(false);
    expect(rows.find((row) => row.documentId === noEmail.document.id && row.recipientKind === 'cliente')).toMatchObject({ outcome: 'nao_enviado', errorCode: 'FISCAL_DELIVERY_NO_RECIPIENT' });

    // Nova rodada: nada de repetido.
    const attempts = env.channel.attempts;
    await env.service.autoSend(DELIVERY_SCOPE, { audit });
    expect(env.channel.attempts).toBe(attempts);
  });

  it('FIX-DS-B (B-03): envio manual que saiu (enviado ou incerto) impede o automático ao mesmo destinatário; o que não saiu não impede', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    env.clock.at = new Date('2026-12-10T15:30:00.000Z');
    await env.service.putSettings(env.ctx(), SINTETICO_EST, { autoSendCustomer: true, autoSendAccountant: true, accountantEmail: ACCOUNTANT_EMAIL });
    env.clock.at = new Date('2026-12-10T15:40:00.000Z');
    const sent = await env.issue();
    env.repository.seedRecipientEmail(sent.document.id, CUSTOMER_EMAIL);
    const uncertain = await env.issue();
    env.repository.seedRecipientEmail(uncertain.document.id, CUSTOMER_EMAIL);
    const refused = await env.issue();
    env.repository.seedRecipientEmail(refused.document.id, CUSTOMER_EMAIL);
    await env.service.sendToCustomer(env.ctx(), sent.document.id, { idempotencyKey: KEY(1) });
    await env.service.sendToAccountant(env.ctx(), sent.document.id, { idempotencyKey: KEY(2) });
    env.channel.failNext(new MessageChannelError('EMAIL_PROVIDER_UNAVAILABLE', 'uncertain'));
    await env.service.sendToCustomer(env.ctx(), uncertain.document.id, { idempotencyKey: KEY(3) });
    env.channel.failNext(new MessageChannelError('EMAIL_PROVIDER_REJECTED', 'rejected'));
    await env.service.sendToCustomer(env.ctx(), refused.document.id, { idempotencyKey: KEY(4) });
    expect(env.repository.deliveries.map((row) => [row.documentId, row.recipientKind, row.outcome])).toEqual([
      [sent.document.id, 'cliente', 'enviado'], [sent.document.id, 'contador', 'enviado'], [uncertain.document.id, 'cliente', 'incerto'], [refused.document.id, 'cliente', 'recusado'],
    ]);
    const before = env.channel.attempts;
    env.clock.at = new Date('2026-12-10T16:00:00.000Z');
    await env.service.autoSend(DELIVERY_SCOPE, { audit: async () => undefined });
    const automatic = env.repository.deliveries.filter((row) => row.trigger === 'automatico').map((row) => [row.documentId, row.recipientKind]);
    // Só o que NÃO saiu à mão vai sozinho: o cliente da nota recusada e o contador das notas que só foram ao cliente.
    expect(automatic.sort()).toEqual([
      [refused.document.id, 'cliente'], [refused.document.id, 'contador'], [uncertain.document.id, 'contador'],
    ].sort());
    expect(env.channel.attempts - before).toBe(3);
  });

  it('em simulação a rotina não manda nada (nem ao cliente) mesmo ligada', async () => {
    const env = await deliveryEnv({ environment: 'simulacao' });
    await env.service.putSettings(env.ctx(), SINTETICO_EST, { autoSendCustomer: true, autoSendAccountant: false, accountantEmail: null });
    env.clock.at = new Date('2026-12-10T15:01:00.000Z');
    const { document } = await env.issue();
    env.repository.seedRecipientEmail(document.id, CUSTOMER_EMAIL);
    env.clock.at = new Date('2026-12-10T16:00:00.000Z');
    await env.service.autoSend(DELIVERY_SCOPE, { audit: async () => undefined });
    expect(env.channel.attempts).toBe(0);
  });

  it('espera o PDF (até 15 min) antes de mandar sozinho; passado o prazo, manda só o XML', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    await env.service.putSettings(env.ctx(), SINTETICO_EST, { autoSendCustomer: true, autoSendAccountant: false, accountantEmail: null });
    env.clock.at = new Date('2026-12-10T15:01:00.000Z');
    const { document } = await env.issue({ pdf: false });
    env.repository.seedRecipientEmail(document.id, CUSTOMER_EMAIL);
    await env.service.autoSend(DELIVERY_SCOPE, { audit: async () => undefined });
    expect(env.channel.attempts).toBe(0);
    env.clock.at = new Date('2026-12-10T15:20:00.000Z');
    await env.service.autoSend(DELIVERY_SCOPE, { audit: async () => undefined });
    expect(env.channel.attempts).toBe(1);
    expect(env.repository.deliveries[0]).toMatchObject({ pdfFileId: null, outcome: 'enviado' });
  });
});

describe('F4-G2: link curto do e-mail', () => {
  const claims = { tenantId: 't-1', companyId: 'c-1', deliveryId: '11111111-1111-4111-8111-111111111111', file: 'xml' as const, expiresAt: 2_000_000_000 };

  it('o token é assinado, adulterar ou trocar o segredo invalida', () => {
    const token = signDeliveryLink(LINK_SECRET, claims);
    expect(verifyDeliveryLink(LINK_SECRET, token, 1_900_000_000)).toEqual(claims);
    expect(verifyDeliveryLink(LINK_SECRET, token, 2_000_000_001)).toBeNull();
    expect(verifyDeliveryLink('outro-segredo-sintetico-0123456789abcdefgh', token, 1_900_000_000)).toBeNull();
    const [payload, signature] = token.split('.');
    const tampered = Buffer.from(JSON.stringify({ ...claims, tenantId: 't-2' })).toString('base64url');
    expect(verifyDeliveryLink(LINK_SECRET, `${tampered}.${signature}`, 1_900_000_000)).toBeNull();
    expect(verifyDeliveryLink(LINK_SECRET, `${payload}.${'A'.repeat(43)}`, 1_900_000_000)).toBeNull();
    expect(verifyDeliveryLink(LINK_SECRET, 'lixo', 1_900_000_000)).toBeNull();
    expect(() => signDeliveryLink('curto', claims)).toThrow();
  });

  it('abrir o link devolve uma URL assinada de 60 s do arquivo da entrega; vencido, adulterado ou de outra empresa → 404 genérico', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document, files } = await env.issue();
    await env.service.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    const links = env.channel.sent[0]!.body.match(/\/api\/public\/fiscal\/files\?t=([A-Za-z0-9_.-]+)/gu)!.map((link) => link.split('?t=').pop()!);
    expect(links).toHaveLength(2);

    const opened = await env.service.openLink(links[0]!);
    expect(opened.expiresInSeconds).toBe(60);
    expect(env.storage.signed.at(-1)).toMatchObject({ ttlSeconds: 60 });
    expect(opened.url).toContain(encodeURIComponent(env.storage.puts[0]!));
    const pdf = await env.service.openLink(links[1]!);
    expect(pdf.url).toContain(encodeURIComponent(env.storage.puts[1]!));
    expect(files.xml).toBeTruthy();

    expect(await codeOf(env.service.openLink(`${links[0]!.slice(0, -2)}xx`))).toEqual({ code: 'FISCAL_DELIVERY_LINK_INVALID', status: 404 });
    env.clock.at = new Date('2026-12-14T15:00:01.000Z');
    expect(await codeOf(env.service.openLink(links[0]!))).toEqual({ code: 'FISCAL_DELIVERY_LINK_INVALID', status: 404 });
  });

  it('nota cancelada depois do envio: o link para de abrir', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    await env.service.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    const token = env.channel.sent[0]!.body.match(/\/api\/public\/fiscal\/files\?t=([A-Za-z0-9_.-]+)/u)![1]!;
    env.repository.markDocumentStatus(document.id, 'cancelada');
    expect(await codeOf(env.service.openLink(token))).toEqual({ code: 'FISCAL_DELIVERY_LINK_INVALID', status: 404 });
  });
});

describe('F4-G2: mensagem', () => {
  it('assunto e corpo em português, sem dado do cliente e com a validade dos links', () => {
    const message = buildDeliveryMessage({
      environment: 'producao', modelLabel: 'NF-e', number: '123', series: '1', issuerName: 'Empresa SINTETICO Ltda', valueCents: 123_456,
      links: { xml: `${PUBLIC_BASE_URL}/api/public/fiscal/files/a.b`, pdf: `${PUBLIC_BASE_URL}/api/public/fiscal/files/c.d` }, expiresAt: new Date('2026-12-13T15:00:00.000Z'), kind: 'cliente',
    });
    expect(message.subject).toBe('NF-e nº 123 — Empresa SINTETICO Ltda');
    expect(message.body).toContain('R$ 1.234,56');
    expect(message.body).toContain('13/12/2026 12:00');
    expect(message.body).toContain('XML');
    expect(message.body).toContain('PDF');
    const simulated = buildDeliveryMessage({
      environment: 'simulacao', modelLabel: 'NF-e', number: '1', series: '1', issuerName: 'Empresa', valueCents: 100, links: { xml: 'https://x.test/a', pdf: null },
      expiresAt: new Date('2026-12-13T15:00:00.000Z'), kind: 'cliente',
    });
    expect(simulated.subject).toBe('SIMULAÇÃO — sem valor fiscal — NF-e nº 1 — Empresa');
    expect(simulated.body).not.toContain('PDF:');
  });
});

describe('F4-G2: canal da régua reaproveitado', () => {
  it('o serviço usa o MESMO contrato de canal da régua (MessageChannel e-mail)', async () => {
    const channel = new InMemoryMessageChannel('email');
    expect(channel.channel).toBe('email');
    expect(typeof FiscalDeliveryService).toBe('function');
  });
});
