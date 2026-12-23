import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp as buildTestAppBase } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

// F0-G (DEC-65): escrita no inbox e envio de WhatsApp exigem licença válida (sem ela: 402
// BILLING_LICENSE_REQUIRED, coberto em inbox-license-dec65.test.ts). Estes contratos rodam com plano Business.
const buildTestApp: typeof buildTestAppBase = (overrides = {}, options = {}) =>
  buildTestAppBase(overrides, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1'), ...options });
import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import { InMemoryOmnichannelRepository } from '../api/src/omnichannel/index.js';
import { clienteEscreveu } from './helpers/cliente-escreveu.js';

/*
 * F0-D8e item 3: InboxService.addMessage espalhava `...input` na mensagem gravada. Qualquer
 * campo extra que chegasse (id, deliveryStatus, resendOfMessageId, authorActorId…) ia parar no
 * registro. Agora a mensagem é montada por lista branca, e resendOfMessageId só nasce pelo
 * caminho de reenvio (resendUncertainMessage).
 */
const scope = { tenantId: 'tenant-a', companyId: 'company-a', actorId: 'agent-1' };

async function fixture() {
  const inbox = new InMemoryInboxRepository();
  inbox.queues.push({ tenantId: scope.tenantId, companyId: scope.companyId, id: 'queue-1', name: 'QA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const omnichannel = clienteEscreveu(new InMemoryOmnichannelRepository(inbox));
  const service = new InboxService(inbox, () => new Date('2026-11-30T08:00:00Z'), omnichannel);
  const conversation = await service.create({ ...scope, queueId: 'queue-1', customerName: 'Contato', channel: 'web_chat', providerConversationId: 'c@example.invalid', recipient: { externalId: 'c@example.invalid' } });
  return { inbox, omnichannel, service, conversation };
}

describe('addMessage monta a mensagem por lista branca (F0-D8e item 3)', () => {
  it('campos extras não chegam ao registro (id, status, autor, reenvio)', async () => {
    const { inbox, service, conversation } = await fixture();
    const smuggled = {
      ...scope, conversationId: conversation.id, body: 'oi', direction: 'outbound' as const, idempotencyKey: 'whitelist-outbound-0001',
      id: '99999999-9999-4999-8999-999999999999', deliveryStatus: 'delivered', authorActorId: 'someone-else',
      resendOfMessageId: '88888888-8888-4888-8888-888888888888', createdAt: new Date('2000-01-01T00:00:00Z'), extraneous: 'x',
    };
    const created = await service.addMessage(smuggled as unknown as Parameters<InboxService['addMessage']>[0]);
    expect(created.id).not.toBe(smuggled.id);
    const stored = inbox.messages.find((item) => item.id === created.id)!;
    expect(Object.keys(stored).sort()).toEqual(['authorActorId', 'body', 'companyId', 'conversationId', 'createdAt', 'deliveryStatus', 'direction', 'id', 'idempotencyKey', 'kind', 'mentions', 'tenantId']);
    expect(stored).toMatchObject({ authorActorId: 'agent-1', deliveryStatus: 'queued', createdAt: new Date('2026-11-30T08:00:00Z') });
    expect(stored.resendOfMessageId).toBeUndefined();
    expect(inbox.audit.at(-1)).toMatchObject({ action: 'message.created' });
    expect(inbox.audit.at(-1)?.metadata).not.toHaveProperty('resendOfMessageId');
  });

  it('resendOfMessageId só pelo caminho de reenvio', async () => {
    const { inbox, service, conversation } = await fixture();
    const original = await service.addMessage({ ...scope, conversationId: conversation.id, body: 'oi', direction: 'outbound', idempotencyKey: 'whitelist-original-0001' });
    inbox.messages.find((item) => item.id === original.id)!.deliveryStatus = 'uncertain';
    const resent = await service.resendUncertainMessage({ ...scope, conversationId: conversation.id, messageId: original.id, idempotencyKey: 'whitelist-resend-00001' });
    expect(inbox.messages.find((item) => item.id === resent.id)).toMatchObject({ resendOfMessageId: original.id });
    expect(inbox.audit.at(-1)).toMatchObject({ action: 'message.resent', metadata: { resendOfMessageId: original.id } });
  });
});

/*
 * F0-D8f item 5: o título antigo prometia "escopo de outra empresa" sem testar. Agora de verdade:
 * na rota, tenantId/companyId de outra empresa no corpo não são aceitos (schema estrito, 400) e
 * nada é gravado; no serviço, campos de escopo forjados (snake_case, objeto `scope`, conversa de
 * outra empresa) são ignorados — o registro fica no escopo da chamada — e a conversa de outra
 * empresa não é alcançável.
 */
async function token(actorId = 'manager-1') {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(actorId)
    .setIssuedAt(now).setExpirationTime(now + 3600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('escopo de outra empresa no addMessage (F0-D8f item 5)', () => {
  it('serviço: tenant/company forjados em outros campos são ignorados; o registro fica no escopo da chamada', async () => {
    const { inbox, service, conversation } = await fixture();
    const other = { tenantId: 'tenant-b', companyId: 'company-b' };
    const forged = {
      ...scope, conversationId: conversation.id, body: 'oi', direction: 'outbound' as const, idempotencyKey: 'whitelist-forged-scope-01',
      tenant_id: other.tenantId, company_id: other.companyId, scope: other, conversation: { ...other, id: conversation.id },
    };
    const created = await service.addMessage(forged as unknown as Parameters<InboxService['addMessage']>[0]);
    const stored = inbox.messages.find((item) => item.id === created.id)!;
    expect(stored).toMatchObject({ tenantId: scope.tenantId, companyId: scope.companyId, conversationId: conversation.id });
    expect(Object.keys(stored)).not.toEqual(expect.arrayContaining(['tenant_id']));
    expect(Object.keys(stored).some((key) => ['tenant_id', 'company_id', 'scope', 'conversation'].includes(key))).toBe(false);
    expect(inbox.messages.filter((item) => item.tenantId === other.tenantId || item.companyId === other.companyId)).toEqual([]);
    expect(inbox.audit.filter((item) => item.tenantId === other.tenantId || item.companyId === other.companyId)).toEqual([]);
  });

  it('serviço: conversa de outra empresa não é alcançável pelo escopo da chamada (404) e nada é gravado lá', async () => {
    const { inbox, service } = await fixture();
    const other = { tenantId: 'tenant-b', companyId: 'company-b', actorId: 'agent-b' };
    inbox.queues.push({ tenantId: other.tenantId, companyId: other.companyId, id: 'queue-b', name: 'B', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
    const foreign = await service.create({ ...other, queueId: 'queue-b', customerName: 'Contato B', channel: 'web_chat', providerConversationId: 'b@example.invalid', recipient: { externalId: 'b@example.invalid' } });
    const before = inbox.messages.length;
    await expect(service.addMessage({ ...scope, conversationId: foreign.id, body: 'oi', direction: 'outbound', idempotencyKey: 'whitelist-cross-company-1' }))
      .rejects.toMatchObject({ code: 'INBOX_CONVERSATION_NOT_FOUND', statusCode: 404 });
    expect(inbox.messages.length).toBe(before);
  });

  it('rota: tenantId/companyId de outra empresa no corpo são recusados (400) e nada é gravado', async () => {
    const context = await buildTestApp();
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const queue = await context.app.inject({ method: 'POST', url: '/api/inbox/queues?companyId=company-1', headers, payload: { name: 'Atendimento', routingMode: 'manual', maxConcurrentPerAgent: 10, timezone: 'America/Sao_Paulo' } });
      const conversation = await context.app.inject({ method: 'POST', url: '/api/inbox/conversations?companyId=company-1', headers, payload: { queueId: queue.json().data.id, customerName: 'Cliente API', channel: 'web_chat', priority: 'high' } });
      const id = conversation.json().data.id as string;
      const forged = await context.app.inject({
        method: 'POST', url: `/api/inbox/conversations/${id}/messages?companyId=company-1`,
        headers: { ...headers, 'idempotency-key': 'forged-scope-route-0001' },
        payload: { body: 'nota', direction: 'internal', tenantId: 'tenant_2', companyId: 'company-2' },
      });
      expect(forged.statusCode).toBe(400);
      // Pedir a outra empresa pela query também não passa (sem vínculo com company-2).
      const otherCompany = await context.app.inject({
        method: 'POST', url: `/api/inbox/conversations/${id}/messages?companyId=company-2`,
        headers: { ...headers, 'idempotency-key': 'forged-scope-route-0002' },
        payload: { body: 'nota', direction: 'internal' },
      });
      expect(otherCompany.statusCode).toBe(403);
      const listed = await context.app.inject({ method: 'GET', url: '/api/inbox/conversations?companyId=company-1', headers });
      expect(listed.json().data[0]).toMatchObject({ id, messages: [] });
    } finally {
      await context.close();
    }
  });
});
