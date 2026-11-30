import { describe, expect, it, vi } from 'vitest';

import {
  PublicNetworkTargetError,
  fetchPinnedPublicUrl,
  getPinnedPublicDispatcher,
  isPublicAddress,
  resolvePublicAddresses,
  selectPreferredPublicAddress,
} from '../api/src/security/public-network-fetch.js';

describe('pinned public-network fetch policy', () => {
  it.each([
    ['127.0.0.1', 4],
    ['169.254.169.254', 4],
    ['10.0.0.1', 4],
    ['100.64.0.1', 4],
    ['192.168.1.1', 4],
    ['::1', 6],
    ['fc00::1', 6],
    ['fe80::1', 6],
    ['::ffff:127.0.0.1', 6],
  ] as const)('rejects non-public address %s', (address, family) => {
    expect(isPublicAddress(address, family)).toBe(false);
  });

  it('accepts routable public addresses', () => {
    expect(isPublicAddress('1.1.1.1', 4)).toBe(true);
    expect(isPublicAddress('2606:4700:4700::1111', 6)).toBe(true);
  });

  it('fails closed when any DNS answer is private', async () => {
    const resolver = vi.fn(async () => [
      { address: '1.1.1.1', family: 4 as const },
      { address: '169.254.169.254', family: 4 as const },
    ]);

    await expect(resolvePublicAddresses('rebind.example', resolver)).rejects.toBeInstanceOf(PublicNetworkTargetError);
  });

  it('returns the exact validated addresses that will be pinned by the dispatcher', async () => {
    const records = [
      { address: '1.1.1.1', family: 4 as const },
      { address: '2606:4700:4700::1111', family: 6 as const },
    ];
    await expect(resolvePublicAddresses('safe.example', async () => records)).resolves.toEqual(records);
  });

  it('prefers one validated IPv4 address when a provider also advertises IPv6', () => {
    expect(selectPreferredPublicAddress([
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '1.1.1.1', family: 4 },
    ])).toEqual({ address: '1.1.1.1', family: 4 });
  });

  it('keeps IPv6 support when it is the only validated family', () => {
    expect(selectPreferredPublicAddress([
      { address: '2606:4700:4700::1111', family: 6 },
    ])).toEqual({ address: '2606:4700:4700::1111', family: 6 });
  });

  it('uses an explicitly injected fetch client without changing its request contract', async () => {
    const response = new Response('ok');
    const fetcher = vi.fn<typeof fetch>(async () => response);
    await expect(fetchPinnedPublicUrl('https://provider.example/path', { method: 'GET' }, fetcher)).resolves.toBe(response);
    expect(fetcher).toHaveBeenCalledWith('https://provider.example/path', { method: 'GET' });
  });

  it('caches a dispatcher for a validated origin and replaces it after expiry', async () => {
    const resolver = vi.fn(async () => [{ address: '1.1.1.1', family: 4 as const }]);
    const url = new URL('https://cache-policy.example/resource');
    const first = await getPinnedPublicDispatcher(url, resolver, 1);
    const cached = await getPinnedPublicDispatcher(url, resolver, 2);
    const replaced = await getPinnedPublicDispatcher(url, resolver, 15 * 60 * 1000 + 2);

    expect(cached).toBe(first);
    expect(replaced).not.toBe(first);
    expect(resolver).toHaveBeenCalledTimes(2);
    await replaced.close();
  });

  it('rejects a private literal without consulting DNS', async () => {
    const resolver = vi.fn(async () => [{ address: '1.1.1.1', family: 4 as const }]);
    await expect(resolvePublicAddresses('127.0.0.1', resolver)).rejects.toBeInstanceOf(PublicNetworkTargetError);
    expect(resolver).not.toHaveBeenCalled();
  });
});
