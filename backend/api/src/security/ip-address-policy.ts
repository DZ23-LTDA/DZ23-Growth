// Regra única de rede para chamadas de saída (SSRF): vale para o IP literal da URL informada e para
// cada IP que o DNS devolve antes da conexão (public-network-fetch.ts). O navegador repete esta
// regra em src/components/integrations/ip-address-policy.ts; um teste garante que as duas não se
// afastem. Sem dependência de node:net para o mesmo código rodar nos dois lados.

export const DENIED_IPV4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

// Faixas IPv6 recusadas por inteiro, inclusive as de tradução que embutem IPv4 (::/96 compatível,
// NAT64 64:ff9b::/96 e 64:ff9b:1::/48, 6to4 2002::/16 e Teredo 2001::/32). Só o IPv4 mapeado
// (::ffff:0:0/96 e ::ffff:0:0:0/96) é decidido pelo IPv4 de dentro, com a lista acima.
export const DENIED_IPV6_RANGES: ReadonlyArray<readonly [string, number]> = [
  ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
];

function parseIpv4(value: string): number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/u.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    bytes.push(byte);
  }
  return bytes;
}

function parseIpv6(value: string): number[] | null {
  let text = value.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (!text.includes(':')) return null;
  const lastColon = text.lastIndexOf(':');
  const last = text.slice(lastColon + 1);
  if (last.includes('.')) {
    const ipv4 = parseIpv4(last);
    if (!ipv4) return null;
    const hex = (high: number, low: number) => ((high << 8) | low).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hex(ipv4[0] ?? 0, ipv4[1] ?? 0)}:${hex(ipv4[2] ?? 0, ipv4[3] ?? 0)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toGroups = (half: string) => (half === '' ? [] : half.split(':'));
  const head = toGroups(halves[0] ?? '');
  const rest = halves.length === 2 ? toGroups(halves[1] ?? '') : [];
  if ([...head, ...rest].some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) return null;
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array.from({ length: missing }, () => '0'), ...rest];
  return groups.flatMap((group) => {
    const number = Number.parseInt(group, 16);
    return [number >> 8, number & 0xff];
  });
}

function inRange(bytes: readonly number[], network: readonly number[], prefix: number): boolean {
  for (let bit = 0; bit < prefix; bit += 1) {
    const index = bit >> 3;
    const mask = 0x80 >> (bit & 7);
    if (((bytes[index] ?? 0) & mask) !== ((network[index] ?? 0) & mask)) return false;
  }
  return true;
}

function isDeniedIpv4(bytes: readonly number[]): boolean {
  return DENIED_IPV4_RANGES.some(([network, prefix]) => inRange(bytes, parseIpv4(network) ?? [], prefix));
}

function zeros(bytes: readonly number[], from: number, to: number): boolean {
  return bytes.slice(from, to).every((byte) => byte === 0);
}

function embeddedIpv4(bytes: readonly number[]): number[] | null {
  if (zeros(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12);
  if (zeros(bytes, 0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && zeros(bytes, 10, 12)) return bytes.slice(12);
  return null;
}

function isDeniedIpv6(bytes: readonly number[]): boolean {
  if (DENIED_IPV6_RANGES.some(([network, prefix]) => inRange(bytes, parseIpv6(network) ?? [], prefix))) return true;
  const ipv4 = embeddedIpv4(bytes);
  return ipv4 ? isDeniedIpv4(ipv4) : false;
}

/** true quando o texto é um IP literal (v4 ou v6, com ou sem colchetes) de rede interna/reservada. */
export function isDeniedIpLiteral(host: string): boolean {
  const value = host.replace(/^\[|\]$/gu, '');
  const ipv4 = parseIpv4(value);
  if (ipv4) return isDeniedIpv4(ipv4);
  const ipv6 = parseIpv6(value);
  return ipv6 ? isDeniedIpv6(ipv6) : false;
}

/** true só para um IP literal válido e roteável publicamente. */
export function isPublicIpAddress(address: string): boolean {
  const value = address.replace(/^\[|\]$/gu, '');
  if (!parseIpv4(value) && !parseIpv6(value)) return false;
  return !isDeniedIpLiteral(value);
}
