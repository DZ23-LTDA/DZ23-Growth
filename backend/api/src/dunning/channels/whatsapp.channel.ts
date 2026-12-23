/**
 * F3-E7: retorno de entrega da Meta: `X-Hub-Signature-256: sha256=HMAC-SHA256(app secret, corpo)`, conferido em tempo constante.
 * F7-B7 (R-F7-47): a régua não envia WhatsApp por aqui; a cobrança sai pela fila única do atendimento (`dunning/whatsapp-queue.ts`).
 */
import { createHmac } from 'node:crypto';

import { MessageChannelError } from './channel.port.js';
import { constantTimeEquals } from './sms.channel.js';

import type { DeliveryReceipt, DeliveryReceiptStatus } from './sms.channel.js';

const META_STATUS: Readonly<Record<string, DeliveryReceiptStatus>> = { sent: 'enviada', delivered: 'entregue', read: 'lida', failed: 'falhou' };

function invalidReceipt(): MessageChannelError {
  return new MessageChannelError('DUNNING_RECEIPT_INVALID', 'rejected', 'DUNNING_RECEIPT_INVALID: retorno de entrega inválido');
}

/**
 * Confere o retorno de entrega da Meta: `X-Hub-Signature-256` = HMAC-SHA256 do corpo BRUTO com o app secret,
 * em tempo constante; devolve os status (`statuses`) do corpo. Lança `DUNNING_RECEIPT_INVALID` sem detalhe.
 */
export function verifyMetaStatusCallback(rawBody: string | Buffer, headers: Readonly<Record<string, string | string[] | undefined>>, appSecret: string): DeliveryReceipt[] {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'x-hub-signature-256')?.[1];
  const signature = Array.isArray(entry) ? entry[0] : entry;
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  if (!appSecret || appSecret.length < 16 || typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/u.test(signature) || body.length > 256 * 1024) throw invalidReceipt();
  const expected = `sha256=${createHmac('sha256', appSecret).update(body).digest('hex')}`;
  if (!constantTimeEquals(signature, expected)) throw invalidReceipt();
  let payload: { entry?: Array<{ changes?: Array<{ value?: { statuses?: Array<{ id?: unknown; status?: unknown; timestamp?: unknown }> } }> }> };
  try {
    payload = JSON.parse(body.toString('utf8')) as typeof payload;
  } catch {
    throw invalidReceipt();
  }
  const receipts: DeliveryReceipt[] = [];
  for (const item of payload.entry ?? []) {
    for (const change of item.changes ?? []) {
      for (const status of change.value?.statuses ?? []) {
        const mapped = typeof status.status === 'string' ? META_STATUS[status.status] : undefined;
        if (typeof status.id !== 'string' || status.id === '' || status.id.length > 200 || !mapped) continue;
        const seconds = Number(status.timestamp);
        receipts.push({ providerMessageId: status.id, status: mapped, at: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : new Date().toISOString() });
      }
    }
  }
  return receipts;
}
