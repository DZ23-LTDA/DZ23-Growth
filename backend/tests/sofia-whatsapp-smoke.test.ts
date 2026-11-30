import { describe, expect, it, vi } from 'vitest';

import {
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
import type { SofiaExternalChannelProvider } from '../api/src/ai/sofia/index.js';

function nativeSofiaBrain() {
  const inbound: SofiaEnterpriseInput[] = [];
  const outbound: Array<{ provider: string; messageId: string; status: string; messageType: string }> = [];
  const deliveryFailures: Array<{ provider: string; reasonCode: string; messageType: string }> = [];

  const service = {
    async process(input: SofiaEnterpriseInput): Promise<SofiaEnterpriseDecision> {
      inbound.push(input);
      return {
        action: 'reply',
        replyText: 'Sofia nativa respondeu pelo mesmo pipeline.',
        route: {
          id: `${input.event.provider}:${input.event.channelKey ?? 'default'}`,
          provider: input.event.provider,
          channelKey: input.event.channelKey ?? 'default',
          tenantId: 'tenant_1',
          companyId: 'company_1',
          project: 'dz23',
          qdrantCollection: 'dz23_tenant_1_company_1',
          autoReplyEnabled: true,
          status: 'active',
          createdAt: '2026-07-15T00:00:00.000Z',
          updatedAt: '2026-07-15T00:00:00.000Z',
        },
        intent: 'support',
        confidence: 0.91,
        context: [],
        plan: [],
        auditStatus: 'answered',
      };
    },
    async recordOutbound(input: SofiaEnterpriseInput, decision: SofiaEnterpriseDecision, messageId: string, messageType = 'text') {
      outbound.push({
        provider: input.event.provider,
        messageId,
        status: decision.auditStatus,
        messageType,
      });
    },
    async recordDeliveryFailure(input: SofiaEnterpriseInput, _decision: SofiaEnterpriseDecision, reasonCode: string, messageType = 'text') {
      deliveryFailures.push({
        provider: input.event.provider,
        reasonCode,
        messageType,
      });
    },
  } as unknown as SofiaEnterpriseService;

  return { inbound, outbound, deliveryFailures, service };
}

function whatsappTextEvent(provider: 'meta_whatsapp' | 'evolution') {
  const channelKey = provider === 'meta_whatsapp' ? '1167919029742128' : 'dz23-default';
  const contactId = provider === 'meta_whatsapp' ? '5561981003000' : '5561981003000@s.whatsapp.net';
  return normalizeSofiaChannelEvent({
    provider,
    channel: 'whatsapp',
    channelKey,
    contactId,
    contactName: 'Cliente Teste',
    messageId: `${provider}-text-smoke-1`,
    type: 'text',
    text: 'Oi Sofia',
    rawPayload: {
      provider,
      channelKey,
      messageId: `${provider}-text-smoke-1`,
      hasText: true,
    },
  });
}

function configFor(provider: 'meta_whatsapp' | 'evolution') {
  return ConfigService.fromEnv(validEnv(provider === 'meta_whatsapp'
    ? {
        WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
        WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
      }
    : {
        EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
        EVOLUTION_URL: 'http://evolution.test',
        EVOLUTION_INSTANCE_DEFAULT: 'dz23-default',
      }));
}

/** F0-G3 item 1: o gateway exige o serviço de licença; aqui, licença válida (o teste é de envio). */
const validLicenses = () => ({ validateLicense: vi.fn(async () => ({ allowed: true })) }) as never;

describe('Sofia WhatsApp native smoke', () => {
  it.each([
    ['meta_whatsapp', 'https://graph.facebook.com/v23.0/1167919029742128/messages'],
    ['evolution', 'http://evolution.test/message/sendText/dz23-default'],
  ] as const)('processes %s inbound text through the native Sofia brain only', async (provider, expectedUrl) => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(provider === 'meta_whatsapp'
      ? { messages: [{ id: 'wamid.native-smoke-reply' }] }
      : { key: { id: 'evolution-native-smoke-reply' } }), { status: 200 }));
    const brain = nativeSofiaBrain();
    const gateway = new SofiaChannelGateway(configFor(provider), brain.service, fetchMock, undefined, validLicenses());

    const result = await gateway.process(whatsappTextEvent(provider));

    expect(result).toMatchObject({
      status: 'queued',
      provider: 'native',
      channelProvider: provider,
      dispatchedMessages: 1,
      replies: [expect.objectContaining({
        text: 'Sofia nativa respondeu pelo mesmo pipeline.',
        delivery: expect.objectContaining({ status: 'sent' }),
      })],
    });
    expect(brain.inbound).toHaveLength(1);
    expect(brain.inbound[0]?.event.provider).toBe(provider);
    expect(brain.outbound).toEqual([
      expect.objectContaining({
        provider,
        status: 'answered',
        messageType: 'text',
      }),
    ]);
    expect(brain.deliveryFailures).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledWith(
      expectedUrl,
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('Sofia nativa respondeu pelo mesmo pipeline.'),
      }),
    );
    expect(fetchMock.mock.calls.every(([url]) => String(url) === expectedUrl)).toBe(true);
  });

  it.each([
    ['meta_whatsapp', 401, 'WHATSAPP_GRAPH_REQUEST_FAILED'],
    ['evolution', 503, 'SOFIA_EVOLUTION_SEND_FAILED_HTTP_503'],
  ] as const)('records a controlled %s provider failure instead of silently dropping the reply', async (
    provider: SofiaExternalChannelProvider,
    status,
    reasonCode,
  ) => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      error: { message: 'provider unavailable with hidden details' },
    }), { status }));
    const brain = nativeSofiaBrain();
    const gateway = new SofiaChannelGateway(configFor(provider as 'meta_whatsapp' | 'evolution'), brain.service, fetchMock, undefined, validLicenses());

    const result = await gateway.process(whatsappTextEvent(provider as 'meta_whatsapp' | 'evolution'));

    expect(result).toMatchObject({
      status: 'failed',
      provider: 'native',
      channelProvider: provider,
      dispatchedMessages: 0,
      reasonCode,
      replies: [],
    });
    expect(brain.outbound).toHaveLength(0);
    expect(brain.deliveryFailures).toEqual([
      expect.objectContaining({
        provider,
        reasonCode,
        messageType: 'text',
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain('hidden details');
  });
});
