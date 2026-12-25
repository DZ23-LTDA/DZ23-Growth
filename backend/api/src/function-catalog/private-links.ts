/**
 * F7-FIX-SEG-2 (PEND-193, SEG-K3-8): o link de arquivo entregue a uma IA. Ele aponta para o DZ23, e não para o armazenamento: a rota
 * `GET /api/public/function-files` (`plugins/function-files.ts`) confere a conexão e a pessoa a cada download. Pausou ou revogou, parou de valer.
 *
 * O conteúdo do link é CIFRADO (AES-256-GCM), e não só assinado: dentro dele pode ir um endereço que sozinho daria o arquivo.
 *
 * F7-FIX-SEG-3: só vira link privado o que nasceu NESTA chamada. Endereço direto de armazenamento que apareça na resposta sem ter sido anotado
 * (guardado antes, num registro ou numa mensagem) é RETIRADO: embrulhá-lo daria vida nova a um arquivo que ninguém conferiu.
 *
 * F7-FIX-K4: a chave crua do arquivo no armazenamento sai também. E o link de um relatório leva de onde ele veio: quem baixa precisa alcançar o
 * assunto do relatório na hora, e não só "relatórios: ver".
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

import { z } from 'zod';

import { PUBLIC_SCOPE_KEYS } from '../../../shared/src/public-scopes.js';
import { isRecord } from './json-schema.js';

import type { SignedDownload } from '../storage/signed-url/download-recorder.js';

export const PRIVATE_LINK_PATH = '/api/public/function-files';
/** Links do próprio sistema que dão o arquivo sem perguntar quem pede. Os que são feitos para o cliente final (orçamento, cobrança, nota por e-mail) ficam como estão. */
const OPEN_DOWNLOADS = ['/api/public/fiscal/selection'] as const;
/** B2: nenhum link de IA vale mais que isto, mesmo que o da tela valha. */
const MAX_TTL_SECONDS = 300;
/**
 * O maior caso é o ZIP de 50 notas com todas as permissões: cerca de 5.000. O teto cabe com folga numa linha de pedido de 8 KiB (o padrão do
 * nginx, que `nginx.conf` não muda). O tamanho é conferido ao FAZER o link: nunca sai um que depois não abra.
 */
const MAX_TOKEN = 7_000;
const REMOVED = '[link retirado: abra o arquivo pela tela do DZ23]';
/** Assinatura de armazenamento (S3, MinIO, Google, Azure), escrita normal, com `&amp;` ou dentro de outro endereço. */
const SIGNED = /x-(?:amz|goog)-(?:signature|credential|security-token)(?:=|%3d)|blob\.core\.windows\.net\/.*[?&;]sig=/iu;

/** A chave de um arquivo no nosso armazenamento (`ObjectKeyBuilder`), sozinha ou no meio de um texto. */
const RAW_KEY = /(?<![^\s"'([{,;:=])tenants\/[^\s"'<>\\/]+\/[^\s"'<>\\]+/gu;

const sourceSchema = z.strictObject({ kind: z.enum(['biblioteca', 'personalizado', 'exportacao']), ref: z.string().min(1).max(200) });
/** De qual relatório é o arquivo. */
export type FileSource = z.output<typeof sourceSchema>;

const REPORT_FILES: Readonly<Record<string, { kind: FileSource['kind']; param: string }>> = {
  'GET /api/reports/library/:key/export': { kind: 'biblioteca', param: 'key' },
  'GET /api/reports/definitions/:id/export': { kind: 'personalizado', param: 'id' },
  'GET /api/reports/exports/:id/download': { kind: 'exportacao', param: 'id' },
};

/** Rota que entrega arquivo de relatório sem dizer de qual: `null`, e o link não vale. `undefined` = a rota não é de relatório. */
export function fileSourceOf(route: string, input: unknown): FileSource | null | undefined {
  const found = Object.hasOwn(REPORT_FILES, route) ? REPORT_FILES[route] : undefined;
  if (!found) return undefined;
  const params = isRecord(input) && isRecord(input.params) ? input.params : {};
  const parsed = sourceSchema.safeParse({ kind: found.kind, ref: params[found.param] });
  return parsed.success ? parsed.data : null;
}

const claimsSchema = z.strictObject({
  tenantId: z.string().min(1), companyId: z.string().min(1), userId: z.string().min(1), connectionId: z.uuid(), scopes: z.array(z.enum(PUBLIC_SCOPE_KEYS)),
  functionKey: z.string().min(1), expiresAt: z.number().int(), source: sourceSchema.nullable().optional(),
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

export interface PrivateLinkContext extends Omit<PrivateLinkClaims, 'expiresAt' | 'target'> {
  baseUrl: string;
  secret: string;
  now: Date;
  /** O nosso armazenamento: todo endereço por onde ele responde, e o balde. */
  storage?: { bucket: string; endpoints: readonly string[] } | undefined;
}

/** `endereco_direto`: a resposta trazia endereço de armazenamento; `chave_direta`: trazia a chave do arquivo; `link_grande`: o link não abriria; `prazo_menor`: o da tela valia mais. */
export type PrivateLinkProblem = 'endereco_direto' | 'chave_direta' | 'link_grande' | 'prazo_menor';

/** Troca, em qualquer lugar da resposta, os links que dariam o arquivo direto, e retira os que não pode trocar. */
export function withPrivateLinks(data: unknown, downloads: ReadonlyMap<string, SignedDownload>, context: () => PrivateLinkContext, onProblem: (problem: PrivateLinkProblem) => void = () => undefined): unknown {
  let known: PrivateLinkContext | undefined;
  const wrap = (ttlSeconds: number, target: PrivateLinkClaims['target']): string => {
    const { baseUrl, secret, now, storage: _storage, ...who } = (known ??= context());
    if (ttlSeconds > MAX_TTL_SECONDS) onProblem('prazo_menor');
    const token = sealLink(secret, { ...who, expiresAt: Math.floor(now.getTime() / 1_000) + Math.min(ttlSeconds, MAX_TTL_SECONDS), target });
    if (token.length <= MAX_TOKEN) return `${baseUrl.replace(/\/+$/u, '')}${PRIVATE_LINK_PATH}?t=${token}`;
    onProblem('link_grande');
    return REMOVED;
  };
  const direct = (url: string): boolean => {
    const { storage } = (known ??= context());
    // Sem olhar http ou https: o endereço interno pode ser usado dos dois jeitos.
    const place = (value: string): string => value.toLowerCase().replace(/^https?:\/\//u, '').replace(/\/+$/u, '');
    return SIGNED.test(url) || (storage?.endpoints.some((endpoint) => `${place(url)}/`.startsWith(`${place(endpoint)}/${storage.bucket.toLowerCase()}/`)) ?? false);
  };
  const address = (found: string): string => {
    if (direct(found)) {
      onProblem('endereco_direto');
      return REMOVED;
    }
    // Pontuação da frase não é do endereço.
    const url = found.replace(/[).,;:!?\]}]+$/u, '');
    // Texto de cliente pode trazer endereço que nem é endereço (B3).
    if (!URL.canParse(url)) return found;
    const { pathname, search } = new URL(url);
    return search !== '' && OPEN_DOWNLOADS.some((path) => path === pathname) ? wrap(MAX_TTL_SECONDS, { url: pathname + search }) + found.slice(url.length) : found;
  };
  const text = (value: string): string => {
    let out = value;
    for (const [url, { key, ttlSeconds, contentType, contentDisposition }] of downloads) {
      if (out.includes(url)) out = out.replaceAll(url, () => wrap(ttlSeconds, { key, ...(contentType ? { type: contentType } : {}), ...(contentDisposition ? { disposition: contentDisposition } : {}) }));
    }
    if (/https?:\/\//iu.test(out)) out = out.replace(/https?:\/\/[^\s"'<>]+/giu, address);
    return out.includes('tenants/') ? out.replace(RAW_KEY, () => { onProblem('chave_direta'); return REMOVED; }) : out;
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(walk);
    return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item)])) : value;
  };
  return walk(data);
}

/**
 * Endereço assinado abre o arquivo para quem o tiver: não fica guardado nem vai para a conexão. Sai só o endereço, com tudo o que vem colado nele; a frase
 * em volta fica. Conta como assinado o que tem `?`, `#` ou usuário e senha; o do nosso armazenamento sai sempre, pela chave.
 */
export function withoutAddresses(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutAddresses);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, withoutAddresses(item)]));
  if (typeof value !== 'string') return value;
  return value.replace(/https?:\/\/\S+/giu, (address) => (/[?#]|^https?:\/\/[^/]*@|tenants(?:\/|%2f)/iu.test(address) ? '[Abra no DZ23]' : address)).replace(RAW_KEY, () => '[Abra no DZ23]');
}
