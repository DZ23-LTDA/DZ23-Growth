/**
 * F7-A5: endereço de retorno (redirect), emissor e recurso.
 *
 * O retorno é comparado caractere por caractere, sem normalizar (OAuth 2.1 §4.1.1). A ÚNICA diferença aceita é a porta do IP
 * de loopback (`http://127.0.0.1` e `http://[::1]`), que a especificação obriga a aceitar (§8.4.2) porque o aplicativo de
 * computador abre uma porta livre na hora. `localhost` escrito por nome não entra nessa exceção: exige a porta idêntica.
 */

const MAX_URI_LENGTH = 2048;
/** ASCII visível, sem espaço, barra invertida nem aspas: evita que o navegador leia um endereço diferente do conferido. */
const SAFE_URI = /^[\x21\x23-\x26\x28-\x3b\x3d\x3f-\x5b\x5d\x5f\x61-\x7a\x7e]+$/u;
const LOOPBACK_IP = /^(http:\/\/(?:127\.0\.0\.1|\[::1\]))(?::\d{1,5})?([/?].*)?$/u;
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
  if (!url || value.includes('#') || url.username || url.password || !url.hostname) return false;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHostname(url.hostname))) return false;
  return !RESPONSE_PARAMS.some((name) => url.searchParams.has(name));
}

function withoutLoopbackPort(value: string): string | null {
  const match = LOOPBACK_IP.exec(value);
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
  const match = /^([A-Za-z]+:\/\/[^/?]+)(.*)$/u.exec(value);
  return match ? `${match[1]!.toLowerCase()}${match[2]}` : null;
}
