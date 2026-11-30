import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

/**
 * DEC-65 (F0-G, achado A2 da revisão focada): sem licença válida (sem assinatura, cancelada,
 * vencida ou fora da carência) o inbox fica SOMENTE LEITURA. Listar conversas, mensagens,
 * filas e auditoria continua liberado (exportação/LGPD); toda escrita responde 402
 * BILLING_LICENSE_REQUIRED, o mesmo código das cotas, e nada é gravado.
 */

const scope = { tenantId: 'tenant_1', companyId: 'company-1' };

async function token(actorId = 'manager-1', role = 'manager') {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: 'tenant_1', role, allowedRoles: [role], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('DEC-65: inbox without a valid license is read-only', () => {
  it('reads work; every write answers 402 BILLING_LICENSE_REQUIRED and nothing is stored', async () => {
    // buildTestApp() sem `billing`: a cobrança do app, sem assinatura nenhuma.
    const context = await buildTestApp();
    try {
      const app = context.app;
      // Dados de antes de a licença cair, gravados direto pelo serviço.
      const queue = await app.inbox.createQueue({ ...scope, actorId: 'qa', name: 'Fila antiga', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
      const conversation = await app.inbox.create({ ...scope, actorId: 'qa', queueId: queue.id, customerName: 'Cliente', channel: 'web_chat',
        providerConversationId: 'antiga@example.invalid', recipient: { externalId: 'antiga@example.invalid' } });
      const message = await app.inbox.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body: 'histórico', direction: 'internal', idempotencyKey: 'historico-0000001' });
      const headers = { authorization: `Bearer ${await token()}` };
      const withKey = (key: string) => ({ ...headers, 'idempotency-key': key });

      for (const url of ['/api/inbox/queues', '/api/inbox/conversations', '/api/inbox/teams', '/api/inbox/labels', '/api/inbox/macros', '/api/inbox/audit', '/api/inbox/quality']) {
        const response = await app.inject({ method: 'GET', url, headers });
        expect(response.statusCode, `${url} ${response.body}`).toBe(200);
      }
      const listed = await app.inject({ method: 'GET', url: '/api/inbox/conversations', headers });
      expect(listed.json().data[0]).toMatchObject({ id: conversation.id, messages: [expect.objectContaining({ id: message.id })] });

      const id = conversation.id;
      const writes = [
        { method: 'POST', url: '/api/inbox/queues', payload: { name: 'Nova fila', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC' } },
        { method: 'PATCH', url: `/api/inbox/queues/${queue.id}`, payload: { name: 'Renomeada' } },
        { method: 'DELETE', url: `/api/inbox/queues/${queue.id}` },
        { method: 'POST', url: '/api/inbox/teams', payload: { name: 'Equipe' } },
        { method: 'POST', url: '/api/inbox/labels', payload: { name: 'Etiqueta', color: '#112233' } },
        { method: 'POST', url: '/api/inbox/conversations', payload: { queueId: queue.id, customerName: 'Novo', channel: 'web_chat' } },
        { method: 'PATCH', url: `/api/inbox/conversations/${id}`, payload: { expectedVersion: 1, assigneeActorId: 'manager-1' } },
        { method: 'POST', url: `/api/inbox/conversations/${id}/messages`, headers: withKey('sem-licenca-msg-0001'), payload: { body: 'oi', direction: 'outbound' } },
        { method: 'POST', url: `/api/inbox/conversations/${id}/messages`, headers: withKey('sem-licenca-nota-001'), payload: { body: 'nota', direction: 'internal' } },
        { method: 'POST', url: `/api/inbox/conversations/${id}/messages/${message.id}/resend`, headers: withKey('sem-licenca-reenvio1') },
        { method: 'POST', url: `/api/inbox/conversations/${id}/surveys`, headers: withKey('sem-licenca-pesquisa'), payload: { kind: 'csat', score: 5 } },
        { method: 'POST', url: `/api/inbox/conversations/${id}/intelligence`, payload: { text: 'urgente' } },
        { method: 'POST', url: '/api/inbox/channels/web_chat/ingest', headers: withKey('sem-licenca-ingest01'), payload: { queueId: queue.id, providerMessageId: 'p-1', sender: { externalId: 'x@example.invalid' }, kind: 'text', body: 'oi' } },
        { method: 'POST', url: '/api/inbox/outbox/run' },
      ] as const;
      for (const write of writes) {
        const response = await app.inject({
          method: write.method, url: write.url, headers: 'headers' in write ? write.headers : headers,
          ...('payload' in write ? { payload: write.payload } : {}),
        });
        expect(response.statusCode, `${write.method} ${write.url} ${response.body}`).toBe(402);
        expect(response.json()).toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });
      }

      const after = await app.inject({ method: 'GET', url: '/api/inbox/conversations', headers });
      expect(after.json().data).toHaveLength(1);
      expect(after.json().data[0]).toMatchObject({ version: 1, messages: [expect.objectContaining({ id: message.id })] });
      expect(after.json().data[0].messages).toHaveLength(1);
      const queues = await app.inject({ method: 'GET', url: '/api/inbox/queues', headers });
      expect(queues.json().data).toEqual([expect.objectContaining({ id: queue.id, name: 'Fila antiga' })]);
    } finally {
      await context.close();
    }
  });

  it('with a valid license the same writes work (the guard is the license, not the route)', async () => {
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1') });
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const queue = await context.app.inject({ method: 'POST', url: '/api/inbox/queues', headers, payload: { name: 'Fila', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC' } });
      expect(queue.statusCode, queue.body).toBe(200);
    } finally {
      await context.close();
    }
  });

  it('a viewer still gets 403 before the license is even checked', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'POST', url: '/api/inbox/queues', headers: { authorization: `Bearer ${await token('viewer-1', 'viewer')}` }, payload: { name: 'Fila' } });
      expect(response.statusCode).toBe(403);
    } finally {
      await context.close();
    }
  });
});
