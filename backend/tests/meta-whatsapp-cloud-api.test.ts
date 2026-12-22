import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import {
  MetaWhatsAppClient,
  MetaWhatsAppInboundPipeline,
  SofiaNativePipelineService,
  normalizeMetaWhatsAppWebhook,
  verifyMetaWhatsAppSignature,
} from '../api/src/whatsapp/index.js';
import { createSofiaEnterpriseService } from '../api/src/ai/sofia/index.js';
import { validEnv } from './helpers/env.js';

/**
 * Compara o host exato da URL, não uma substring: `includes('graph.facebook.com')` aceitaria
 * `https://graph.facebook.com.evil.example/` (CodeQL js/incomplete-url-substring-sanitization).
 */
function isGraphApiUrl(input: unknown): boolean {
  const raw = input instanceof Request ? input.url : String(input);
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.hostname === 'graph.facebook.com';
  } catch {
    return false;
  }
}

/**
 * F0-G2 (DEC-65): o caminho nativo só envia com rota de empresa e licença válida. Estes testes
 * de transporte usam uma decisão da Sofia com rota licenciada.
 */
function licensedEnterprise() {
  return {
    process: vi.fn(async () => ({
      action: 'reply' as const,
      replyText: 'Oi! Aqui é a Sofia da DZ23.',
      route: { id: 'route-meta', provider: 'meta_whatsapp', channelKey: '1167919029742128', tenantId: 'tenant_1', companyId: 'company-1', project: 'dz23', qdrantCollection: 'dz23', autoReplyEnabled: true, status: 'active', createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z' },
      intent: 'support' as const,
      confidence: 0.9,
      context: [],
      plan: [],
      auditStatus: 'answered' as const,
    })),
    recordOutbound: vi.fn(async () => undefined),
  } as never;
}
const licensed = { validateLicense: vi.fn(async () => ({ allowed: true })) } as never;

function signedHeader(rawBody: Buffer, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

function inboundMessagePayload(type: 'text' | 'audio' = 'text') {
  const message = type === 'text'
    ? {
        from: '5561981003000',
        id: 'wamid.text',
        timestamp: '1720000000',
        type: 'text',
        text: { body: 'Oi Sofia' },
      }
    : {
        from: '5561981003000',
        id: 'wamid.audio',
        timestamp: '1720000000',
        type: 'audio',
        audio: {
          id: 'media-audio-1',
          mime_type: 'audio/ogg',
          sha256: 'audio-sha',
          voice: true,
        },
      };

  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba-1',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: {
            display_phone_number: '556181003000',
            phone_number_id: '1167919029742128',
          },
          contacts: [{
            wa_id: '5561981003000',
            profile: { name: 'Cliente Teste' },
          }],
          messages: [message],
        },
      }],
    }],
  };
}

describe('Meta WhatsApp Cloud API', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends text messages through the Graph messages endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      messaging_product: 'whatsapp',
      contacts: [{ wa_id: '5561981003000' }],
      messages: [{ id: 'wamid.outbound' }],
    }), { status: 200 }));
    const client = new MetaWhatsAppClient({
      accessToken: 'test-token',
      phoneNumberId: '1167919029742128',
      apiVersion: 'v23.0',
      graphApiBaseUrl: 'https://graph.facebook.test',
      fetch: fetchMock,
    });

    await expect(client.sendTextMessage({ to: '+55 (61) 98100-3000', text: 'Oi' }))
      .resolves.toMatchObject({ messageId: 'wamid.outbound', providerStatus: 'accepted' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://graph.facebook.test/v23.0/1167919029742128/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ authorization: 'Bearer test-token' }),
        body: expect.stringContaining('"type":"text"'),
      }),
    );
  });

  it('sends approved template messages', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      messages: [{ id: 'wamid.template' }],
    }), { status: 200 }));
    const client = new MetaWhatsAppClient({
      accessToken: 'test-token',
      phoneNumberId: 'phone-1',
      fetch: fetchMock,
    });

    await expect(client.sendTemplateMessage({
      to: '5561981003000',
      name: 'hello_world',
      languageCode: 'pt_BR',
    })).resolves.toMatchObject({ messageId: 'wamid.template' });
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain('"type":"template"');
  });

  it('fails closed when outbound token is missing', async () => {
    const client = new MetaWhatsAppClient({
      phoneNumberId: 'phone-1',
      fetch: vi.fn<typeof fetch>(),
    });

    await expect(client.sendTextMessage({ to: '5561981003000', text: 'Oi' }))
      .rejects.toMatchObject({ code: 'WHATSAPP_ACCESS_TOKEN_REQUIRED' });
  });

  it('normalizes inbound text and audio messages without storing raw payload', () => {
    const textEvents = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload('text'))));
    const audioEvents = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload('audio'))));

    expect(textEvents[0]).toMatchObject({
      provider: 'meta_whatsapp',
      channelKey: '1167919029742128',
      phoneNumberId: '1167919029742128',
      messages: [expect.objectContaining({ type: 'text', text: 'Oi Sofia' })],
    });
    expect(audioEvents[0]).toMatchObject({
      messages: [expect.objectContaining({
        type: 'audio',
        media: expect.objectContaining({ id: 'media-audio-1', mimeType: 'audio/ogg', voice: true }),
      })],
    });
    expect(textEvents[0]?.rawEventHash).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('validates X-Hub-Signature-256 using the exact raw body', () => {
    const rawBody = Buffer.from(JSON.stringify(inboundMessagePayload()));

    expect(verifyMetaWhatsAppSignature(rawBody, signedHeader(rawBody, 'app-secret'), 'app-secret')).toBe(true);
    expect(verifyMetaWhatsAppSignature(rawBody, 'sha256=invalid', 'app-secret')).toBe(false);
  });

  it('answers inbound events through the native Sofia pipeline', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      messaging_product: 'whatsapp',
      contacts: [{ wa_id: '5561981003000' }],
      messages: [{ id: 'wamid.native.outbound' }],
    }), { status: 200 }));
    const pipeline = new MetaWhatsAppInboundPipeline(ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
    })), fetchMock, licensedEnterprise(), undefined, licensed);
    const event = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload())))[0]!;

    await expect(pipeline.dispatch(event)).resolves.toMatchObject({
      status: 'queued',
      dispatchedMessages: 1,
      provider: 'native',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // F7-A2: sem WHATSAPP_API_VERSION, vale a versão central (v27.0).
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://graph.facebook.com/v27.0/1167919029742128/messages');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual(expect.stringContaining('Sofia da DZ23'));
  });

  it('fails closed when Meta rejects without any fallback', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (isGraphApiUrl(url)) {
        return new Response(JSON.stringify({ error: { message: 'provider unavailable' } }), { status: 503 });
      }

      return new Response(JSON.stringify({ status: 'unexpected-fallback' }), { status: 200 });
    });
    const pipeline = new MetaWhatsAppInboundPipeline(ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
    })), fetchMock, licensedEnterprise(), undefined, licensed);
    const event = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload())))[0]!;

    await expect(pipeline.dispatch(event)).resolves.toMatchObject({
      status: 'failed',
      reasonCode: 'SOFIA_NATIVE_OUTBOUND_UNAVAILABLE',
      dispatchedMessages: 0,
      provider: 'native',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isGraphApiUrl(fetchMock.mock.calls[0]?.[0])).toBe(true);
  });

  it('fails closed when Meta transport fails without any fallback', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (isGraphApiUrl(url)) {
        throw new Error('provider timeout');
      }

      return new Response(JSON.stringify({ status: 'unexpected-fallback' }), { status: 200 });
    });
    const pipeline = new MetaWhatsAppInboundPipeline(ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
    })), fetchMock, licensedEnterprise(), undefined, licensed);
    const event = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload())))[0]!;

    await expect(pipeline.dispatch(event)).resolves.toMatchObject({
      status: 'failed',
      reasonCode: 'SOFIA_NATIVE_OUTBOUND_UNAVAILABLE',
      dispatchedMessages: 0,
      provider: 'native',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isGraphApiUrl(fetchMock.mock.calls[0]?.[0])).toBe(true);
  });

  it('logs a sanitized error when the native pipeline throws (F0-B6)', async () => {
    const error = vi.fn();
    const pipeline = new MetaWhatsAppInboundPipeline(ConfigService.fromEnv(validEnv()), fetch, undefined, { error });
    const native = (pipeline as unknown as { native: { dispatch: () => Promise<never> } }).native;
    native.dispatch = async () => {
      throw Object.assign(new Error('token=segredo-plantado 5561981003000'), { code: 'BOOM' });
    };
    const event = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload())))[0]!;

    await expect(pipeline.dispatch(event)).resolves.toMatchObject({ status: 'failed', reasonCode: 'SOFIA_PIPELINE_UNAVAILABLE' });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toMatchObject({ code: 'SOFIA_PIPELINE_UNAVAILABLE', errorName: 'Error', errorCode: 'BOOM', messageCount: 1 });
    const logged = JSON.stringify(error.mock.calls[0]);
    expect(logged).not.toContain('segredo-plantado');
    expect(logged).not.toContain('5561981003000');
  });

  it('skips without outbound calls when native outbound is not configured', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 }));
    const pipeline = new MetaWhatsAppInboundPipeline(ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: '',
      WHATSAPP_PHONE_NUMBER_ID: '',
    })), fetchMock);
    const event = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload())))[0]!;

    await expect(pipeline.dispatch(event)).resolves.toMatchObject({
      status: 'skipped',
      reasonCode: 'SOFIA_NATIVE_OUTBOUND_NOT_CONFIGURED',
      dispatchedMessages: 0,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports native enterprise skip reasons without sending outbound messages', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const enterprise = {
      process: vi.fn(async () => ({
        action: 'skip' as const,
        reason: 'route_not_found' as const,
        auditStatus: 'skipped' as const,
      })),
      recordOutbound: vi.fn(),
    };
    const pipeline = new SofiaNativePipelineService(ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
    })), fetchMock, enterprise as never);
    const event = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload())))[0]!;

    await expect(pipeline.dispatch(event)).resolves.toMatchObject({
      status: 'skipped',
      reasonCode: 'SOFIA_NATIVE_ROUTE_NOT_FOUND',
      dispatchedMessages: 0,
      provider: 'native',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(enterprise.recordOutbound).not.toHaveBeenCalled();
  });

  it('keeps terminal native skip reasons', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const enterprise = {
      process: vi.fn(async () => ({
        action: 'skip' as const,
        reason: 'duplicate' as const,
        auditStatus: 'skipped' as const,
      })),
      recordOutbound: vi.fn(),
    };
    const pipeline = new MetaWhatsAppInboundPipeline(ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
    })), fetchMock, enterprise as never);
    const event = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload())))[0]!;

    await expect(pipeline.dispatch(event)).resolves.toMatchObject({
      status: 'skipped',
      reasonCode: 'SOFIA_NATIVE_DUPLICATE_IGNORED',
      dispatchedMessages: 0,
      provider: 'native',
      duplicateMessages: 1,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not leak WhatsApp tokens in native fallback failures', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      error: {
        type: 'OAuthException',
        message: 'placeholder-secret-token-value',
        code: 190,
      },
    }), { status: 401 }));
    const pipeline = new SofiaNativePipelineService(ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-secret-token-value',
      WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
    })), fetchMock, licensedEnterprise(), licensed);
    const event = normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(inboundMessagePayload())))[0]!;

    const result = await pipeline.dispatch(event);

    expect(result).toMatchObject({
      status: 'failed',
      reasonCode: 'SOFIA_NATIVE_OUTBOUND_UNAVAILABLE',
      dispatchedMessages: 0,
      provider: 'native',
    });
    expect(JSON.stringify(result)).not.toContain('placeholder-secret-token-value');
  });

  it('keeps native Sofia available without fake production embeddings', () => {
    const config = ConfigService.fromEnv(validEnv({
      NODE_ENV: 'production',
      SOFIA_LLM_PROVIDER: 'disabled',
      SOFIA_ENTERPRISE_ENABLED: 'true',
    }));

    const service = createSofiaEnterpriseService({
      config,
      hasDecorator: () => false,
    } as never);

    expect(service).toBeDefined();
    expect((service as unknown as { memory?: unknown }).memory).toBeUndefined();
  });

  it('handles webhook handshake and rejects invalid verify token', async () => {
    const app = await buildApp(ConfigService.fromEnv(validEnv({
      WHATSAPP_VERIFY_TOKEN: 'verify-token',
      WHATSAPP_APP_SECRET: 'app-secret',
    })));

    const success = await app.inject('/api/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=verify-token&hub.challenge=abc123');
    const failure = await app.inject('/api/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123');

    expect(success.statusCode).toBe(200);
    expect(success.body).toBe('abc123');
    expect(failure.statusCode).toBe(403);
    await app.close();
  });

  it('accepts signed POST events and rejects invalid signatures', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      messaging_product: 'whatsapp',
      contacts: [{ wa_id: '5561981003000' }],
      messages: [{ id: 'wamid.native.accepted' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const app = await buildApp(ConfigService.fromEnv(validEnv({
      WHATSAPP_VERIFY_TOKEN: 'verify-token',
      WHATSAPP_APP_SECRET: 'app-secret',
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
    })));
    const rawBody = Buffer.from(JSON.stringify(inboundMessagePayload()));

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/webhooks/meta/whatsapp',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signedHeader(rawBody, 'app-secret'),
      },
      payload: rawBody,
    });
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/webhooks/meta/whatsapp',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': 'sha256=invalid',
      },
      payload: rawBody,
    });

    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      success: true,
      data: {
        received: true,
        events: 1,
        messages: 1,
        dispatch: { queued: 0, skipped: 1, failed: 0 },
      },
    });
    expect(rejected.statusCode).toBe(401);
    expect(rejected.json()).toMatchObject({
      success: false,
      code: 'WHATSAPP_WEBHOOK_SIGNATURE_INVALID',
    });
    await app.close();
  });

  it('does not dispatch when the external webhook signature is missing', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const app = await buildApp(ConfigService.fromEnv(validEnv({
      WHATSAPP_VERIFY_TOKEN: 'verify-token',
      WHATSAPP_APP_SECRET: 'app-secret',
    })));
    const rawBody = Buffer.from(JSON.stringify(inboundMessagePayload()));

    const rejected = await app.inject({
      method: 'POST',
      url: '/api/webhooks/meta/whatsapp',
      headers: {
        'content-type': 'application/json',
      },
      payload: rawBody,
    });

    expect(rejected.statusCode).toBe(401);
    expect(rejected.json()).toMatchObject({
      success: false,
      code: 'WHATSAPP_WEBHOOK_SIGNATURE_INVALID',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('accepts signed external webhook requests', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      messaging_product: 'whatsapp',
      contacts: [{ wa_id: '5561981003000' }],
      messages: [{ id: 'wamid.native.webhook' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const app = await buildApp(ConfigService.fromEnv(validEnv({
      WHATSAPP_VERIFY_TOKEN: 'verify-token',
      WHATSAPP_APP_SECRET: 'app-secret',
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
    })));
    const rawBody = Buffer.from(JSON.stringify(inboundMessagePayload()));

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/webhooks/meta/whatsapp',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signedHeader(rawBody, 'app-secret'),
      },
      payload: rawBody,
    });

    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      success: true,
      data: {
        dispatch: { queued: 0, skipped: 1, failed: 0 },
      },
    });
    await app.close();
  });
});
