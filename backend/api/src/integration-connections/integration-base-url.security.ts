import { isDeniedIpLiteral } from '../security/ip-address-policy.js';
import { IntegrationConnectionError } from './integration-connection.errors.js';

function isInternalHost(hostname: string): boolean {
  // F0-B7: "localhost." (nome absoluto, com ponto final) resolve para o mesmo host que "localhost".
  const lower = hostname.toLowerCase().replace(/\.+$/u, '');
  return lower === 'localhost' || lower.endsWith('.localhost') || isDeniedIpLiteral(lower);
}

export function assertSafeIntegrationBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new IntegrationConnectionError('INTEGRATION_BASE_URL_INVALID', 'Integration base URL is invalid.', 400, { cause: error });
  }
  // new URL já normaliza 2130706433, 0x7f000001, 0177.0.0.1 e 127.1 para 127.0.0.1, e
  // [::ffff:127.0.0.1] para [::ffff:7f00:1]; a regra de rede decide sobre a forma normalizada.
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || isInternalHost(url.hostname)) {
    throw new IntegrationConnectionError('INTEGRATION_BASE_URL_UNSAFE', 'Integration base URL must use HTTPS and a public host.', 400);
  }
  return url.toString().replace(/\/$/u, '');
}
