import { describe, expect, it, vi } from 'vitest';

import {
  markSofiaAutomatedWhatsAppText,
  normalizeSofiaChannelEvent,
  SofiaChannelGateway,
} from '../api/src/ai/sofia/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type {
  SofiaEnterpriseDecision,
  SofiaEnterpriseInput,
  SofiaEnterpriseService,
} from '../api/src/ai/sofia/index.js';

/** F0-G3 item 1: o gateway exige o serviço de licença; aqui, licença válida (o teste é de envio). */
const validLicenses = () => ({ validateLicense: vi.fn(async () => ({ allowed: true })) }) as never;

function fakeEnterprise(decision?: Partial<Extract<SofiaEnterpriseDecision, { action: 'reply' }>>) {
  const inputs: SofiaEnterpriseInput[] = [];
  const outbound: Array<{ input: SofiaEnterpriseInput; messageId: string; messageType: string }> = [];
  const deliveryFailures: Array<{ input: SofiaEnterpriseInput; reasonCode: string; messageType: string }> = [];
  const route = {
    id: 'route-1',
    provider: 'meta_whatsapp',
    channelKey: 'phone-main',
    tenantId: '11111111-1111-4111-8111-111111111111',
    companyId: '22222222-2222-4222-8222-222222222222',
    project: 'dz23',
    qdrantCollection: 'dz23_sofia',
    autoReplyEnabled: true,
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as const;

  return {
    inputs,
    outbound,
    service: {
      async process(input: SofiaEnterpriseInput): Promise<SofiaEnterpriseDecision> {
        inputs.push(input);
        return {
          action: 'reply',
          replyText: 'Resposta unica da Sofia',
          route: { ...route, provider: input.event.provider },
          intent: 'support',
          confidence: 0.82,
          context: [],
          plan: [],
          auditStatus: 'answered',
          ...decision,
        };
      },
      async recordOutbound(input: SofiaEnterpriseInput, _decision: SofiaEnterpriseDecision, messageId: string, messageType = 'text') {
        outbound.push({ input, messageId, messageType });
      },
      async recordDeliveryFailure(input: SofiaEnterpriseInput, _decision: SofiaEnterpriseDecision, reasonCode: string, messageType = 'text') {
        deliveryFailures.push({ input, reasonCode, messageType });
      },
    } as unknown as SofiaEnterpriseService,
    deliveryFailures,
  };
}

describe('Sofia channel gateway', () => {
  it('stops an automated reply received through the other WhatsApp provider', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const enterprise = fakeEnterprise();
    const gateway = new SofiaChannelGateway(
      ConfigService.fromEnv(validEnv()),
      enterprise.service,
      fetchMock,
      undefined,
      validLicenses(),
    );
    const event = normalizeSofiaChannelEvent({
      provider: 'evolution',
      channel: 'whatsapp',
      channelKey: 'company-instance',
      contactId: '5561981003000',
      messageId: 'loop-1',
      type: 'text',
      text: markSofiaAutomatedWhatsAppText('Resposta automatica da Sofia'),
    });

    await expect(gateway.process(event)).resolves.toMatchObject({
      status: 'skipped',
      dispatchedMessages: 0,
      reasonCode: 'SOFIA_AUTOMATION_LOOP_GUARD',
    });
    expect(enterprise.inputs).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns inline web chat replies without external provider calls', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const enterprise = fakeEnterprise();
    const gateway = new SofiaChannelGateway(ConfigService.fromEnv(validEnv()), enterprise.service, fetchMock, undefined, validLicenses());
    const event = normalizeSofiaChannelEvent({
      provider: 'web_chat',
      channel: 'web',
      channelKey: 'company-1',
      contactId: 'user-1',
      messageId: 'web-1',
      type: 'text',
      text: 'Preciso de ajuda',
    });

    const result = await gateway.process(event);

    expect(result).toMatchObject({
      status: 'queued',
      channelProvider: 'web_chat',
      replies: [expect.objectContaining({
        text: 'Resposta unica da Sofia',
        delivery: expect.objectContaining({ status: 'skipped', reasonCode: 'SOFIA_CHANNEL_INLINE_RESPONSE' }),
      })],
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(enterprise.outbound[0]).toMatchObject({ messageId: 'web-1:reply', messageType: 'text' });
  });

  it('records delivery failures instead of silently dropping provider replies', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      error: { type: 'OAuthException', code: 100, message: 'Invalid parameter' },
    }), { status: 400 }));
    const enterprise = fakeEnterprise();
    const gateway = new SofiaChannelGateway(ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-meta-token',
      WHATSAPP_PHONE_NUMBER_ID: '123456789',
    })), enterprise.service, fetchMock, undefined, validLicenses());
    const event = normalizeSofiaChannelEvent({
      provider: 'meta_whatsapp',
      channel: 'whatsapp',
      channelKey: '123456789',
      contactId: '5561981003000',
      messageId: 'wamid-fail-1',
      type: 'text',
      text: 'Oi Sofia',
    });

    await expect(gateway.process(event)).resolves.toMatchObject({
      status: 'failed',
      dispatchedMessages: 0,
      reasonCode: 'WHATSAPP_GRAPH_REQUEST_FAILED',
      replies: [],
    });
    expect(enterprise.outbound).toHaveLength(0);
    expect(enterprise.deliveryFailures).toEqual([
      expect.objectContaining({
        reasonCode: 'WHATSAPP_GRAPH_REQUEST_FAILED',
        messageType: 'text',
      }),
    ]);
  });

  it('returns skipped for duplicate messages instead of reporting a queued dispatch', async () => {
    const enterprise = {
      async process(): Promise<SofiaEnterpriseDecision> {
        return { action: 'skip', reason: 'duplicate', auditStatus: 'skipped' };
      },
      async recordOutbound() {
        throw new Error('recordOutbound must not be called for duplicates');
      },
      async recordDeliveryFailure() {
        throw new Error('recordDeliveryFailure must not be called for duplicates');
      },
    } as unknown as SofiaEnterpriseService;
    const fetchMock = vi.fn<typeof fetch>();
    const gateway = new SofiaChannelGateway(ConfigService.fromEnv(validEnv({
      EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
      EVOLUTION_URL: 'http://evolution:8080',
    })), enterprise, fetchMock, undefined, validLicenses());
    const event = normalizeSofiaChannelEvent({
      provider: 'evolution',
      channel: 'whatsapp',
      channelKey: 'dz23-default',
      contactId: '5561981003000@s.whatsapp.net',
      messageId: 'evolution-duplicate-1',
      type: 'text',
      text: 'Oi Sofia',
    });

    await expect(gateway.process(event)).resolves.toMatchObject({
      status: 'skipped',
      dispatchedMessages: 0,
      duplicateMessages: 1,
      reasonCode: 'SOFIA_CHANNEL_DUPLICATE_IGNORED',
      replies: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('times out stalled channel delivery with a controlled failure', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const enterprise = fakeEnterprise();
    const gateway = new SofiaChannelGateway(ConfigService.fromEnv(validEnv({
      EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
      EVOLUTION_URL: 'http://evolution:8080',
      SOFIA_CHANNEL_SEND_TIMEOUT_MS: '5',
    })), enterprise.service, fetchMock, undefined, validLicenses());
    const event = normalizeSofiaChannelEvent({
      provider: 'evolution',
      channel: 'whatsapp',
      channelKey: 'dz23-default',
      contactId: '5561981003000',
      messageId: 'evolution-timeout-1',
      type: 'text',
      text: 'Oi Sofia',
    });

    await expect(gateway.process(event)).resolves.toMatchObject({
      status: 'failed',
      dispatchedMessages: 0,
      reasonCode: 'SOFIA_CHANNEL_DELIVERY_FAILED',
      replies: [],
    });
    expect(enterprise.deliveryFailures).toEqual([
      expect.objectContaining({
        reasonCode: 'SOFIA_CHANNEL_DELIVERY_FAILED',
        messageType: 'text',
      }),
    ]);
  });

  it('keeps the Evolution HTTP status in failed delivery reason codes', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      message: 'recipient not available',
    }), { status: 400 }));
    const enterprise = fakeEnterprise();
    const gateway = new SofiaChannelGateway(ConfigService.fromEnv(validEnv({
      EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
      EVOLUTION_URL: 'http://evolution:8080',
    })), enterprise.service, fetchMock, undefined, validLicenses());
    const event = normalizeSofiaChannelEvent({
      provider: 'evolution',
      channel: 'whatsapp',
      channelKey: 'dz23-default',
      contactId: '5561981003000@s.whatsapp.net',
      messageId: 'evolution-http-fail-1',
      type: 'text',
      text: 'Oi Sofia',
    });

    await expect(gateway.process(event)).resolves.toMatchObject({
      status: 'failed',
      dispatchedMessages: 0,
      reasonCode: 'SOFIA_EVOLUTION_SEND_FAILED_HTTP_400',
      replies: [],
    });
    expect(enterprise.deliveryFailures).toEqual([
      expect.objectContaining({
        reasonCode: 'SOFIA_EVOLUTION_SEND_FAILED_HTTP_400',
        messageType: 'text',
      }),
    ]);
  });

  it('normalizes Evolution JID recipients before sending replies', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ key: { id: 'evo-1' } }), { status: 200 }));
    const enterprise = fakeEnterprise();
    const gateway = new SofiaChannelGateway(ConfigService.fromEnv(validEnv({
      EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
      EVOLUTION_URL: 'http://evolution:8080',
    })), enterprise.service, fetchMock, undefined, validLicenses());
    const event = normalizeSofiaChannelEvent({
      provider: 'evolution',
      channel: 'whatsapp',
      channelKey: 'dz23-default',
      contactId: '5561981003000@s.whatsapp.net',
      messageId: 'evolution-jid-1',
      type: 'text',
      text: 'Oi Sofia',
    });

    await expect(gateway.process(event)).resolves.toMatchObject({
      status: 'queued',
      dispatchedMessages: 1,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://evolution:8080/message/sendText/dz23-default',
      expect.objectContaining({
        body: expect.stringContaining('"number":"5561981003000"'),
      }),
    );
    expect(enterprise.outbound[0]).toMatchObject({ messageId: 'evo-1' });
  });

  it('answers an Evolution audio with text: the v1 Sofia does not send voice replies (F0-B5b)', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ key: { id: 'evo-audio-1' } }), { status: 200 }));
    const enterprise = fakeEnterprise({ replyText: 'Pode me escrever em texto?' });
    const gateway = new SofiaChannelGateway(ConfigService.fromEnv(validEnv({
      EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
      EVOLUTION_URL: 'http://evolution:8080',
    })), enterprise.service, fetchMock, undefined, validLicenses());
    const event = normalizeSofiaChannelEvent({
      provider: 'evolution',
      channel: 'whatsapp',
      channelKey: 'dz23-default',
      contactId: '5561981003000@s.whatsapp.net',
      messageId: 'evolution-audio-1',
      type: 'audio',
      text: '',
    });

    const result = await gateway.process(event);

    expect(result).toMatchObject({ status: 'queued', dispatchedMessages: 1 });
    expect(JSON.stringify(result)).not.toContain('audioUrl');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://evolution:8080/message/sendText/dz23-default',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('Pode me escrever em texto?') }),
    );
    expect(enterprise.outbound[0]).toMatchObject({ messageId: 'evo-audio-1', messageType: 'text' });
  });

  it('keeps Evolution audio media metadata available to the shared Sofia brain', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ key: { id: 'evo-audio-media-1' } }), { status: 200 }));
    const enterprise = fakeEnterprise();
    const gateway = new SofiaChannelGateway(ConfigService.fromEnv(validEnv({
      EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
      EVOLUTION_URL: 'http://evolution:8080',
    })), enterprise.service, fetchMock, undefined, validLicenses());
    const event = normalizeSofiaChannelEvent({
      provider: 'evolution',
      channel: 'whatsapp',
      channelKey: 'dz23-default',
      contactId: '5561981003000@s.whatsapp.net',
      messageId: 'evolution-audio-media-1',
      type: 'audio',
      media: {
        id: 'evolution-file-sha',
        url: 'https://media.evolution.test/audio.ogg',
        mimeType: 'audio/ogg',
        voice: true,
      },
    });

    await expect(gateway.process(event)).resolves.toMatchObject({
      status: 'queued',
      dispatchedMessages: 1,
    });
    expect(enterprise.inputs[0]?.event.provider).toBe('evolution');
    expect(enterprise.inputs[0]?.message).toMatchObject({
      type: 'audio',
      media: {
        id: 'evolution-file-sha',
        url: 'https://media.evolution.test/audio.ogg',
        mimeType: 'audio/ogg',
        voice: true,
      },
    });
  });

  it('rejects unsupported Evolution JID recipients before calling the provider', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const enterprise = fakeEnterprise();
    const gateway = new SofiaChannelGateway(ConfigService.fromEnv(validEnv({
      EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
      EVOLUTION_URL: 'http://evolution:8080',
    })), enterprise.service, fetchMock, undefined, validLicenses());
    const event = normalizeSofiaChannelEvent({
      provider: 'evolution',
      channel: 'whatsapp',
      channelKey: 'dz23-default',
      contactId: '1234567890@lid',
      messageId: 'evolution-lid-1',
      type: 'text',
      text: 'Oi Sofia',
    });

    await expect(gateway.process(event)).resolves.toMatchObject({
      status: 'failed',
      dispatchedMessages: 0,
      reasonCode: 'SOFIA_EVOLUTION_RECIPIENT_UNSUPPORTED',
      replies: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(enterprise.outbound).toHaveLength(0);
    expect(enterprise.deliveryFailures).toEqual([
      expect.objectContaining({
        reasonCode: 'SOFIA_EVOLUTION_RECIPIENT_UNSUPPORTED',
        messageType: 'text',
      }),
    ]);
  });
});
