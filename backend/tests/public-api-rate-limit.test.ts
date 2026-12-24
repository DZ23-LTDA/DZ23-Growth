import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PUBLIC_API_LIMITS, MemoryRateWindowStore, RedisRateWindowStore, SharedRateLimiter, addressWindow, callWindows } from '../api/src/public-api/v1/rate-limit.js';

import type { PublicApiLimits, RateWindowStore } from '../api/src/public-api/v1/rate-limit.js';

/*
 * F7-C2 (REQ-F7-033; R-F7-02 e R-F7-45): limites por credencial e por empresa, somados entre as instâncias. O Redis de verdade está em
 * f7-api-v1.integration.test.ts; aqui a mesma conta em memória, com relógio na mão.
 */
const COMPANY = '11111111-1111-4111-8111-111111111111';
const failing: RateWindowStore = { consume: async () => { throw new Error('redis fora'); } };

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}
const windows = (credential = 'chave:a', write = false, limits: PublicApiLimits = DEFAULT_PUBLIC_API_LIMITS) => callWindows({ companyId: COMPANY, credential }, limits, write);

async function count(limiter: SharedRateLimiter, times: number, ask: () => ReturnType<typeof windows>): Promise<number> {
  let allowed = 0;
  for (let index = 0; index < times; index += 1) if ((await limiter.consume(ask())).allowed) allowed += 1;
  return allowed;
}

describe('F7-C2: janelas de uso', () => {
  it('os limites aprovados: 60 por chave, 300 por empresa e 20 escritas por chave, por minuto', () => {
    expect(DEFAULT_PUBLIC_API_LIMITS).toMatchObject({ perCredential: 60, perCompany: 300, writesPerCredential: 20 });
  });

  it('limite de 3 por minuto: a 4ª é recusada com a espera, e volta a passar no minuto seguinte', async () => {
    const time = clock();
    const limiter = new SharedRateLimiter(new MemoryRateWindowStore(time.now), { now: time.now });
    const ask = () => windows('chave:a', false, { ...DEFAULT_PUBLIC_API_LIMITS, perCredential: 3 });
    expect([await limiter.consume(ask()), await limiter.consume(ask()), await limiter.consume(ask())].map(({ remaining }) => remaining)).toEqual([2, 1, 0]);
    time.advance(20_000);
    expect(await limiter.consume(ask())).toEqual({ allowed: false, limit: 3, remaining: 0, resetSeconds: 40, degraded: false });
    time.advance(40_000);
    expect((await limiter.consume(ask())).allowed).toBe(true);
  });

  it('duas instâncias somam no mesmo armazenamento', async () => {
    const store = new MemoryRateWindowStore();
    const [one, two] = [new SharedRateLimiter(store), new SharedRateLimiter(store)];
    const ask = () => windows('chave:a', false, { ...DEFAULT_PUBLIC_API_LIMITS, perCredential: 3 });
    expect((await one.consume(ask())).allowed && (await two.consume(ask())).allowed && (await one.consume(ask())).allowed).toBe(true);
    expect((await two.consume(ask())).allowed).toBe(false);
    expect((await one.consume(ask())).allowed).toBe(false);
  });

  it('61ª da chave, 301ª da empresa (várias chaves) e 21ª escrita são recusadas', async () => {
    const fresh = () => new SharedRateLimiter(new MemoryRateWindowStore());
    expect(await count(fresh(), 61, () => windows())).toBe(60);
    let turn = 0;
    expect(await count(fresh(), 301, () => windows(`chave:${(turn += 1) % 10}`))).toBe(300);
    const limiter = fresh();
    expect(await count(limiter, 21, () => windows('chave:a', true))).toBe(20);
    // A leitura continua: só a janela de escrita encheu, e a escrita recusada não gastou as outras.
    expect(await limiter.consume(windows())).toMatchObject({ allowed: true, limit: 60, remaining: 39 });
  });

  it('chamada recusada não gasta a janela da empresa', async () => {
    const limiter = new SharedRateLimiter(new MemoryRateWindowStore());
    await count(limiter, 200, () => windows('chave:barulhenta'));
    expect(await count(limiter, 300, () => windows(`chave:${Math.random()}`))).toBe(240);
  });

  it('Redis fora nunca vira "sem limite": cada processo conta sozinho com um terço, avisa e volta ao Redis', async () => {
    const time = clock();
    const store = { consume: vi.fn(failing.consume) };
    const onDegraded = vi.fn();
    const limiter = new SharedRateLimiter(store, { now: time.now, onDegraded });
    expect(await count(limiter, 61, () => windows())).toBe(20);
    expect(await limiter.consume(windows())).toMatchObject({ allowed: false, limit: 20, degraded: true });
    // Não insiste no Redis a cada chamada.
    expect(store.consume).toHaveBeenCalledTimes(1);
    expect(onDegraded).toHaveBeenCalledTimes(1);
    time.advance(5_001);
    store.consume.mockImplementation((...input: Parameters<RateWindowStore['consume']>) => new MemoryRateWindowStore(time.now).consume(...input));
    expect(await limiter.consume(windows())).toMatchObject({ allowed: true, limit: 60, degraded: false });
  });

  it('limite de 1 ou 2 com o Redis fora ainda deixa passar uma, nunca todas', async () => {
    const limiter = new SharedRateLimiter(failing);
    expect(await count(limiter, 5, () => [{ key: 'k', limit: 1 }])).toBe(1);
  });

  it('quem já tem a própria conta local recebe null com o Redis fora', async () => {
    expect(await new SharedRateLimiter(failing).consumeShared(windows())).toBeNull();
    const redis = { consumeWindows: vi.fn(async () => ({ blocked: null, windows: [{ used: 1, resetMs: 60_000 }] })) };
    expect(await new SharedRateLimiter(new RedisRateWindowStore(redis)).consumeShared([{ key: 'k', limit: 2 }])).toMatchObject({ allowed: true, remaining: 1, resetSeconds: 60 });
    expect(redis.consumeWindows).toHaveBeenCalledWith([{ key: 'k', limit: 2 }], 60_000, 1);
  });

  it('a chave no Redis nunca leva o endereço de rede, e as da mesma empresa caem juntas', () => {
    expect(addressWindow('api-recusa', '203.0.113.9', 5).key).toMatch(/^dz23:uso:api-recusa:[0-9a-f]{32}$/u);
    expect(windows('chave:a', true).every(({ key }) => key.includes(`{${COMPANY}}`))).toBe(true);
  });
});
