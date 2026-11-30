import { describe, expect, it } from 'vitest';

import {
  hasSofiaAutomationMarker,
  markSofiaAutomatedWhatsAppText,
} from '../api/src/ai/sofia/channels/sofia-channel-loop-guard.js';
import {
  EvolutionWhatsAppChannelAdapter,
  MetaWhatsAppChannelAdapter,
} from '../api/src/ai/sofia/channels/sofia-channel.adapters.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';
import { vi } from 'vitest';

describe('Sofia WhatsApp automation loop guard', () => {
  it('marks automated text without changing its visible content', () => {
    const text = 'Olá! Como posso ajudar?';
    const marked = markSofiaAutomatedWhatsAppText(text);

    expect(marked).not.toBe(text);
    expect(marked.startsWith(text)).toBe(true);
    expect(hasSofiaAutomationMarker(marked)).toBe(true);
  });

  it('is idempotent and does not classify ordinary customer text', () => {
    const marked = markSofiaAutomatedWhatsAppText('Resposta da Sofia');

    expect(markSofiaAutomatedWhatsAppText(marked)).toBe(marked);
    expect(hasSofiaAutomationMarker('Mensagem normal do cliente')).toBe(false);
  });

  it.each([
    ['meta_whatsapp', MetaWhatsAppChannelAdapter],
    ['evolution', EvolutionWhatsAppChannelAdapter],
  ] as const)('marks the provider payload while preserving the clean gateway input for %s', async (provider, Adapter) => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(
      provider === 'meta_whatsapp'
        ? { messages: [{ id: 'wamid-guard-1' }] }
        : { key: { id: 'evo-guard-1' } },
    ));
    const config = ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-meta-token',
      WHATSAPP_PHONE_NUMBER_ID: '123456789',
      EVOLUTION_API_KEY: 'placeholder-evolution-key',
      EVOLUTION_URL: 'http://evolution:8080',
    }));
    const adapter = new Adapter(config, fetchMock);
    const cleanText = 'Resposta limpa da Sofia';

    await adapter.send({
      to: '5561999999999',
      text: cleanText,
      messageType: 'text',
    }, {
      provider,
      channel: 'whatsapp',
      channelKey: provider === 'meta_whatsapp' ? '123456789' : 'company-instance',
      contactWaId: '5561999999999',
      messages: [{ messageId: 'incoming-guard-1', from: '5561999999999', type: 'text', text: 'Oi' }],
      statuses: [],
      rawEventHash: 'guard-hash',
    });

    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.body)) as Record<string, unknown>;
    const providerText = provider === 'meta_whatsapp'
      ? String((body.text as { body?: unknown } | undefined)?.body)
      : String(body.text);
    expect(providerText.startsWith(cleanText)).toBe(true);
    expect(hasSofiaAutomationMarker(providerText)).toBe(true);
    expect(cleanText).toBe('Resposta limpa da Sofia');
  });
});
