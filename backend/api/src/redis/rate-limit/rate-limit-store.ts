export type RateLimitHit = {
  count: number;
  resetAt: Date;
};

export interface RateLimitStore {
  hit(key: string, windowMs: number): Promise<RateLimitHit>;
  reset(key: string): Promise<void>;
}

export class RedisRateLimitStore implements RateLimitStore {
  async hit(_key: string, windowMs: number): Promise<RateLimitHit> {
    return {
      count: 0,
      resetAt: new Date(Date.now() + windowMs),
    };
  }

  async reset(_key: string): Promise<void> {}
}
