/**
 * F7-C2 (REQ-F7-033 e 034; R-F7-02 e R-F7-45): limite de uso por janelas fixas de 1 minuto, somado entre todos os processos no Redis.
 *
 * Serve à API v1, ao servidor OAuth e, na C3, ao MCP. Redis fora do ar NUNCA vira "sem limite": cada processo passa a contar sozinho com um
 * terço do limite, e volta ao Redis poucos segundos depois. Chamada recusada não gasta janela nenhuma.
 */
import { createHash } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import type { RedisService } from '../../redis/redis.service.js';

export interface RateWindow {
  key: string;
  limit: number;
}

export interface RateAnswer {
  /** Posição da janela cheia; `null` = passou. */
  blocked: number | null;
  windows: Array<{ used: number; resetMs: number }>;
}

export interface RateWindowStore {
  consume(windows: readonly RateWindow[], windowMs: number, cost: 0 | 1): Promise<RateAnswer>;
}

export interface RateDecision {
  allowed: boolean;
  /** Da janela que recusou ou, se passou, da mais perto de encher. */
  limit: number;
  remaining: number;
  resetSeconds: number;
  /** Contado só neste processo, com o limite reduzido. */
  degraded: boolean;
}

export interface PublicApiLimits {
  perCredential: number;
  perCompany: number;
  writesPerCredential: number;
  /** Credencial recusada, por endereço de rede. Não atrapalha quem usa credencial boa no mesmo endereço (integradores têm muitos clientes atrás de um). */
  failuresPerAddress: number;
}

/** R-F7-02. O ambiente pode mudar (ver a junção em `app.ts`). */
export const DEFAULT_PUBLIC_API_LIMITS: PublicApiLimits = Object.freeze({ perCredential: 60, perCompany: 300, writesPerCredential: 20, failuresPerAddress: 120 });

export const RATE_WINDOW_MS = 60_000;
const REDIS_PAUSE_MS = 5_000;
const LOCAL_SHARE = 3;
const MEMORY_KEYS_MAX = 20_000;

export class RedisRateWindowStore implements RateWindowStore {
  constructor(private readonly redis: Pick<RedisService, 'consumeWindows'>) {}

  consume(windows: readonly RateWindow[], windowMs: number, cost: 0 | 1): Promise<RateAnswer> {
    return this.redis.consumeWindows(windows, windowMs, cost);
  }
}

/** A mesma conta dentro de um processo: reserva de quando o Redis cai, e loja dos testes. */
export class MemoryRateWindowStore implements RateWindowStore {
  private readonly entries = new Map<string, { used: number; endsAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async consume(windows: readonly RateWindow[], windowMs: number, cost: 0 | 1): Promise<RateAnswer> {
    const now = this.now();
    this.sweep(now);
    const live = windows.map(({ key }) => {
      const entry = this.entries.get(key);
      return entry && entry.endsAt > now ? entry : { used: 0, endsAt: now + windowMs };
    });
    const full = windows.findIndex(({ limit }, index) => live[index]!.used >= limit);
    if (full < 0 && cost === 1) windows.forEach(({ key }, index) => {
      live[index]!.used += 1;
      this.entries.set(key, live[index]!);
    });
    return { blocked: full < 0 ? null : full, windows: live.map(({ used, endsAt }) => ({ used, resetMs: used === 0 ? 0 : endsAt - now })) };
  }

  private sweep(now: number): void {
    if (this.entries.size < MEMORY_KEYS_MAX) return;
    for (const [key, { endsAt }] of this.entries) if (endsAt <= now) this.entries.delete(key);
    // Cheia de janelas vivas: sai a mais antiga. A memória não cresce sem fim e a conta das outras continua.
    while (this.entries.size >= MEMORY_KEYS_MAX) this.entries.delete(this.entries.keys().next().value!);
  }
}

export class SharedRateLimiter {
  private readonly local: MemoryRateWindowStore;
  private readonly now: () => number;
  private pausedUntil = 0;

  constructor(private readonly store: RateWindowStore, options: { now?: () => number; onDegraded?: (error: unknown) => void } = {}) {
    this.now = options.now ?? Date.now;
    this.local = new MemoryRateWindowStore(this.now);
    this.onDegraded = options.onDegraded;
  }

  private readonly onDegraded: ((error: unknown) => void) | undefined;

  /** `cost` 0 só pergunta se ainda cabe. */
  async consume(windows: readonly RateWindow[], cost: 0 | 1 = 1): Promise<RateDecision> {
    const shared = await this.consumeShared(windows, cost);
    if (shared) return shared;
    const reduced = windows.map(({ key, limit }) => ({ key, limit: Math.max(1, Math.floor(limit / LOCAL_SHARE)) }));
    return decisionOf(reduced, await this.local.consume(reduced, RATE_WINDOW_MS, cost), true);
  }

  /** Só a conta somada entre os processos; `null` = o Redis não respondeu. Para quem já tem a própria conta local (servidor OAuth). */
  async consumeShared(windows: readonly RateWindow[], cost: 0 | 1 = 1): Promise<RateDecision | null> {
    if (this.now() < this.pausedUntil) return null;
    try {
      return decisionOf(windows, await this.store.consume(windows, RATE_WINDOW_MS, cost), false);
    } catch (error) {
      this.pausedUntil = this.now() + REDIS_PAUSE_MS;
      this.onDegraded?.(error);
      return null;
    }
  }
}

function decisionOf(windows: readonly RateWindow[], answer: RateAnswer, degraded: boolean): RateDecision {
  const states = windows.map(({ limit }, index) => ({
    limit, remaining: Math.max(0, limit - answer.windows[index]!.used), resetSeconds: Math.max(1, Math.ceil((answer.windows[index]!.resetMs || RATE_WINDOW_MS) / 1000)),
  }));
  const shown = answer.blocked === null ? states.reduce((least, state) => (state.remaining < least.remaining ? state : least)) : { ...states[answer.blocked]!, remaining: 0 };
  return { allowed: answer.blocked === null, ...shown, degraded };
}

/** Janelas de uma chamada. As chaves de uma empresa ficam juntas (`{empresa}`) para a conta ser uma só no Redis. */
export function callWindows(caller: { companyId: string; credential: string }, limits: PublicApiLimits, write: boolean): RateWindow[] {
  const base = `dz23:uso:{${caller.companyId}}`;
  return [
    { key: `${base}:credencial:${caller.credential}`, limit: limits.perCredential },
    { key: `${base}:empresa`, limit: limits.perCompany },
    ...(write ? [{ key: `${base}:escrita:${caller.credential}`, limit: limits.writesPerCredential }] : []),
  ];
}

/** O endereço de rede entra só como resumo. */
export function addressWindow(purpose: string, address: string, limit: number): RateWindow {
  return { key: `dz23:uso:${purpose}:${createHash('sha256').update(address || 'desconhecido').digest('hex').slice(0, 32)}`, limit };
}

const limiters = new WeakMap<object, SharedRateLimiter>();

/** Um limitador por app, sobre o Redis dele. */
export function sharedRateLimiterOf(app: FastifyInstance): SharedRateLimiter {
  let limiter = limiters.get(app.server);
  if (!limiter) {
    limiter = new SharedRateLimiter(new RedisRateWindowStore(app.redis), { onDegraded: () => app.log.warn({ event: 'usage_limit_degraded' }, 'Redis fora: o limite de uso passou a valer por processo, reduzido') });
    limiters.set(app.server, limiter);
  }
  return limiter;
}
