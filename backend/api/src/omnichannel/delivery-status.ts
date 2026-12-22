import type { ChannelDeliveryStatus } from './omnichannel.types.js';

const PROGRESS = { queued: 0, accepted: 1, sent: 2, delivered: 3, read: 4 } as const;

/**
 * F7-A2 (REQ-F7-011): status da mensagem depois de um aviso, em qualquer ordem de chegada. A Meta
 * avisa que os retornos podem atrasar, repetir e chegar fora de ordem.
 *   - o progresso nunca desce: queued < accepted < sent < delivered < read;
 *   - `failed` só vale antes da entrega; depois dele, só prova de entrega (delivered/read) vence;
 *     um `sent` atrasado não apaga a falha;
 *   - `uncertain` sai com qualquer resposta do provedor, e só entra quando nada se sabia (queued).
 */
export function nextDeliveryStatus(current: ChannelDeliveryStatus, incoming: ChannelDeliveryStatus): ChannelDeliveryStatus {
  if (incoming === 'uncertain') return current === 'queued' ? 'uncertain' : current;
  if (current === 'uncertain') return incoming === 'queued' ? current : incoming;
  if (incoming === 'failed') return current === 'delivered' || current === 'read' ? current : 'failed';
  if (current === 'failed') return incoming === 'delivered' || incoming === 'read' ? incoming : current;
  return PROGRESS[incoming] > PROGRESS[current] ? incoming : current;
}
