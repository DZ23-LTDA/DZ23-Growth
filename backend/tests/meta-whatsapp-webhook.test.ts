import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
// F0-G2 (DEC-65): a Sofia só responde pelo canal de empresa com licença válida.
import { cobrancaComPlano } from './helpers/entitlements.js';
import { sanitizeAsyncDispatchError } from '../api/src/routes/webhooks/meta-whatsapp.handlers.js';
import type { InMemoryProviderWebhookEvidenceRecorder } from '../api/src/security/provider-webhook-evidence/index.js';
import { LoggerWhatsAppAuditRecorder } from '../api/src/whatsapp/index.js';

const verifyToken = 'verify-token-for-meta-webhook';
const appSecret = 'meta-app-secret-for-tests';
const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';

const messagePayload = {
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'waba_1',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: {
              phone_number_id: 'phone-number-id',
            },
            messages: [
              {
                from: '5511999999999',
                id: 'wamid.test-message',
                timestamp: '1720000000',
                text: { body: 'Oi Sofia' },
                type: 'text',
              },
            ],
          },
        },
      ],
    },
  ],
};

const metaRoute = {
  id: 'route-meta-official',
  provider: 'meta_whatsapp' as const,
  channelKey: 'phone-number-id',
  displayName: 'DZ23 Oficial',
  tenantId: 'tenant_1',
  companyId: 'company-1',
  project: 'dz23',
  qdrantCollection: 'dz23_tenant_1_sofia',
  autoReplyEnabled: true,
  status: 'active' as const,
  createdAt: '2026-07-05T00:00:00.000Z',
  updatedAt: '2026-07-05T00:00:00.000Z',
};

describe('Meta WhatsApp Cloud API webhook', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts a valid Meta webhook handshake and returns the challenge as text', async () => {
    const { app, close } = await buildTestApp({
      WHATSAPP_VERIFY_TOKEN: verifyToken,
      WHATSAPP_APP_SECRET: '',
    });

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/api/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=challenge-123`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/plain');
      expect(response.body).toBe('challenge-123');
      expect(evidenceFor(app)).toEqual([
        expect.objectContaining({
          scope: 'meta-whatsapp',
          credentialKey: 'WHATSAPP_VERIFY_TOKEN',
          credentialSource: 'runtime_env',
          authenticationMethod: 'challenge_token',
        }),
      ]);
    } finally {
      await close();
    }
  });

  it('rejects a Meta webhook handshake with an invalid verify token', async () => {
    const { app, close } = await buildTestApp({
      WHATSAPP_VERIFY_TOKEN: verifyToken,
      WHATSAPP_APP_SECRET: '',
    });

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=challenge-123',
      });
      const body = response.json();

      expect(response.statusCode).toBe(403);
      expect(body.success).toBe(false);
      expect(body.code).toBe('WHATSAPP_WEBHOOK_VERIFICATION_FAILED');
      expect(evidenceFor(app)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it('uses the owning company vault for handshake and rejects a different phone channel', async () => {
    const phoneNumberId = 'phone-company-a';
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => String(input).includes('/phone_numbers')
      ? Response.json({ data: [{ id: phoneNumberId }] })
      : Response.json({ id: phoneNumberId, verified_name: 'Company A', display_phone_number: '+55 11 98765-4321' })));
    const { app, close } = await buildTestApp();
    const credentials = {
      accessToken: 'meta-company-a-access-token', phoneNumberId, wabaId: 'waba-company-a',
      verifyToken: 'meta-company-a-verify-token', appSecret: 'meta-company-a-app-secret',
    };

    try {
      const connection = await app.integrationConnections.saveCredentialSet({
        tenantId: 'tenant_1', companyId: 'company-1', actorId: 'tenant_owner-1',
      }, 'meta_whatsapp', { credentials });
      const handshake = await app.inject({
        method: 'GET',
        url: `${connection.webhookPath}?hub.mode=subscribe&hub.verify_token=${credentials.verifyToken}&hub.challenge=managed-challenge`,
      });
      expect(handshake.statusCode).toBe(200);
      expect(handshake.body).toBe('managed-challenge');

      const crossScopePayload = structuredClone(messagePayload);
      crossScopePayload.entry[0]!.changes[0]!.value.metadata.phone_number_id = 'phone-company-b';
      const rawBody = JSON.stringify(crossScopePayload);
      const signature = `sha256=${createHmac('sha256', credentials.appSecret).update(rawBody).digest('hex')}`;
      const response = await app.inject({
        method: 'POST', url: connection.webhookPath!, payload: rawBody,
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.dispatch).toEqual({ queued: 0, skipped: 1, failed: 0 });
    } finally {
      await close();
    }
  });

  it('accepts a message POST and routes it into the Sofia pipeline when signatures are not configured', async () => {
    const { app, close } = await buildTestApp({
      WHATSAPP_VERIFY_TOKEN: verifyToken,
      WHATSAPP_APP_SECRET: '',
    }, {
      billing: cobrancaComPlano(),
      sofiaOrchestratorFallbackData: { routes: [metaRoute] },
    });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/meta/whatsapp',
        payload: withMetaText('Quero conhecer os planos da DZ23 para minha empresa'),
      });
      const body = response.json();

      expect(response.statusCode).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data).toMatchObject({
        received: true,
        events: 1,
        messages: 1,
        dispatch: {
          queued: 1,
          skipped: 0,
          failed: 0,
        },
      });
    } finally {
      await close();
    }
  });

  it('fails closed in production when webhook signature verification is not configured', async () => {
    const { app, close } = await buildTestApp({
      NODE_ENV: 'production',
      WHATSAPP_VERIFY_TOKEN: verifyToken,
      WHATSAPP_APP_SECRET: '',
      META_APP_SECRET: '',
    });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/meta/whatsapp',
        payload: messagePayload,
      });
      const body = response.json();

      expect(response.statusCode).toBe(503);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('WHATSAPP_WEBHOOK_SIGNATURE_NOT_CONFIGURED');
    } finally {
      await close();
    }
  });

  it('rejects a message POST with an invalid X-Hub-Signature-256 signature', async () => {
    const { app, close } = await buildTestApp({
      WHATSAPP_VERIFY_TOKEN: verifyToken,
      WHATSAPP_APP_SECRET: appSecret,
    });
    const rawBody = JSON.stringify(messagePayload);

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/meta/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
        },
        payload: rawBody,
      });
      const body = response.json();

      expect(response.statusCode).toBe(401);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('WHATSAPP_WEBHOOK_SIGNATURE_INVALID');
      expect(evidenceFor(app)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it('accepts a message POST with a valid X-Hub-Signature-256 signature', async () => {
    const { app, close } = await buildTestApp({
      WHATSAPP_VERIFY_TOKEN: verifyToken,
      WHATSAPP_APP_SECRET: appSecret,
    }, {
      billing: cobrancaComPlano(),
      sofiaOrchestratorFallbackData: { routes: [metaRoute] },
    });
    const rawBody = JSON.stringify(messagePayload);
    const signature = createMetaSignature(rawBody, appSecret);

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/meta/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signature,
        },
        payload: rawBody,
      });
      const body = response.json();

      expect(response.statusCode).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data.messages).toBe(1);
      expect(body.data.dispatch).toMatchObject({
        queued: 1,
        skipped: 0,
        failed: 0,
      });
      expect(evidenceFor(app)).toEqual([
        expect.objectContaining({
          scope: 'meta-whatsapp',
          credentialKey: 'WHATSAPP_APP_SECRET',
          credentialSource: 'runtime_env',
          authenticationMethod: 'hmac_sha256',
        }),
      ]);
    } finally {
      await close();
    }
  });

  it('skips inbound Meta messages when channel_routing has no active tenant route', async () => {
    const { app, close } = await buildTestApp({
      WHATSAPP_VERIFY_TOKEN: verifyToken,
      WHATSAPP_APP_SECRET: '',
    }, {
      sofiaOrchestratorFallbackData: { routes: [] },
    });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/meta/whatsapp',
        payload: messagePayload,
      });
      const body = response.json();

      expect(response.statusCode).toBe(200);
      expect(body.data).toMatchObject({
        received: true,
        events: 1,
        messages: 1,
        dispatch: {
          queued: 0,
          skipped: 1,
          failed: 0,
        },
      });
    } finally {
      await close();
    }
  });

  it('dispatches inbound Meta text to the native Sofia brain and sends the outbound reply', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.protocol === 'https:' && url.hostname === 'graph.facebook.com') {
        return new Response(JSON.stringify({ messages: [{ id: 'wamid.sofia.reply' }] }), { status: 200 });
      }

      return new Response(JSON.stringify({}), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { app, close } = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
      WHATSAPP_VERIFY_TOKEN: verifyToken,
      WHATSAPP_APP_SECRET: '',
      WHATSAPP_ACCESS_TOKEN: 'placeholder-meta-access-token',
      WHATSAPP_PHONE_NUMBER_ID: 'phone-number-id',
    }, {
      billing: cobrancaComPlano(),
      sofiaOrchestratorFallbackData: { routes: [metaRoute] },
    });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/meta/whatsapp',
        payload: messagePayload,
      });

      expect(response.statusCode).toBe(200);
      await waitForFetchCall(fetchMock, (input) => String(input).includes('/phone-number-id/messages'));
      const inboundLog = await app.inject({
        method: 'POST',
        url: '/api/internal/sofia/log',
        headers: { 'x-internal-service-token': internalServiceToken },
        payload: {
          tenantId: metaRoute.tenantId,
          companyId: metaRoute.companyId,
          project: metaRoute.project,
          contactWaId: '5511999999999',
          direction: 'in',
          messageId: 'wamid.test-message',
          messageType: 'text',
          provider: 'meta_whatsapp',
          status: 'received',
          checkOnly: true,
        },
      });

      expect(inboundLog.statusCode).toBe(200);
      expect(inboundLog.json()).toMatchObject({ success: true, data: { duplicate: true } });
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/phone-number-id/messages'),
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"type":"text"'),
        }),
      );
      expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain('DZ23');
    } finally {
      await close();
    }
  });

  it('records sanitized Meta dispatch latency in WhatsApp audit logs', async () => {
    const logger = { info: vi.fn() };
    const audit = new LoggerWhatsAppAuditRecorder(logger);

    await audit.record({
      action: 'message_dispatched',
      status: 'success',
      provider: 'meta_whatsapp',
      requestId: 'request-1',
      messageCount: 1,
      phoneNumberId: 'pho***-id',
      rawEventHash: 'a'.repeat(64),
      latencyMs: 123,
    });

    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({
      event: 'whatsapp_audit',
      action: 'message_dispatched',
      status: 'success',
      provider: 'meta_whatsapp',
      latencyMs: 123,
    }));
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('5511999999999');
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('placeholder-meta-access-token');
  });

  // F0-C4b item 5: o webhook gerenciado acha a conexão pelo id (antes de haver inquilino) só para
  // ler o segredo do app; a assinatura com ESSE segredo é validada antes de qualquer uso do inquilino
  // da linha (rota, inbox, despacho, evidência) — mesmo com WHATSAPP_APP_SECRET global vazio.
  it('validates the managed connection signature before using the connection tenant', async () => {
    const phoneNumberId = 'phone-company-a';
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => String(input).includes('/phone_numbers')
      ? Response.json({ data: [{ id: phoneNumberId }] })
      : Response.json({ id: phoneNumberId, verified_name: 'Company A', display_phone_number: '+55 11 98765-4321' })));
    const { app, close } = await buildTestApp({ WHATSAPP_APP_SECRET: '' });
    const credentials = {
      accessToken: 'meta-company-a-access-token', phoneNumberId, wabaId: 'waba-company-a',
      verifyToken: 'meta-company-a-verify-token', appSecret: 'meta-company-a-app-secret',
    };

    try {
      const connection = await app.integrationConnections.saveCredentialSet({
        tenantId: 'tenant_1', companyId: 'company-1', actorId: 'tenant_owner-1',
      }, 'meta_whatsapp', { credentials });
      const resolveRoute = vi.spyOn(app.sofiaOrchestrator, 'resolveRoute');
      const resolveRouteForScope = vi.spyOn(app.sofiaOrchestrator, 'resolveRouteForScope');
      const payload = structuredClone(messagePayload);
      payload.entry[0]!.changes[0]!.value.metadata.phone_number_id = phoneNumberId;
      const rawBody = JSON.stringify(payload);

      for (const headers of [
        { 'content-type': 'application/json' },
        { 'content-type': 'application/json', 'x-hub-signature-256': createMetaSignature(rawBody, 'outro-segredo-qualquer-1234') },
        { 'content-type': 'application/json', 'x-hub-signature-256': createMetaSignature(rawBody, appSecret) },
      ]) {
        const response = await app.inject({ method: 'POST', url: connection.webhookPath!, payload: rawBody, headers });
        expect(response.statusCode).toBe(401);
        expect(response.json().error.code).toBe('WHATSAPP_WEBHOOK_SIGNATURE_INVALID');
      }
      expect(resolveRoute).not.toHaveBeenCalled();
      expect(resolveRouteForScope).not.toHaveBeenCalled();
      expect(evidenceFor(app).filter((record) => record.authenticationMethod === 'hmac_sha256')).toEqual([]);

      const signed = await app.inject({
        method: 'POST', url: connection.webhookPath!, payload: rawBody,
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': createMetaSignature(rawBody, credentials.appSecret) },
      });
      expect(signed.statusCode).toBe(200);
      expect(evidenceFor(app)).toEqual(expect.arrayContaining([
        expect.objectContaining({ authenticationMethod: 'hmac_sha256', credentialSource: 'managed_connection' }),
      ]));
    } finally {
      await close();
    }
  });

  it('redacts secrets from async dispatch errors before logging', () => {
    const error = new Error('dispatch failed token=meta-secret Bearer abc.def.ghi password=super-secret');
    Object.assign(error, { code: 'META_FAILURE' });

    const sanitized = sanitizeAsyncDispatchError(error);
    const serialized = JSON.stringify(sanitized);

    expect(sanitized).toMatchObject({
      name: 'Error',
      code: 'META_FAILURE',
      message: expect.stringContaining('token=[redacted]'),
    });
    expect(serialized).not.toContain('meta-secret');
    expect(serialized).not.toContain('abc.def.ghi');
    expect(serialized).not.toContain('super-secret');
  });
});

function evidenceFor(app: Awaited<ReturnType<typeof buildTestApp>>['app']) {
  return (app.providerWebhookEvidence as InMemoryProviderWebhookEvidenceRecorder).records;
}

function createMetaSignature(rawBody: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

function withMetaText(text: string) {
  return {
    ...messagePayload,
    entry: messagePayload.entry.map((entry) => ({
      ...entry,
      changes: entry.changes.map((change) => ({
        ...change,
        value: {
          ...change.value,
          messages: change.value.messages.map((message) => ({
            ...message,
            id: 'wamid.test-message-auto-reply',
            text: { body: text },
          })),
        },
      })),
    })),
  };
}

async function waitForFetchCall(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>, predicate: (input: unknown) => boolean): Promise<void> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (fetchMock.mock.calls.some(([input]) => predicate(input))) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}
