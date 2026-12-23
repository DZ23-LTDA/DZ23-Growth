/**
 * F7-A5: endereço de retorno (redirect), emissor e recurso.
 *
 * O retorno é comparado caractere por caractere, sem normalizar (OAuth 2.1 §4.1.1). A ÚNICA diferença aceita é a porta do
 * próprio computador (`http://127.0.0.1` e `http://[::1]`), que a especificação obriga a aceitar (§8.4.2) porque o aplicativo
 * abre uma porta livre na hora. `http://localhost` entra também (R-F7-23): a especificação só o desaconselha para quem faz o
 * aplicativo, e há aplicativos reais que o usam. Vale só para quem declarou `localhost`, e a tela avisa a pessoa.
 */

const MAX_URI_LENGTH = 2048;
/** ASCII visível, sem espaço, barra invertida nem aspas: evita que o navegador leia um endereço diferente do conferido. */
const SAFE_URI = /^[\x21\x23-\x26\x28-\x3b\x3d\x3f-\x5b\x5d\x5f\x61-\x7a\x7e]+$/u;
/** Esquema em minúsculas e host logo depois de `//`: `https:app/x` o navegador lê como caminho do NOSSO site, não como outro endereço. */
const ABSOLUTE = /^https?:\/\/[^/?]/u;
const LOOPBACK = /^(http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost))(?::\d{1,5})?([/?].*)?$/u;
/** Parâmetros da resposta: um retorno que já os traz confundiria o aplicativo. */
const RESPONSE_PARAMS = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri'];

function parse(value: string): URL | null {
  if (value.length > MAX_URI_LENGTH || !SAFE_URI.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** Só `https`, ou `http` no próprio computador da pessoa (MCP 2026-07-28, "Communication Security"). */
export function isAcceptableRedirectUri(value: string): boolean {
  const url = parse(value);
  if (!url || !ABSOLUTE.test(value) || value.includes('#') || url.username || url.password || !url.hostname) return false;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHostname(url.hostname))) return false;
  return !RESPONSE_PARAMS.some((name) => url.searchParams.has(name));
}

function withoutLoopbackPort(value: string): string | null {
  const match = LOOPBACK.exec(value);
  return match ? `${match[1]}${match[2] ?? ''}` : null;
}

export function matchesRegisteredRedirectUri(requested: string, registered: readonly string[]): boolean {
  if (!isAcceptableRedirectUri(requested)) return false;
  if (registered.includes(requested)) return true;
  const loopback = withoutLoopbackPort(requested);
  return loopback !== null && registered.some((uri) => withoutLoopbackPort(uri) === loopback);
}

export function redirectTarget(value: string): { host: string; local: boolean } {
  const url = new URL(value);
  return { host: url.host, local: isLocalHostname(url.hostname) };
}

/** Acrescenta os parâmetros sem reescrever o endereço conferido. */
export function appendRedirectParams(uri: string, params: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) if (value !== undefined) query.set(name, value);
  const separator = !uri.includes('?') ? '?' : /[?&]$/u.test(uri) ? '' : '&';
  return `${uri}${separator}${query.toString()}`;
}

/** Emissor (RFC 9207 §2): `https`, sem consulta nem fragmento. `http` só no computador local (desenvolvimento). */
export function isAcceptableIssuer(value: string): boolean {
  const url = parse(value);
  if (!url || value.includes('?') || value.includes('#') || url.username || url.password) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHostname(url.hostname));
}

/**
 * Recurso (RFC 8707 §2): endereço absoluto sem fragmento. O esquema e o host são aceitos em maiúsculas (MCP, "Canonical
 * Server URI"); o resto é comparado como veio.
 */
export function canonicalResource(value: string): string | null {
  const url = parse(value);
  if (!url || value.includes('#') || url.username || url.password) return null;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHostname(url.hostname))) return null;
  if (!/^https?:\/\/[^/?]/iu.test(value)) return null;
  // Onde o host acaba é achado numa passada só: a expressão que separava host e resto podia voltar atrás a cada letra.
  const hostStart = value.indexOf('//') + 2;
  const hostLength = value.slice(hostStart).search(/[/?]/u);
  const hostEnd = hostLength < 0 ? value.length : hostStart + hostLength;
  return `${value.slice(0, hostEnd).toLowerCase()}${value.slice(hostEnd)}`;
}
