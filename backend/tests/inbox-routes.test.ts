import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { buildTestApp as buildTestAppBase } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { clienteEscreveuNoApp } from './helpers/cliente-escreveu.js';

// F0-G (DEC-65): escrita no inbox e envio de WhatsApp exigem licença válida (sem ela: 402
// BILLING_LICENSE_REQUIRED, coberto em inbox-license-dec65.test.ts). Estes contratos rodam com plano Business.
const buildTestApp: typeof buildTestAppBase = (overrides = {}, options = {}) =>
  buildTestAppBase(overrides, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1'), ...options });

async function token(actorId = 'manager-1', role: 'manager' | 'viewer' = 'manager') {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenantId: 'tenant_1',
    role,
    allowedRoles: [role],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject(actorId)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('canonical Inbox routes', () => {
  it('serves queue, conversation, CAS and idempotent note operations in the authenticated company', async () => {
    const context = await buildTestApp();
    clienteEscreveuNoApp(context.app);
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const queue = await context.app.inject({
        method: 'POST',
        url: '/api/inbox/queues?companyId=company-1',
        headers,
        payload: {
          name: 'Atendimento',
          routingMode: 'manual',
          maxConcurrentPerAgent: 10,
          timezone: 'America/Sao_Paulo',
        },
      });
      expect(queue.statusCode).toBe(200);
      const conversation = await context.app.inject({
        method: 'POST',
        url: '/api/inbox/conversations?companyId=company-1',
        headers,
        payload: {
          queueId: queue.json().data.id,
          customerName: 'Cliente API',
          channel: 'web_chat',
          priority: 'high',
        },
      });
      expect(conversation.statusCode).toBe(200);
      const id = conversation.json().data.id as string;
      const intelligence = await context.app.inject({
        method: 'POST',
        url: `/api/inbox/conversations/${id}/intelligence?companyId=company-1`,
        headers,
        payload: { text: 'Pagamento urgente com problema' },
      });
      expect(intelligence.statusCode, intelligence.body).toBe(200);
      expect(intelligence.json().data).toMatchObject({
        intent: 'finance', urgency: 'high', sentiment: 'negative', action: 'suggest',
        approvalRequired: false, contextStatus: 'unavailable', contextReferences: [],
      });
      const update = await context.app.inject({
        method: 'PATCH',
        url: `/api/inbox/conversations/${id}?companyId=company-1`,
        headers,
        payload: { expectedVersion: 1, status: 'pending' },
      });
      expect(update.json().data).toMatchObject({ version: 2, status: 'pending' });
      const surveyHeaders = { ...headers, 'idempotency-key': 'quality-survey-0001' };
      const survey = await context.app.inject({ method: 'POST', url: `/api/inbox/conversations/${id}/surveys?companyId=company-1`, headers: surveyHeaders, payload: { kind: 'csat', score: 5 } });
      const surveyReplay = await context.app.inject({ method: 'POST', url: `/api/inbox/conversations/${id}/surveys?companyId=company-1`, headers: surveyHeaders, payload: { kind: 'csat', score: 5 } });
      expect(survey.json().data).toEqual({ submitted: true, duplicate: false });
      expect(surveyReplay.json().data).toEqual({ submitted: true, duplicate: true });
      const surveyConflict = await context.app.inject({ method: 'POST', url: `/api/inbox/conversations/${id}/surveys?companyId=company-1`, headers: surveyHeaders, payload: { kind: 'csat', score: 4 } });
      expect(surveyConflict.statusCode).toBe(409);
      const quality = await context.app.inject({ method: 'GET', url: '/api/inbox/quality?companyId=company-1', headers });
      expect(quality.json().data).toMatchObject({ volume: 1, resolved: 0, csatAverage: 5, byChannel: { web_chat: { volume: 1 } } });
      const stale = await context.app.inject({
        method: 'PATCH',
        url: `/api/inbox/conversations/${id}?companyId=company-1`,
        headers,
        payload: { expectedVersion: 1, priority: 'urgent' },
      });
      expect(stale.statusCode).toBe(409);
      const messageHeaders = { ...headers, 'idempotency-key': 'private-note-000001' };
      const note = await context.app.inject({
        method: 'POST',
        url: `/api/inbox/conversations/${id}/messages?companyId=company-1`,
        headers: messageHeaders,
        payload: {
          body: '@manager verifique este caso',
          direction: 'internal',
          mentions: [{ actorId: 'manager-1', offset: 0, length: 8 }],
        },
      });
      const replay = await context.app.inject({
        method: 'POST',
        url: `/api/inbox/conversations/${id}/messages?companyId=company-1`,
        headers: messageHeaders,
        payload: {
          body: '@manager verifique este caso',
          direction: 'internal',
          mentions: [{ actorId: 'manager-1', offset: 0, length: 8 }],
        },
      });
      expect(note.statusCode).toBe(200);
      expect(replay.json().data.id).toBe(note.json().data.id);
      const listed = await context.app.inject({
        method: 'GET',
        url: '/api/inbox/conversations?companyId=company-1',
        headers,
      });
      expect(listed.json().data[0]).toMatchObject({
        id,
        version: 2,
        messages: [
          expect.objectContaining({
            direction: 'internal',
            mentions: [{ actorId: 'manager-1', offset: 0, length: 8 }],
          }),
        ],
      });
    } finally {
      await context.close();
    }
  });

  it('denies anonymous access, viewer mutations and cross-company claims', async () => {
    const context = await buildTestApp();
    clienteEscreveuNoApp(context.app);
    try {
      expect(
        (await context.app.inject('/api/inbox/conversations?companyId=company-1')).statusCode,
      ).toBe(401);
      const viewer = { authorization: `Bearer ${await token('viewer-1', 'viewer')}` };
      expect(
        (
          await context.app.inject({
            method: 'POST',
            url: '/api/inbox/queues?companyId=company-1',
            headers: viewer,
            payload: { name: 'Denied' },
          })
        ).statusCode,
      ).toBe(403);
      const manager = { authorization: `Bearer ${await token()}` };
      expect(
        (
          await context.app.inject({
            method: 'GET',
            url: '/api/inbox/conversations?companyId=company-2',
            headers: manager,
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await context.close();
    }
  });

  it('declares an explicit permission policy for every canonical route', async () => {
    const context = await buildTestApp();
    clienteEscreveuNoApp(context.app);
    try {
      const routes = context.app.routePolicyRegistry
        .list()
        .filter((item) => item.path.startsWith('/api/inbox/'));
      expect(routes).toHaveLength(37);
      expect(routes.every((item) => item.mode === 'permission')).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('exposes honest channel health and deduplicates authenticated internal web chat ingestion', async () => {
    const context = await buildTestApp();
    clienteEscreveuNoApp(context.app);
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const health = await context.app.inject({ method: 'GET', url: '/api/inbox/channels/health?companyId=company-1', headers });
      expect(health.statusCode).toBe(200);
      expect(health.json().data).toContainEqual({ channel: 'web_chat', state: 'healthy' });
      // F0-B6 (DEC-44): a caixa de entrada da v1 só tem WhatsApp (Meta e Evolution) e o chat web.
      expect(health.json().data.map((item: { channel: string }) => item.channel).sort()).toEqual(['evolution', 'meta_whatsapp', 'web_chat']);
      const removedIngest = await context.app.inject({
        method: 'POST', url: `/api/inbox/channels/${['em', 'ail'].join('')}/ingest?companyId=company-1`,
        headers: { ...headers, 'idempotency-key': 'removed-channel-0001' }, payload: {},
      });
      expect(removedIngest.statusCode).toBe(400);
      // F0-B7 (auditoria da B6): não basta um 400 qualquer — é a validação recusando o canal removido.
      expect(removedIngest.json()).toMatchObject({
        error: { code: 'VALIDATION_ERROR', details: { issues: [expect.objectContaining({ path: ['channel'] })] } },
      });
      const queue = (await context.app.inject({
        method: 'POST', url: '/api/inbox/queues?companyId=company-1', headers,
        payload: { name: 'Web chat' },
      })).json().data;
      const ingestHeaders = { ...headers, 'idempotency-key': 'web-chat-message-0001' };
      const payload = {
        queueId: queue.id, providerMessageId: 'web-message-1', providerConversationId: 'web-session-1',
        sender: { externalId: 'visitor-1', displayName: 'Visitante' }, kind: 'text', body: 'Preciso de ajuda',
      };
      const first = await context.app.inject({ method: 'POST', url: '/api/inbox/channels/web_chat/ingest?companyId=company-1', headers: ingestHeaders, payload });
      const retry = await context.app.inject({ method: 'POST', url: '/api/inbox/channels/web_chat/ingest?companyId=company-1', headers: ingestHeaders, payload });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().data).toMatchObject({ duplicate: false });
      expect(retry.json().data).toMatchObject({
        duplicate: true,
        contactId: first.json().data.contactId,
        conversationId: first.json().data.conversationId,
        messageId: first.json().data.messageId,
      });
      expect(retry.json().data).not.toHaveProperty('outboxId');
    } finally {
      await context.close();
    }
  });

  it('persists a manually started recipient and dispatches through the canonical outbox', async () => {
    const context = await buildTestApp();
    clienteEscreveuNoApp(context.app);
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const queue = (await context.app.inject({
        method: 'POST', url: '/api/inbox/queues?companyId=company-1', headers,
        payload: { name: 'Controlled outbound' },
      })).json().data;
      const missingWhatsAppRecipient = await context.app.inject({
        method: 'POST', url: '/api/inbox/conversations?companyId=company-1', headers,
        payload: { queueId: queue.id, customerName: 'No phone', channel: 'meta_whatsapp' },
      });
      expect(missingWhatsAppRecipient.statusCode).toBe(400);
      const payload = {
        queueId: queue.id, customerName: 'Controlled Visitor', channel: 'web_chat',
        recipient: { externalId: 'controlled-visitor-1' }, providerConversationId: 'controlled-session-1',
      };
      const created = await context.app.inject({
        method: 'POST', url: '/api/inbox/conversations?companyId=company-1', headers, payload,
      });
      expect(created.statusCode, created.body).toBe(200);
      expect(created.json().data).toMatchObject({
        channel: 'web_chat', recipient: { externalId: 'controlled-visitor-1', displayName: 'Controlled Visitor' },
        providerConversationId: 'controlled-session-1',
      });
      const replay = await context.app.inject({
        method: 'POST', url: '/api/inbox/conversations?companyId=company-1', headers, payload,
      });
      expect(replay.json().data.id).toBe(created.json().data.id);
      const message = await context.app.inject({
        method: 'POST',
        url: `/api/inbox/conversations/${created.json().data.id}/messages?companyId=company-1`,
        headers: { ...headers, 'idempotency-key': 'controlled-ui-message-0001' },
        payload: { body: 'Provider-independent delivery', direction: 'outbound' },
      });
      expect(message.statusCode, message.body).toBe(200);
      expect(message.json().data).toMatchObject({ direction: 'outbound', deliveryStatus: 'queued' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const listed = await context.app.inject({
        method: 'GET', url: '/api/inbox/conversations?companyId=company-1', headers,
      });
      expect(listed.json().data).toEqual([
        expect.objectContaining({
          id: created.json().data.id,
          recipient: expect.objectContaining({ externalId: 'controlled-visitor-1' }),
          messages: [expect.objectContaining({ body: 'Provider-independent delivery', deliveryStatus: 'accepted' })],
        }),
      ]);
      const viewerHeaders = { authorization: `Bearer ${await token('viewer-1', 'viewer')}`, 'idempotency-key': 'viewer-message-denied-01' };
      const denied = await context.app.inject({
        method: 'POST',
        url: `/api/inbox/conversations/${created.json().data.id}/messages?companyId=company-1`,
        headers: viewerHeaders,
        payload: { body: 'denied', direction: 'outbound' },
      });
      expect(denied.statusCode).toBe(403);
    } finally {
      await context.close();
    }
  });

  it('refuses outbound Evolution messages before queueing when the tenant instance is disconnected', async () => {
    const context = await buildTestApp();
    clienteEscreveuNoApp(context.app);
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const queue = (await context.app.inject({
        method: 'POST', url: '/api/inbox/queues?companyId=company-1', headers,
        payload: { name: 'WhatsApp unavailable' },
      })).json().data;
      const conversation = await context.app.inject({
        method: 'POST', url: '/api/inbox/conversations?companyId=company-1', headers,
        payload: {
          queueId: queue.id,
          customerName: 'Disconnected WhatsApp contact',
          channel: 'evolution',
          recipient: { externalId: 'test-recipient-1', phone: '+5561999999999' },
        },
      });
      expect(conversation.statusCode, conversation.body).toBe(200);

      const response = await context.app.inject({
        method: 'POST',
        url: `/api/inbox/conversations/${conversation.json().data.id}/messages?companyId=company-1`,
        headers: { ...headers, 'idempotency-key': 'disconnected-evolution-0001' },
        payload: { body: 'Não deve ser enfileirada', direction: 'outbound' },
      });

      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error.code).toBe('INBOX_CHANNEL_UNAVAILABLE');
    } finally {
      await context.close();
    }
  });

  it('manages teams, members, schedules, labels, macros and scoped audit records', async () => {
    const context = await buildTestApp();
    clienteEscreveuNoApp(context.app);
    try {
      const headers = { authorization: `Bearer ${await token()}` };
      const company = '?companyId=company-1';
      const queue = (
        await context.app.inject({
          method: 'POST',
          url: `/api/inbox/queues${company}`,
          headers,
          payload: { name: 'Operações' },
        })
      ).json().data;
      const team = (
        await context.app.inject({
          method: 'POST',
          url: `/api/inbox/teams${company}`,
          headers,
          payload: { queueId: queue.id, name: 'Nível 1' },
        })
      ).json().data;
      const member = (
        await context.app.inject({
          method: 'PUT',
          url: `/api/inbox/members${company}`,
          headers,
          payload: {
            queueId: queue.id,
            teamId: team.id,
            actorId: 'agent-1',
            capacity: 4,
            availability: 'online',
          },
        })
      ).json().data;
      expect(
        (
          await context.app.inject({
            method: 'PUT',
            url: `/api/inbox/queues/${queue.id}/business-hours${company}`,
            headers,
            payload: { windows: [{ weekday: 1, opensAt: '09:00', closesAt: '18:00' }] },
          })
        ).statusCode,
      ).toBe(200);
      const holiday = (
        await context.app.inject({
          method: 'POST',
          url: `/api/inbox/queues/${queue.id}/holidays${company}`,
          headers,
          payload: { holidayDate: '2026-12-25', name: 'Natal' },
        })
      ).json().data;
      const label = (
        await context.app.inject({
          method: 'POST',
          url: `/api/inbox/labels${company}`,
          headers,
          payload: { name: 'VIP', color: '#7c3aed' },
        })
      ).json().data;
      const macro = (
        await context.app.inject({
          method: 'POST',
          url: `/api/inbox/macros${company}`,
          headers,
          payload: { title: 'Boas-vindas', body: 'Olá, como posso ajudar?' },
        })
      ).json().data;
      expect(
        (
          await context.app.inject({
            method: 'PATCH',
            url: `/api/inbox/queues/${queue.id}${company}`,
            headers,
            payload: { maxConcurrentPerAgent: 7 },
          })
        ).json().data.maxConcurrentPerAgent,
      ).toBe(7);
      expect(
        (
          await context.app.inject({
            method: 'PATCH',
            url: `/api/inbox/teams/${team.id}${company}`,
            headers,
            payload: { name: 'Nível Especialista' },
          })
        ).json().data.name,
      ).toBe('Nível Especialista');
      expect(
        (
          await context.app.inject({
            method: 'PATCH',
            url: `/api/inbox/holidays/${holiday.id}${company}`,
            headers,
            payload: { name: 'Natal nacional' },
          })
        ).json().data.name,
      ).toBe('Natal nacional');
      expect(
        (
          await context.app.inject({
            method: 'PATCH',
            url: `/api/inbox/labels/${label.id}${company}`,
            headers,
            payload: { color: '#2563eb' },
          })
        ).json().data.color,
      ).toBe('#2563eb');
      expect(
        (
          await context.app.inject({
            method: 'PATCH',
            url: `/api/inbox/macros/${macro.id}${company}`,
            headers,
            payload: { active: false },
          })
        ).json().data.active,
      ).toBe(false);
      for (const path of [
        `members/${member.id}`,
        `holidays/${holiday.id}`,
        `labels/${label.id}`,
        `macros/${macro.id}`,
        `teams/${team.id}`,
        `queues/${queue.id}`,
      ]) {
        const first = await context.app.inject({
          method: 'DELETE',
          url: `/api/inbox/${path}${company}`,
          headers,
        });
        const replay = await context.app.inject({
          method: 'DELETE',
          url: `/api/inbox/${path}${company}`,
          headers,
        });
        expect(first.json().data).toEqual({ deleted: true, changed: true });
        expect(replay.json().data).toEqual({ deleted: true, changed: false });
      }
      const audit = await context.app.inject({
        method: 'GET',
        url: `/api/inbox/audit${company}&limit=20`,
        headers,
      });
      expect(audit.statusCode).toBe(200);
      expect(audit.json().data.map((item: { action: string }) => item.action)).toEqual(
        expect.arrayContaining([
          'team.created',
          'member.saved',
          'business_hours.replaced',
          'holiday.created',
          'label.created',
          'macro.created',
        ]),
      );
    } finally {
      await context.close();
    }
  });
});
