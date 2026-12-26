import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
// F0-G2 (DEC-65): a Sofia só responde pelo canal de empresa com licença válida.
import { cobrancaComPlano } from './helpers/entitlements.js';
import type { InMemoryProviderWebhookEvidenceRecorder } from '../api/src/security/provider-webhook-evidence/index.js';
import { sanitizeAsyncDispatchError } from '../api/src/routes/sofia/public-sofia.handlers.js';

const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';

async function createScopedPublicKey(
  app: Awaited<ReturnType<typeof buildTestApp>>['app'],
  tenantId: string,
  companyId: string,
) {
  return app.developerApiKeys.create({
    tenantId,
    companyId,
    actorId: 'manager-1',
    requestId: `create-key-${companyId}`,
    name: `Public API ${companyId}`,
    environment: 'sandbox',
    permissions: ['sofia:message'],
    ipAllowlist: [],
  });
}

const routeBase = {
  displayName: 'DZ23 Test Channel',
  tenantId: 'tenant_1',
  companyId: 'company-1',
  project: 'dz23',
  qdrantCollection: 'dz23_tenant_1_sofia',
  autoReplyEnabled: true,
  status: 'active' as const,
  createdAt: '2026-07-05T00:00:00.000Z',
  updatedAt: '2026-07-05T00:00:00.000Z',
};

const routes = [
  {
    ...routeBase,
    id: 'route-public-api',
    provider: 'public_api' as const,
    channelKey: 'public-channel',
  },
  {
    ...routeBase,
    id: 'route-evolution',
    provider: 'evolution' as const,
    channelKey: 'evolution-main',
  },
];

describe('Public Sofia multi-channel endpoints', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requires authentication for web chat; the mobile app channel no longer exists (F0-B7)', async () => {
    const context = await buildTestApp();

    const web = await context.app.inject({
      method: 'POST',
      url: '/api/sofia/chat',
      payload: { type: 'text', text: 'Oi Sofia' },
    });
    const app = await context.app.inject({
      method: 'POST',
      url: '/api/sofia/app/message',
      payload: { type: 'text', text: 'Oi Sofia' },
    });

    expect(web.statusCode).toBe(401);
    // F0-B7: o app mobile saiu do produto; a rota do canal mobile_app não existe mais.
    expect(app.statusCode).toBe(404);
    await context.close();
  });

  it('processes public API messages through the shared Sofia brain with a channel API key', async () => {
    const context = await buildTestApp({}, { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes } });
    const key = await createScopedPublicKey(context.app, routeBase.tenantId, routeBase.companyId);

    const unauthorized = await context.app.inject({
      method: 'POST',
      url: '/api/sofia/message',
      headers: { 'x-sofia-api-key': 'wrong-public-key' },
      payload: {
        channelKey: 'public-channel',
        contactId: 'contact-1',
        type: 'text',
        text: 'Quero conhecer a DZ23',
      },
    });
    const accepted = await context.app.inject({
      method: 'POST',
      url: '/api/sofia/message',
      headers: { 'x-sofia-api-key': key.oneTimeToken },
      payload: {
        channelKey: 'public-channel',
        contactId: 'contact-1',
        contactName: 'Cliente API',
        messageId: 'public-message-1',
        type: 'text',
        text: 'Quero conhecer a DZ23',
      },
    });
    const body = accepted.json();

    expect(unauthorized.statusCode).toBe(401);
    expect(accepted.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        channelProvider: 'public_api',
        dispatchedMessages: 1,
        replies: [expect.objectContaining({
          delivery: expect.objectContaining({ status: 'skipped', reasonCode: 'SOFIA_CHANNEL_INLINE_RESPONSE' }),
        })],
      },
    });
    await context.close();
  });

  it('rejects a company A API key when it targets company B channelKey', async () => {
    const companyARoute = {
      ...routeBase,
      id: 'route-public-api-company-a',
      provider: 'public_api' as const,
      channelKey: 'public-channel-company-a',
    };
    const companyBRoute = {
      ...routeBase,
      id: 'route-public-api-company-b',
      tenantId: 'tenant_2',
      companyId: 'company-2',
      channelKey: 'public-channel-company-b',
      qdrantCollection: 'dz23_tenant_2_sofia',
    };
    const context = await buildTestApp({}, { sofiaOrchestratorFallbackData: { routes: [companyARoute, companyBRoute] } });
    const companyAKey = await createScopedPublicKey(context.app, companyARoute.tenantId, companyARoute.companyId);

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/sofia/message',
      headers: { 'x-sofia-api-key': companyAKey.oneTimeToken },
      payload: {
        channelKey: companyBRoute.channelKey,
        contactId: 'contact-cross-tenant-attempt',
        messageId: 'cross-tenant-attempt-1',
        type: 'text',
        text: 'Mensagem que nao pode alcançar a empresa B',
      },
    });

    expect(response.statusCode).toBe(403);
    await context.close();
  });

  it('validates Evolution webhook secrets and normalizes Evolution instance routing', async () => {
    const context = await buildTestApp(
      {
        EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
      },
      { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes } },
    );
    const payload = {
      instance: 'evolution-main',
      data: {
        key: { remoteJid: '5561981003000@s.whatsapp.net', id: 'evolution-message-1' },
        pushName: 'Cliente Evolution',
        message: { conversation: 'Oi pelo Evolution' },
      },
    };

    const rejected = await context.app.inject({
      method: 'POST',
      url: '/api/webhooks/evolution/whatsapp',
      headers: { 'x-dz23-webhook-secret': 'wrong-secret' },
      payload,
    });
    const accepted = await context.app.inject({
      method: 'POST',
      url: '/api/webhooks/evolution/whatsapp',
      headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
      payload,
    });

    expect(rejected.statusCode).toBe(401);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      success: true,
      data: {
        channelProvider: 'evolution',
        status: 'queued',
        dispatchedMessages: 1,
      },
    });
    expect((context.app.providerWebhookEvidence as InMemoryProviderWebhookEvidenceRecorder).records).toEqual([
      expect.objectContaining({
        scope: 'evolution',
        credentialKey: 'EVOLUTION_WEBHOOK_SECRET',
        credentialSource: 'runtime_env',
        authenticationMethod: 'shared_secret_header',
      }),
    ]);
    await context.close();
  });

  it('accepts Evolution uppercase message upsert events from provider configuration', async () => {
    const context = await buildTestApp(
      {
        EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
      },
      { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes } },
    );

    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
        payload: {
          event: 'MESSAGES_UPSERT',
          instance: 'evolution-main',
          data: {
            key: { remoteJid: '5561981003000@s.whatsapp.net', id: 'evolution-uppercase-upsert-1' },
            pushName: 'Cliente Evolution',
            message: { conversation: 'Oi pelo Evolution uppercase' },
          },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        success: true,
        data: {
          channelProvider: 'evolution',
          status: 'queued',
          dispatchedMessages: 1,
        },
      });
    } finally {
      await context.close();
    }
  });

  it('accepts Evolution webhook auth through custom headers and API key header', async () => {
    const secret = 'placeholder-evolution-webhook-secret-at-least-32-chars';
    const context = await buildTestApp(
      {
        EVOLUTION_WEBHOOK_SECRET: secret,
      },
      { sofiaOrchestratorFallbackData: { routes: [] } },
    );
    const payload = {
      instance: 'evolution-main',
      data: {
        key: { remoteJid: '5561981003000@s.whatsapp.net', id: 'evolution-auth-header-1' },
        pushName: 'Cliente Evolution',
        message: { conversation: 'Oi Sofia' },
      },
    };

    try {
      const acceptedHeaders = [
        { 'x-evolution-webhook-secret': secret },
        { 'x-webhook-secret': secret },
        { apikey: secret },
      ];

      for (const headers of acceptedHeaders) {
        const response = await context.app.inject({
          method: 'POST',
          url: '/api/webhooks/evolution/whatsapp',
          headers,
          payload,
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          success: true,
          data: {
            channelProvider: 'evolution',
            status: 'skipped',
            reasonCode: 'SOFIA_EVOLUTION_ROUTE_NOT_FOUND',
          },
        });
      }

      const rejected = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { apikey: 'wrong-evolution-webhook-secret' },
        payload,
      });

      expect(rejected.statusCode).toBe(401);
      expect(JSON.stringify(rejected.json())).not.toContain(secret);
    } finally {
      await context.close();
    }
  });

  it('skips Evolution messages when channel_routing has no active tenant route', async () => {
    const context = await buildTestApp(
      {
        EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
      },
      { sofiaOrchestratorFallbackData: { routes: [] } },
    );

    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
        payload: {
          instance: 'evolution-main',
          data: {
            key: { remoteJid: '5561981003000@s.whatsapp.net', id: 'evolution-route-missing-1' },
            pushName: 'Cliente Evolution',
            message: { conversation: 'Oi Sofia' },
          },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        success: true,
        data: {
          channelProvider: 'evolution',
          status: 'skipped',
          dispatchedMessages: 0,
          reasonCode: 'SOFIA_EVOLUTION_ROUTE_NOT_FOUND',
        },
      });
    } finally {
      await context.close();
    }
  });

  it('dispatches authenticated Evolution text through the native Sofia brain and sends the outbound reply', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => (
      new Response(JSON.stringify({ key: { id: 'evolution-reply-1' } }), { status: 200 })
    ));
    vi.stubGlobal('fetch', fetchMock);
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
        EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
        EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
        EVOLUTION_URL: 'http://evolution.test',
      },
      { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes } },
    );
    const logInfo = vi.spyOn(context.app.log, 'info');

    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
        payload: {
          instance: 'evolution-main',
          data: {
            key: { remoteJid: '5561981003000@s.whatsapp.net', id: 'evolution-message-dispatch-1' },
            pushName: 'Cliente Evolution',
            message: { conversation: 'Quero conhecer os planos da DZ23 para minha empresa' },
          },
        },
      });

      expect(response.statusCode).toBe(200);
      await waitForFetchCall(fetchMock, (input) => String(input) === 'http://evolution.test/message/sendText/evolution-main');
      await waitForAsyncDispatch();
      const inboundLog = await context.app.inject({
        method: 'POST',
        url: '/api/internal/sofia/log',
        headers: { 'x-internal-service-token': internalServiceToken },
        payload: {
          tenantId: routeBase.tenantId,
          companyId: routeBase.companyId,
          project: routeBase.project,
          contactWaId: '5561981003000@s.whatsapp.net',
          direction: 'in',
          messageId: 'evolution-message-dispatch-1',
          messageType: 'text',
          provider: 'evolution',
          status: 'received',
          checkOnly: true,
        },
      });

      expect(inboundLog.statusCode).toBe(200);
      expect(inboundLog.json()).toMatchObject({ success: true, data: { duplicate: true } });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://evolution.test/message/sendText/evolution-main',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"number":"5561981003000"'),
        }),
      );
      expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain('DZ23');
      const completionLog = logInfo.mock.calls.find(([fields]) => (
        typeof fields === 'object'
          && fields !== null
          && 'code' in fields
          && fields.code === 'SOFIA_ASYNC_CHANNEL_DISPATCH_COMPLETED'
      ));
      expect(completionLog?.[0]).toMatchObject({
        provider: 'evolution',
        status: 'queued',
        dispatchedMessages: 1,
        latencyMs: expect.any(Number),
      });
      expect(JSON.stringify(completionLog?.[0])).not.toContain('5561981003000');
      expect(JSON.stringify(completionLog?.[0])).not.toContain('placeholder-evolution-webhook-secret');
    } finally {
      await context.close();
    }
  });

  it('uses a sendable Evolution sender JID when the provider remoteJid is lid-only', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => (
      new Response(JSON.stringify({ key: { id: 'evolution-lid-reply-1' } }), { status: 200 })
    ));
    vi.stubGlobal('fetch', fetchMock);
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
        EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
        EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
        EVOLUTION_URL: 'http://evolution.test',
      },
      { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes } },
    );

    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
        payload: {
          event: 'MESSAGES_UPSERT',
          instance: 'evolution-main',
          data: {
            key: {
              remoteJid: '1234567890@lid',
              remoteJidAlt: '5561981003000@s.whatsapp.net',
              id: 'evolution-lid-inbound-1',
            },
            senderPn: '5561981003000@s.whatsapp.net',
            pushName: 'Cliente Evolution',
            message: { conversation: 'Oi Sofia, preciso de ajuda com a DZ23' },
          },
        },
      });

      expect(response.statusCode).toBe(200);
      await waitForFetchCall(fetchMock, (input) => String(input) === 'http://evolution.test/message/sendText/evolution-main');
      expect(fetchMock).toHaveBeenCalledWith(
        'http://evolution.test/message/sendText/evolution-main',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"number":"5561981003000"'),
        }),
      );

      const inboundLog = await context.app.inject({
        method: 'POST',
        url: '/api/internal/sofia/log',
        headers: { 'x-internal-service-token': internalServiceToken },
        payload: {
          tenantId: routeBase.tenantId,
          companyId: routeBase.companyId,
          project: routeBase.project,
          contactWaId: '5561981003000@s.whatsapp.net',
          direction: 'in',
          messageId: 'evolution-lid-inbound-1',
          messageType: 'text',
          provider: 'evolution',
          status: 'received',
          checkOnly: true,
        },
      });

      expect(inboundLog.statusCode).toBe(200);
      expect(inboundLog.json()).toMatchObject({ success: true, data: { duplicate: true } });
    } finally {
      await context.close();
    }
  });

  it('deduplicates repeated uppercase Evolution message upserts by provider message id', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => (
      new Response(JSON.stringify({ key: { id: 'evolution-reply-uppercase-1' } }), { status: 200 })
    ));
    vi.stubGlobal('fetch', fetchMock);
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
        EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
        EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
        EVOLUTION_URL: 'http://evolution.test',
      },
      { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes } },
    );
    const payload = {
      event: 'MESSAGES_UPSERT',
      instance: 'evolution-main',
      data: {
        key: { remoteJid: '5561981003000@s.whatsapp.net', id: 'evolution-uppercase-dedupe-1' },
        pushName: 'Cliente Evolution',
        message: { conversation: 'Quero falar com a Sofia pelo Evolution' },
      },
    };

    try {
      const first = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
        payload,
      });
      const second = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
        payload,
      });

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(first.json()).toMatchObject({ data: { status: 'queued', dispatchedMessages: 1 } });
      expect(second.json()).toMatchObject({
        data: {
          status: 'skipped',
          dispatchedMessages: 0,
          duplicateMessages: 1,
          reasonCode: 'SOFIA_CHANNEL_DUPLICATE_IGNORED',
        },
      });

      await waitForFetchCall(fetchMock, (input) => String(input) === 'http://evolution.test/message/sendText/evolution-main');
      await waitForAsyncDispatch();
      expect(fetchMock.mock.calls.filter(([input]) => String(input) === 'http://evolution.test/message/sendText/evolution-main')).toHaveLength(1);

      const inboundLog = await context.app.inject({
        method: 'POST',
        url: '/api/internal/sofia/log',
        headers: { 'x-internal-service-token': internalServiceToken },
        payload: {
          tenantId: routeBase.tenantId,
          companyId: routeBase.companyId,
          project: routeBase.project,
          contactWaId: '5561981003000@s.whatsapp.net',
          direction: 'in',
          messageId: 'evolution-uppercase-dedupe-1',
          messageType: 'text',
          provider: 'evolution',
          status: 'received',
          checkOnly: true,
        },
      });

      expect(inboundLog.statusCode).toBe(200);
      expect(inboundLog.json()).toMatchObject({ success: true, data: { duplicate: true } });
    } finally {
      await context.close();
    }
  });

  it('ignores Evolution messages sent by the connected account to avoid self-reply loops', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => (
      new Response(JSON.stringify({ key: { id: 'unexpected-reply' } }), { status: 200 })
    ));
    vi.stubGlobal('fetch', fetchMock);
    const context = await buildTestApp(
      {
        EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
        EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
        EVOLUTION_URL: 'http://evolution.test',
      },
      { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes } },
    );

    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
        payload: {
          instance: 'evolution-main',
          data: {
            key: {
              remoteJid: '5561981003000@s.whatsapp.net',
              id: 'evolution-from-me-echo-1',
              fromMe: 'true',
            },
            pushName: 'DZ23',
            message: { conversation: 'Mensagem enviada pela propria instancia' },
          },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        success: true,
        data: {
          channelProvider: 'evolution',
          status: 'skipped',
          dispatchedMessages: 0,
          reasonCode: 'SOFIA_EVOLUTION_FROM_ME_IGNORED',
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it('ignores Evolution message update echoes emitted after outbound delivery', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => (
      new Response(JSON.stringify({ key: { id: 'unexpected-update-reply' } }), { status: 200 })
    ));
    vi.stubGlobal('fetch', fetchMock);
    const context = await buildTestApp(
      {
        EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
        EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
        EVOLUTION_URL: 'http://evolution.test',
      },
      { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes } },
    );

    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
        payload: {
          event: 'messages.update',
          instance: 'evolution-main',
          data: [
            {
              key: {
                remoteJid: '5561981003000@lid',
                id: 'evolution-update-echo-1',
                fromMe: true,
              },
              message: { conversation: 'Status de mensagem enviada' },
            },
          ],
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        success: true,
        data: {
          channelProvider: 'evolution',
          status: 'skipped',
          dispatchedMessages: 0,
          reasonCode: 'SOFIA_EVOLUTION_FROM_ME_IGNORED',
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it('ignores authenticated Evolution non-message events without retry-inducing errors', async () => {
    const context = await buildTestApp(
      {
        EVOLUTION_WEBHOOK_SECRET: 'placeholder-evolution-webhook-secret-at-least-32-chars',
        EVOLUTION_INSTANCE_DEFAULT: 'evolution-main',
      },
      { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes } },
    );

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/webhooks/evolution/whatsapp',
      headers: { 'x-dz23-webhook-secret': 'placeholder-evolution-webhook-secret-at-least-32-chars' },
      payload: {
        event: 'connection.update',
        instance: 'evolution-main',
        data: { state: 'connecting' },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        channelProvider: 'evolution',
        status: 'skipped',
        dispatchedMessages: 0,
        reasonCode: 'SOFIA_EVOLUTION_EVENT_IGNORED',
      },
    });
    await context.close();
  });

  it('redacts secrets from public channel async dispatch errors before logging', () => {
    const error = new Error('dispatch failed secret=evolution-secret Bearer token.value api_key=raw-key');
    Object.assign(error, { code: 'SOFIA_EVOLUTION_DISPATCH_FAILED' });

    const sanitized = sanitizeAsyncDispatchError(error);
    const serialized = JSON.stringify(sanitized);

    expect(sanitized).toMatchObject({
      name: 'Error',
      code: 'SOFIA_EVOLUTION_DISPATCH_FAILED',
      message: expect.stringContaining('secret=[redacted]'),
    });
    expect(serialized).not.toContain('evolution-secret');
    expect(serialized).not.toContain('token.value');
    expect(serialized).not.toContain('raw-key');
  });

  it('keeps the Meta Instagram and Messenger webhooks out of the v1 (F0-B6, DEC-44)', async () => {
    const { app, close } = await buildTestApp({
      META_VERIFY_TOKEN: 'placeholder-meta-verify-token',
      META_APP_SECRET: 'placeholder-meta-app-secret-at-least-32-chars',
    });

    try {
      for (const provider of [['insta', 'gram'].join(''), ['messen', 'ger'].join('')]) {
        const handshake = await app.inject(`/api/webhooks/meta/${provider}?hub.mode=subscribe&hub.verify_token=placeholder-meta-verify-token&hub.challenge=c`);
        const post = await app.inject({ method: 'POST', url: `/api/webhooks/meta/${provider}`, payload: { object: provider, entry: [] } });
        expect(handshake.statusCode).toBe(404);
        expect(post.statusCode).toBe(404);
      }
    } finally {
      await close();
    }
  });

  it('rejects oversized Meta WhatsApp webhook bodies before buffering them', async () => {
    const { app, close } = await buildTestApp({
      META_VERIFY_TOKEN: 'placeholder-meta-verify-token',
      META_APP_SECRET: 'placeholder-meta-app-secret-at-least-32-chars',
    });
    const payload = `{"entry":"${'x'.repeat(1024 * 1024)}"}`;

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/meta/whatsapp',
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(response.statusCode).toBe(413);
      expect(response.json()).toMatchObject({
        success: false,
        error: { code: 'WEBHOOK_PAYLOAD_TOO_LARGE' },
      });
    } finally {
      await close();
    }
  });
});

async function waitForFetchCall(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>, predicate: (input: unknown) => boolean): Promise<void> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (fetchMock.mock.calls.some(([input]) => predicate(input))) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForAsyncDispatch(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
}

