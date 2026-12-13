/**
 * F4-G2: link curto do e-mail. Token sem estado, assinado (HMAC-SHA256 com chave derivada do segredo do servidor por HKDF):
 * `base64url(JSON{t,c,d,f,e}).base64url(assinatura)`. Só leva ids (empresa, envio, qual arquivo) e o prazo; nunca e-mail,
 * chave de acesso nem valor. Quem decide se abre é o banco (envio registrado, nota ainda autorizada, prazo do registro).
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

export type DeliveryLinkFile = 'xml' | 'pdf';

export interface DeliveryLinkClaims {
  tenantId: string;
  companyId: string;
  deliveryId: string;
  file: DeliveryLinkFile;
  /** Segundos desde 1970. */
  expiresAt: number;
}

const INFO = 'dz23:fiscal-delivery-link:v1';
const MAX_TOKEN_LENGTH = 700;
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function key(secret: string): Buffer {
  if (Buffer.byteLength(secret, 'utf8') < 32) throw new Error('FISCAL_DELIVERY_LINK_SECRET_WEAK');
  return Buffer.from(hkdfSync('sha256', secret, 'dz23-fiscal-delivery', INFO, 32));
}

const sign = (secret: string, payload: string): Buffer => createHmac('sha256', key(secret)).update(payload, 'utf8').digest();

export function signDeliveryLink(secret: string, claims: DeliveryLinkClaims): string {
  const payload = Buffer.from(JSON.stringify({ t: claims.tenantId, c: claims.companyId, d: claims.deliveryId, f: claims.file, e: claims.expiresAt }), 'utf8').toString('base64url');
  return `${payload}.${sign(secret, payload).toString('base64url')}`;
}

/** Devolve as claims se a assinatura confere e o prazo não passou; senão `null` (nunca diz o motivo). */
export function verifyDeliveryLink(secret: string, token: string, nowSeconds: number): DeliveryLinkClaims | null {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/u.test(parts[0]!) || !/^[A-Za-z0-9_-]{43}$/u.test(parts[1]!)) return null;
  const expected = sign(secret, parts[0]!);
  const given = Buffer.from(parts[1]!, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const value = parsed as { t?: unknown; c?: unknown; d?: unknown; f?: unknown; e?: unknown };
  if (typeof value.t !== 'string' || !SEGMENT.test(value.t) || typeof value.c !== 'string' || !SEGMENT.test(value.c)
    || typeof value.d !== 'string' || !UUID.test(value.d) || (value.f !== 'xml' && value.f !== 'pdf')
    || typeof value.e !== 'number' || !Number.isInteger(value.e) || value.e < nowSeconds) return null;
  return { tenantId: value.t, companyId: value.c, deliveryId: value.d, file: value.f, expiresAt: value.e };
}

export function deliveryLinkUrl(publicBaseUrl: string, token: string): string {
  return `${publicBaseUrl.replace(/\/+$/u, '')}/api/public/fiscal/files?t=${token}`;
}
