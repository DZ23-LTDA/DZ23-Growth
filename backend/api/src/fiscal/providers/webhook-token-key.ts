import { hkdfSync } from 'node:crypto';

/** Chave dos tokens: HKDF-SHA256 do segredo da app (nunca o segredo em si). */
export function fiscalWebhookTokenKey(appSecret: string): Buffer {
  if (typeof appSecret !== 'string' || appSecret.length < 32) throw new Error('FISCAL_WEBHOOK_TOKEN_SECRET_TOO_SHORT');
  return Buffer.from(hkdfSync('sha256', Buffer.from(appSecret, 'utf8'), Buffer.from('dz23-fiscal-webhook', 'utf8'), Buffer.from('dz23:f4:fiscal-webhook-token-key:v1', 'utf8'), 32));
}
