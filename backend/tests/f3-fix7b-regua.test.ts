import { createHmac } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { constantTimeEquals } from '../api/src/dunning/channels/sms.channel.js';
import { DunningDeliveryService, InMemoryDunningDeliveryStore, dunningReceiptSecrets, metaOptOutReplyIds } from '../api/src/dunning/delivery-receipts.js';

/*
 * F3-FIX7b (régua de cobrança), sem banco e sem rede — conferência dos achados 4 e 5:
 *   4. segredos dos avisos de entrega (zenvia/meta/resend): comparação em tempo constante, segredo ausente ou
 *      fraco = recusa (falha fechada, nada lido do banco), e o segredo nunca aparece no erro;
 *   5. "SAIR" só descadastra quando vem numa MENSAGEM recebida (value.messages) que responde à nossa; o mesmo
 *      texto dentro de um status de entrega (value.statuses) ou sem contexto não descadastra.
 */

const ZENVIA = 'z'.repeat(32);
const META = 'segredo-do-app-da-meta-123456';
const RESEND = `whsec_${Buffer.from('chave-da-resend-com-16+bytes!!').toString('base64')}`;
const scope = { tenantId: 't-fix7b', companyId: 'empresa-a' };

const metaHeaders = (body: string, secret = META) => ({ 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` });

function world(secrets: Partial<{ zenviaToken: string | null; metaAppSecret: string | null; resendWebhookSecret: string | null }> = {}) {
  const store = new InMemoryDunningDeliveryStore();
  const messageScopes = vi.spyOn(store, 'messageScopes');
  const optOutByReply = vi.fn(async () => 1);
  const service = new DunningDeliveryService({
    store, secrets: { zenviaToken: ZENVIA, metaAppSecret: META, resendWebhookSecret: RESEND, ...secrets }, replies: { optOutByReply },
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  return { store, service, messageScopes, optOutByReply };
}

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number; message?: string };
  }
  return { code: 'NO_ERROR' };
}

describe('F3-FIX7b item 4: segredo do aviso de entrega — tempo constante e falha fechada', () => {
  it('constantTimeEquals: igual → true; diferente no mesmo tamanho, outro tamanho ou vazio → false (sem lançar)', () => {
    expect(constantTimeEquals(ZENVIA, ZENVIA)).toBe(true);
    expect(constantTimeEquals(ZENVIA, `${'z'.repeat(31)}y`)).toBe(false);
    expect(constantTimeEquals(ZENVIA, 'z')).toBe(false);
    expect(constantTimeEquals('', ZENVIA)).toBe(false);
  });

  it('segredo ausente (canal desligado) → 503 DUNNING_RECEIPT_NOT_CONFIGURED antes de ler o banco, nos três provedores', async () => {
    for (const [provider, secrets] of [['zenvia', { zenviaToken: null }], ['meta', { metaAppSecret: null }], ['resend', { resendWebhookSecret: null }]] as const) {
      const w = world(secrets);
      expect(await errorOf(w.service.handle(provider, Buffer.from('{}'), {}))).toMatchObject({ code: 'DUNNING_RECEIPT_NOT_CONFIGURED', statusCode: 503 });
      expect(w.messageScopes).not.toHaveBeenCalled();
    }
  });

  it('segredo fraco configurado (zenvia < 24, meta < 16, resend sem whsec_) → toda chamada recusada, mesmo "assinada" com ele', async () => {
    const weak = world({ zenviaToken: 'curto', metaAppSecret: 'curto', resendWebhookSecret: 'sem-prefixo' });
    const zenviaBody = JSON.stringify({ type: 'MESSAGE_STATUS', message: { id: 'm1' }, messageStatus: { code: 'DELIVERED' } });
    expect(await errorOf(weak.service.handle('zenvia', Buffer.from(zenviaBody), { 'x-dz23-webhook-token': 'curto' }))).toMatchObject({ code: 'DUNNING_RECEIPT_INVALID', statusCode: 400 });
    const metaBody = JSON.stringify({ entry: [] });
    expect(await errorOf(weak.service.handle('meta', Buffer.from(metaBody), metaHeaders(metaBody, 'curto')))).toMatchObject({ code: 'DUNNING_RECEIPT_INVALID' });
    expect(await errorOf(weak.service.handle('resend', Buffer.from('{}'), { 'svix-id': 'x', 'svix-timestamp': '1', 'svix-signature': 'v1,x' }))).toMatchObject({ code: 'DUNNING_RECEIPT_INVALID' });
    expect(weak.messageScopes).not.toHaveBeenCalled();
  });

  it('cabeçalho ausente ou errado → 400 sem detalhe; a resposta nunca traz o segredo', async () => {
    const w = world();
    const body = JSON.stringify({ type: 'MESSAGE_STATUS', message: { id: 'm1' }, messageStatus: { code: 'DELIVERED' } });
    for (const headers of [{}, { 'x-dz23-webhook-token': 'errado' }, { 'x-dz23-webhook-token': `${ZENVIA}x` }]) {
      const error = await errorOf(w.service.handle('zenvia', Buffer.from(body), headers));
      expect(error).toMatchObject({ code: 'DUNNING_RECEIPT_INVALID', statusCode: 400, message: 'Aviso recusado.' });
      expect(JSON.stringify(error)).not.toContain(ZENVIA);
    }
    const metaBody = JSON.stringify({ entry: [] });
    const metaError = await errorOf(w.service.handle('meta', Buffer.from(metaBody), metaHeaders(metaBody, 'outro-segredo-qualquer-123')));
    expect(metaError).toMatchObject({ code: 'DUNNING_RECEIPT_INVALID' });
    expect(JSON.stringify(metaError)).not.toContain(META);
    expect(w.messageScopes).not.toHaveBeenCalled();
  });

  it('dunningReceiptSecrets: placeholder do .env de exemplo da Resend e valores vazios não contam como configurados', () => {
    expect(dunningReceiptSecrets({ SMS_PROVIDER: 'zenvia', ZENVIA_WEBHOOK_TOKEN: '  ', DUNNING_EMAIL_PROVIDER: 'conexao', RESEND_WEBHOOK_SECRET: 'troque-isto',
      WHATSAPP_DUNNING_PROVIDER: 'conexao', META_APP_SECRET: '' })).toEqual({ zenviaToken: null, metaAppSecret: null, resendWebhookSecret: null });
  });
});

describe('F3-FIX7b item 5: "SAIR" só na mensagem recebida', () => {
  const statusWithText = JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.NOSSA', status: 'delivered', timestamp: '1765195200',
    text: { body: 'SAIR' }, context: { id: 'wamid.NOSSA' } }] } }] }] });
  const inbound = (text: string, context: string | null = 'wamid.NOSSA') => JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: '5511999999999', id: 'wamid.DELE',
    type: 'text', text: { body: text }, ...(context ? { context: { id: context } } : {}) }] } }] }] });

  it('status de entrega com "SAIR" no corpo → nenhum descadastro (só grava a entrega)', async () => {
    const w = world();
    w.store.seed(scope, { channel: 'whatsapp', providerMessageId: 'wamid.NOSSA' });
    expect(metaOptOutReplyIds(statusWithText)).toEqual([]);
    const result = await w.service.handle('meta', Buffer.from(statusWithText), metaHeaders(statusWithText));
    expect(result).toMatchObject({ received: 1, updated: 1, optedOut: 0 });
    expect(w.optOutByReply).not.toHaveBeenCalled();
  });

  it('mensagem recebida "Sair." respondendo à nossa → descadastra pela mensagem de contexto', async () => {
    const w = world();
    const body = inbound(' Sair. ');
    expect(await w.service.handle('meta', Buffer.from(body), metaHeaders(body))).toMatchObject({ optedOut: 1 });
    expect(w.optOutByReply).toHaveBeenCalledWith('whatsapp', 'wamid.NOSSA');
  });

  it('mensagem recebida sem contexto, ou que só contém a palavra no meio da frase → ignorada', async () => {
    const w = world();
    for (const body of [inbound('SAIR', null), inbound('quero sair desta lista amanhã')]) {
      expect(await w.service.handle('meta', Buffer.from(body), metaHeaders(body))).toMatchObject({ optedOut: 0 });
    }
    expect(w.optOutByReply).not.toHaveBeenCalled();
  });

  it('aviso sem assinatura válida com "SAIR" → recusado antes de qualquer descadastro', async () => {
    const w = world();
    const body = inbound('SAIR');
    expect(await errorOf(w.service.handle('meta', Buffer.from(body), metaHeaders(body, 'segredo-falso-de-alguem-1234')))).toMatchObject({ code: 'DUNNING_RECEIPT_INVALID' });
    expect(w.optOutByReply).not.toHaveBeenCalled();
  });
});
