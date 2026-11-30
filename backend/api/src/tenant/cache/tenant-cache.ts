export interface TenantCache<TValue> {
  get(key: string): Promise<TValue | undefined>;
  set(key: string, value: TValue, ttlSeconds?: number): Promise<void>;
  invalidate(key: string): Promise<void>;
}

type CacheEntry<TValue> = {
  value: TValue;
  expiresAt?: number;
};

export class InMemoryTenantCache<TValue> implements TenantCache<TValue> {
  private readonly values = new Map<string, CacheEntry<TValue>>();

  async get(key: string): Promise<TValue | undefined> {
    const entry = this.values.get(key);
    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      this.values.delete(key);
      return undefined;
    }

    return entry.value;
  }

  async set(key: string, value: TValue, ttlSeconds?: number): Promise<void> {
    this.values.set(key, {
      value,
      ...(typeof ttlSeconds === 'number' ? { expiresAt: Date.now() + ttlSeconds * 1000 } : {}),
    });
  }

  async invalidate(key: string): Promise<void> {
    this.values.delete(key);
  }
}
