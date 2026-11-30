import { describe, expect, it, vi } from 'vitest';

import { EvolutionWhatsAppChannelAdapter } from '../api/src/ai/sofia/channels/sofia-channel.adapters.js';
import { markSofiaAutomatedWhatsAppText } from '../api/src/ai/sofia/channels/sofia-channel-loop-guard.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

describe('Sofia WhatsApp media adapters', () => {
  it('does not claim a successful send when Evolution omits the provider message id', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ status: 'accepted' }));
    const adapter = new EvolutionWhatsAppChannelAdapter(new ConfigService(validEnv({ EVOLUTION_API_KEY: 'evo-secret' })), fetchMock);

    const result = await adapter.send({
      to: '5561999999999', text: 'Teste', messageType: 'text',
    }, {
      provider: 'evolution', channel: 'whatsapp', channelKey: 'company-instance', contactWaId: '5561999999999',
      messages: [{ messageId: 'incoming-1', from: '5561999999999', type: 'text', text: 'envie' }], statuses: [], rawEventHash: 'hash',
    });

    expect(result).toEqual({ status: 'failed', reasonCode: 'SOFIA_EVOLUTION_PROVIDER_MESSAGE_ID_MISSING' });
  });

  it('sends an Evolution document using the provider media contract', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ key: { id: 'evo-media-1' } }));
    const adapter = new EvolutionWhatsAppChannelAdapter(new ConfigService(validEnv({ EVOLUTION_API_KEY: 'evo-secret' })), fetchMock);

    const result = await adapter.send({
      to: '5561999999999', text: 'Contrato', messageType: 'document', mediaUrl: 'https://storage.test/contrato.pdf',
      mediaMimeType: 'application/pdf', mediaFilename: 'contrato.pdf',
    }, {
      provider: 'evolution', channel: 'whatsapp', channelKey: 'company-instance', contactWaId: '5561999999999',
      messages: [{ messageId: 'incoming-1', from: '5561999999999', type: 'text', text: 'envie' }], statuses: [], rawEventHash: 'hash',
    });

    expect(result).toEqual({ status: 'sent', messageId: 'evo-media-1' });
    expect(fetchMock).toHaveBeenCalledWith('http://evolution:8080/message/sendMedia/company-instance', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ number: '5561999999999', mediatype: 'document', media: 'https://storage.test/contrato.pdf', mimetype: 'application/pdf', fileName: 'contrato.pdf', caption: markSofiaAutomatedWhatsAppText('Contrato') }),
    }));
  });
});
