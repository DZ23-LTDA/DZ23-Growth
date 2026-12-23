import { MESSAGES_SIMULATOR_CREDENTIALS } from '../../api/src/dunning/channels/channel.port.js';
import { MetaWhatsAppClient } from '../../api/src/whatsapp/index.js';

import type { MessageChannel } from '../../api/src/dunning/channels/channel.port.js';

/**
 * F7-B7: dublê só de teste. Em produção a cobrança por WhatsApp sai pela fila única (R-F7-47); os testes da F3 que provam texto, dia e
 * descadastro continuam mandando pelo caminho genérico de canal, contra o simulador local.
 */
export function simulatedTemplateChannel(url: string): MessageChannel {
  const client = new MetaWhatsAppClient({ graphApiBaseUrl: url, accessToken: MESSAGES_SIMULATOR_CREDENTIALS.whatsappAccessToken, phoneNumberId: MESSAGES_SIMULATOR_CREDENTIALS.whatsappPhoneNumberId });
  return {
    channel: 'whatsapp', provider: 'simulador',
    send: async (_scope, message) => ({ providerMessageId: (await client.sendTemplateMessage({
      to: message.to, name: message.templateName!, languageCode: message.templateLanguage ?? 'pt_BR', components: [{ type: 'body', parameters: (message.templateParams ?? []).map((text) => ({ type: 'text', text })) }],
    })).messageId }),
    healthCheck: async () => ({ status: 'ok', checkedAt: new Date().toISOString(), latencyMs: 0, message: 'simulador' }),
  };
}