/**
 * F7-A5 (plano da F7, decisão 9): documento de identificação do aplicativo (CIMD,
 * draft-ietf-oauth-client-id-metadata-document-03): o `client_id` é um endereço HTTPS que devolve um JSON com o nome e os
 * endereços de retorno do aplicativo.
 *
 * O endereço vem de terceiro, então:
 * - só `https`, só nome de domínio (nunca IP) e só na forma canônica, conferidos ANTES de qualquer chamada;
 * - a busca sai por `fetchPinnedPublicUrl`: o nome é resolvido uma vez, todo IP tem de ser público e a conexão vai para o
 *   IP conferido (mudar o DNS depois não muda o destino);
 * - redirecionamento nunca é seguido; só `200` com JSON serve;
 * - no máximo 5 kB (recomendação do rascunho) e 5 segundos ao todo, DNS e corpo incluídos.
 *
 * O documento serve só para clientes públicos: segredo ou chave no documento é recusado. Tudo que ele diz é dado de fora.
 */
import { isIP } from 'node:net';

import { fetchPinnedPublicUrl } from '../security/public-network-fetch.js';
import { isAcceptableRedirectUri } from './redirect-uri.js';
import { OAuthError } from './types.js';

export const CLIENT_METADATA_MAX_BYTES = 5 * 1024;
export const CLIENT_METADATA_TIMEOUT_MS = 5_000;
const MAX_REDIRECT_URIS = 20;
const MAX_NAME_LENGTH = 120;
const MAX_CLIENT_ID_LENGTH = 2048;
/** Limites do cache: o `max-age` do documento vale dentro deles. Erro nunca é guardado. */
const MIN_CACHE_MS = 60_000;
const MAX_CACHE_MS = 60 * 60_000;
const MAX_CACHE_ENTRIES = 200;

export interface ClientMetadata {
  clientId: string;
  name: string;
  redirectUris: string[];
  /** O documento aceita renovação: sem `grant_types`, ou com `refresh_token` nele. */
  refreshAllowed: boolean;
}

export interface ClientMetadataOptions {
  issuer: string;
  now?: () => Date;
  timeoutMs?: number;
  /** Só para testes. Em produção sai por `fetchPinnedPublicUrl`. */
  fetchImpl?: typeof fetch;
}

const rejected = () => new OAuthError('invalid_client', 'Não foi possível confirmar a identidade do aplicativo. Fale com quem o desenvolveu.');

/** Texto que muda a ordem de leitura ou some na tela (controle, bidi, largura zero) não entra no nome mostrado à pessoa. */
const UNSAFE_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function isClientMetadataUrl(clientId: string): boolean {
  if (clientId.length > MAX_CLIENT_ID_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  // Forma canônica: recusa `.`/`..`, porta 443 escrita, maiúsculas no host e IP em forma numérica disfarçada.
  if (url.href !== clientId || url.protocol !== 'https:' || clientId.includes('#') || url.username || url.password) return false;
  if (url.pathname === '/') return false;
  const host = url.hostname.replace(/\.+$/u, '');
  return isIP(host) === 0 && !host.startsWith('[') && host.includes('.') && !host.endsWith('.localhost');
}

export class ClientMetadataResolver {
  private readonly cache = new Map<string, { metadata: ClientMetadata; expiresAt: number }>();
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  constructor(private readonly options: ClientMetadataOptions) {
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? CLIENT_METADATA_TIMEOUT_MS;
  }

  async resolve(clientId: string): Promise<ClientMetadata> {
    if (!isClientMetadataUrl(clientId) || clientId === this.options.issuer) throw rejected();
    const cached = this.cache.get(clientId);
    if (cached && cached.expiresAt > this.now().getTime()) return cached.metadata;
    this.cache.delete(clientId);

    const { body, cacheControl } = await this.download(clientId);
    const metadata = parseClientMetadata(clientId, body);
    if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(clientId, { metadata, expiresAt: this.now().getTime() + cacheMs(cacheControl) });
    return metadata;
  }

  private async download(clientId: string): Promise<{ body: string; cacheControl: string | null }> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    // A corrida cobre também a consulta ao DNS, que não obedece ao `signal`.
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(rejected());
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([this.read(clientId, controller.signal), timeout]);
    } catch {
      // O motivo (rede interna, tempo, tamanho, status) não volta a quem chamou: viraria um mapa da rede.
      throw rejected();
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async read(clientId: string, signal: AbortSignal): Promise<{ body: string; cacheControl: string | null }> {
    const response = await fetchPinnedPublicUrl(clientId, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'application/json', 'accept-encoding': 'identity', 'user-agent': 'DZ23-OAuth' },
      signal,
    }, this.options.fetchImpl);
    if (response.status !== 200 || !isJson(response.headers.get('content-type')) || !response.body) throw rejected();

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > CLIENT_METADATA_MAX_BYTES) throw rejected();
      chunks.push(value);
    }
    return {
      body: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
      cacheControl: response.headers.get('cache-control'),
    };
  }
}

function isJson(contentType: string | null): boolean {
  return /^application\/(?:[a-z0-9.-]+\+)?json(?:\s*;|$)/iu.test(contentType?.trim() ?? '');
}

function cacheMs(cacheControl: string | null): number {
  const maxAge = /(?:^|[\s,])max-age=(\d{1,9})/iu.exec(cacheControl ?? '');
  const requested = maxAge && !/no-store|no-cache/iu.test(cacheControl!) ? Number(maxAge[1]) * 1000 : 0;
  return Math.min(Math.max(requested, MIN_CACHE_MS), MAX_CACHE_MS);
}

export function parseClientMetadata(clientId: string, body: string): ClientMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw rejected();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw rejected();
  const document = parsed as Record<string, unknown>;

  if (document.client_id !== clientId) throw rejected();
  const name = typeof document.client_name === 'string' ? document.client_name.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH || UNSAFE_NAME.test(name)) throw rejected();

  const redirectUris = document.redirect_uris;
  if (!isStringArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS
    || !redirectUris.every(isAcceptableRedirectUri)) throw rejected();

  // Nenhum método com segredo existe no CIMD, e o DZ23 ainda não aceita `private_key_jwt`: só `none` (o padrão).
  if ('client_secret' in document || 'client_secret_expires_at' in document || ('jwks' in document && 'jwks_uri' in document)) throw rejected();
  const method = document.token_endpoint_auth_method;
  const methods = document.token_endpoint_auth_methods_supported;
  if (methods !== undefined && (!isStringArray(methods) || !methods.includes('none') || (method !== undefined && !methods.includes(method as string)))) throw rejected();
  if (methods === undefined && method !== undefined && method !== 'none') throw rejected();

  const responseTypes = document.response_types;
  if (responseTypes !== undefined && (!isStringArray(responseTypes) || !responseTypes.includes('code'))) throw rejected();
  const grantTypes = document.grant_types;
  if (grantTypes !== undefined && (!isStringArray(grantTypes) || !grantTypes.includes('authorization_code'))) throw rejected();

  return {
    clientId,
    name,
    redirectUris: [...new Set(redirectUris)],
    refreshAllowed: grantTypes === undefined || grantTypes.includes('refresh_token'),
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
