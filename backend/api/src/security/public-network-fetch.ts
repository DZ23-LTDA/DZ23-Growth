import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import { Agent, fetch as undiciFetch } from 'undici';
import type { RequestInit as UndiciRequestInit } from 'undici';

import { isPublicIpAddress } from './ip-address-policy.js';

type Address = { address: string; family: 4 | 6 };
type Resolver = (hostname: string) => Promise<Address[]>;

const dispatcherTtlMs = 15 * 60 * 1000;
/** Teto da guarda de conexões. Sem ele, quem informa endereço (aplicativo OAuth, aviso de saída) faria a memória crescer sem fim. */
export const MAX_PINNED_DISPATCHERS = 500;
const dispatchers = new Map<string, { agent: Agent; expiresAt: number }>();
const nativeFetch = globalThis.fetch;

export class PublicNetworkTargetError extends Error {
  readonly code = 'PUBLIC_NETWORK_TARGET_REJECTED';

  constructor(message = 'Outbound request target must resolve only to public addresses.') {
    super(message);
    this.name = 'PublicNetworkTargetError';
  }
}

export async function fetchPinnedPublicUrl(
  input: string | URL,
  init: RequestInit = {},
  fetchOverride?: typeof fetch,
): Promise<Response> {
  const url = input instanceof URL ? input : new URL(input);
  if (fetchOverride && fetchOverride !== nativeFetch) {
    return fetchOverride(input, init);
  }

  const dispatcher = await getPinnedPublicDispatcher(url);
  return undiciFetch(url, ({
    ...init,
    dispatcher,
  }) as unknown as UndiciRequestInit) as unknown as Promise<Response>;
}

export async function resolvePublicAddresses(
  hostname: string,
  resolver: Resolver = resolveHostname,
): Promise<Address[]> {
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily as 4 | 6 }]
    : await resolver(hostname);

  if (addresses.length === 0 || addresses.some((item) => !isPublicAddress(item.address, item.family))) {
    throw new PublicNetworkTargetError();
  }
  return addresses;
}

// A mesma regra da URL de integração (ip-address-policy.ts), aplicada a cada IP resolvido: cobre
// CGNAT, IPv4 embutido em IPv6 (::ffff:, ::a.b.c.d, 64:ff9b::/96, 2002::/16) e Teredo.
export function isPublicAddress(address: string, family: 4 | 6): boolean {
  return isIP(address) === family && isPublicIpAddress(address);
}

export function selectPreferredPublicAddress(addresses: readonly Address[]): Address {
  const selected = addresses.find((item) => item.family === 4) ?? addresses[0];
  if (!selected) throw new PublicNetworkTargetError();
  return selected;
}

export async function getPinnedPublicDispatcher(
  url: URL,
  resolver: Resolver = resolveHostname,
  now = Date.now(),
): Promise<Agent> {
  const key = url.origin;
  const cached = dispatchers.get(key);
  if (cached && cached.expiresAt > now) return cached.agent;

  const addresses = await resolvePublicAddresses(url.hostname, resolver);
  const selected = selectPreferredPublicAddress(addresses);
  const agent = new Agent({
    connect: {
      lookup: ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
        if (options?.all) {
          callback(null, [selected]);
          return;
        }
        callback(null, selected.address, selected.family);
      }) as never,
    },
  });
  // Apagar antes de gravar põe a origem renovada no fim da fila; o primeiro é sempre o que vence antes.
  dispatchers.delete(key);
  for (const [oldKey, old] of dispatchers) {
    if (dispatchers.size < MAX_PINNED_DISPATCHERS && old.expiresAt > now) break;
    dispatchers.delete(oldKey);
    void old.agent.close().catch(() => {});
  }
  dispatchers.set(key, { agent, expiresAt: now + dispatcherTtlMs });
  // Closing a replaced dispatcher is best effort; a rejection here must not
  // reach the process-level handler.
  if (cached) void cached.agent.close().catch(() => {});
  return agent;
}

async function resolveHostname(hostname: string): Promise<Address[]> {
  try {
    const records = await dnsLookup(hostname, { all: true, verbatim: true });
    return records.map((record) => ({ address: record.address, family: record.family as 4 | 6 }));
  } catch (error) {
    throw new PublicNetworkTargetError(error instanceof Error ? error.message : undefined);
  }
}
