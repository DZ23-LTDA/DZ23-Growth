import { BlockList, isIP } from 'node:net';

import type { AppEnv } from '../config/env.js';
import type { IncomingHttpHeaders } from 'node:http';

const plain = (address: string) => address.toLowerCase().replace(/^::ffff:(?=\d+\.)/u, '');
const family = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4');

/**
 * Com a camada de proteção (CDN/WAF) na frente do proxy, o endereço que chega ao servidor é o da borda dela, dividido por clientes que
 * não se conhecem. O cabeçalho com o endereço do cliente só vale quando `ip` (quem conectou ou, vindo do proxy configurado em
 * TRUST_PROXY_*, quem conectou nele) está nas faixas da camada. Fora disso, undefined: fica o endereço de quem conectou.
 */
export function cdnClientAddress(env: Pick<AppEnv, 'TRUST_CDN_RANGES' | 'TRUST_CDN_CLIENT_HEADER'>):
  ((ip: string, headers: IncomingHttpHeaders) => string | undefined) | undefined {
  if (env.TRUST_CDN_RANGES.length === 0) return undefined;
  const edges = new BlockList();
  for (const range of env.TRUST_CDN_RANGES) {
    const [network, prefix] = range.split('/') as [string, string];
    edges.addSubnet(network, Number(prefix), family(network));
  }
  return (ip, headers) => {
    const edge = plain(ip);
    if (isIP(edge) === 0 || !edges.check(edge, family(edge))) return undefined;
    const client = headers[env.TRUST_CDN_CLIENT_HEADER];
    return typeof client === 'string' && isIP(client) !== 0 && !client.includes('%') ? client : undefined;
  };
}
