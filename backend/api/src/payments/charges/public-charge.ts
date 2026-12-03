import { createHash, hkdfSync } from 'node:crypto';

import type { ChargeRecord } from './charges.repository.js';

/**
 * F3-E1: token da página pública da cobrança (`/cobranca/<token>`, `GET /api/public/charges/:token`).
 *
 * O token tem 32 bytes (base64url, 43 caracteres) e o banco guarda só o SHA-256. Ele é DERIVADO por HKDF
 * de um segredo do servidor e do id da cobrança (indistinguível de aleatório para quem não tem o
 * segredo): assim a nova tentativa no provedor repete o mesmo endereço de retorno do Checkout (o
 * Stripe recusa a mesma chave de idempotência com outro corpo) sem guardar o token em claro.
 */
export const CHARGE_PUBLIC_TOKEN_INFO = 'dz23:charge-public-token:v1';
export const CHARGE_PUBLIC_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export function chargePublicToken(secret: string, chargeId: string): string {
  if (Buffer.byteLength(secret, 'utf8') < 32) throw new Error('CHARGE_PUBLIC_TOKEN_SECRET_WEAK');
  return Buffer.from(hkdfSync('sha256', secret, chargeId.toLowerCase(), CHARGE_PUBLIC_TOKEN_INFO, 32)).toString('base64url');
}

export function chargeTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function chargePublicUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/u, '')}/cobranca/${token}`;
}

/** O que a página pública mostra: primeiro nome, sem documento, sem e-mail, sem endereço. */
export interface PublicChargeView {
  companyName: string;
  payerFirstName: string;
  description: string;
  amountCents: number;
  dueDate: string | null;
  status: 'ativa' | 'paga' | 'cancelada' | 'expirada';
  pixCopiaECola: string | null;
  linhaDigitavel: string | null;
  checkoutUrl: string | null;
}

/** `null` para cobrança que ainda não existe no provedor (criando) ou que falhou: a página dá 404. */
export function toPublicChargeView(charge: ChargeRecord, companyName: string, now: Date): PublicChargeView | null {
  if (charge.status === 'criando' || charge.status === 'falhou') return null;
  const expired = charge.status === 'ativa' && charge.expiresAt !== null && now.getTime() >= Date.parse(charge.expiresAt);
  const status = expired ? 'expirada' : charge.status;
  const active = status === 'ativa';
  const firstName = charge.payer.name.trim().split(/\s+/u)[0] ?? '';
  return {
    companyName,
    payerFirstName: firstName,
    description: charge.description,
    amountCents: charge.amountCents,
    dueDate: charge.dueDate,
    status,
    pixCopiaECola: active ? charge.pixCopiaECola : null,
    linhaDigitavel: active ? charge.linhaDigitavel : null,
    checkoutUrl: active ? charge.checkoutUrl : null,
  };
}
