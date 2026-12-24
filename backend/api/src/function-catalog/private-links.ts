/**
 * F7-FIX-SEG-2 (PEND-193, SEG-K3-8): o link de arquivo entregue a uma IA. Ele aponta para o DZ23, e não para o armazenamento: a rota
 * `GET /api/public/function-files` (`plugins/function-files.ts`) confere a conexão e a pessoa a cada download. Pausou ou revogou, parou de valer.
 *
 * O conteúdo do link é CIFRADO (AES-256-GCM), e não só assinado: dentro dele pode ir um endereço que sozinho daria o arquivo.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

import { z } from 'zod';

import { PUBLIC_SCOPE_KEYS } from '../../../shared/src/public-scopes.js';
import { isRecord } from './json-schema.js';

import type { SignedDownload } from '../storage/signed-url/download-recorder.js';

export const PRIVATE_LINK_PATH = '/api/public/function-files';
/** Links do próprio sistema que dão o arquivo sem perguntar quem pede. Os que são feitos para o cliente final (orçamento, cobrança, nota por e-mail) ficam como estão. */
const OPEN_DOWNLOADS = ['/api/public/fiscal/selection'] as const;
const OPEN_TTL_SECONDS = 300;
const MAX_TOKEN = 4_000;

const claimsSchema = z.strictObject({
  tenantId: z.string().min(1), companyId: z.string().min(1), userId: z.string().min(1), connectionId: z.uuid(), scopes: z.array(z.enum(PUBLIC_SCOPE_KEYS)),
  functionKey: z.string().min(1), expiresAt: z.number().int(),
  target: z.union([z.strictObject({ key: z.string().min(1), type: z.string().optional(), disposition: z.string().optional() }), z.strictObject({ url: z.string().startsWith('/api/public/') })]),
});
export type PrivateLinkClaims = z.output<typeof claimsSchema>;

const keyOf = (secret: string): Buffer => {
  if (Buffer.byteLength(secret, 'utf8') < 32) throw new Error('FUNCTION_LINK_SECRET_WEAK');
  return Buffer.from(hkdfSync('sha256', secret, 'dz23-function-files', 'link-v1', 32));
};

export function sealLink(secret: string, claims: PrivateLinkClaims): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(claims), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** `null` = não é nosso, foi mexido ou venceu. */
export function openLink(secret: string, token: string, now: Date): PrivateLinkClaims | null {
  if (token.length > MAX_TOKEN || !/^[\w-]{60,}$/u.test(token)) return null;
  try {
    const raw = Buffer.from(token, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', keyOf(secret), raw.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(raw.subarray(12, 28));
    const claims = claimsSchema.parse(JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')));
    return claims.expiresAt * 1_000 > now.getTime() ? claims : null;
  } catch {
    return null;
  }
}

export interface PrivateLinkContext extends Omit<PrivateLinkClaims, 'expiresAt' | 'target'> { baseUrl: string; secret: string; now: Date }

/** Troca, em qualquer lugar da resposta, os links que dariam o arquivo direto. */
export function withPrivateLinks(data: unknown, downloads: ReadonlyMap<string, SignedDownload>, context: () => PrivateLinkContext): unknown {
  const wrap = (ttlSeconds: number, target: PrivateLinkClaims['target']): string => {
    const { baseUrl, secret, now, ...who } = context();
    return `${baseUrl.replace(/\/+$/u, '')}${PRIVATE_LINK_PATH}?t=${sealLink(secret, { ...who, expiresAt: Math.floor(now.getTime() / 1_000) + ttlSeconds, target })}`;
  };
  const text = (value: string): string => {
    let out = value;
    for (const [url, { key, ttlSeconds, contentType, contentDisposition }] of downloads) {
      if (out.includes(url)) out = out.replaceAll(url, () => wrap(ttlSeconds, { key, ...(contentType ? { type: contentType } : {}), ...(contentDisposition ? { disposition: contentDisposition } : {}) }));
    }
    const path = OPEN_DOWNLOADS.find((candidate) => out.includes(`${candidate}?`));
    if (path) out = out.replace(/https?:\/\/[^\s"'<>]+/gu, (url) => { const inner = new URL(url); return inner.pathname === path ? wrap(OPEN_TTL_SECONDS, { url: inner.pathname + inner.search }) : url; });
    return out;
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(walk);
    return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item)])) : value;
  };
  return walk(data);
}
