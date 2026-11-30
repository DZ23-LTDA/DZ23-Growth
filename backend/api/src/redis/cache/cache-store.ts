export type CacheSetOptions = {
  ttlSeconds?: number;
};

export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: CacheSetOptions): Promise<void>;
  delete(key: string): Promise<void>;
}

export class RedisCacheStore implements CacheStore {
  async get(_key: string): Promise<string | null> {
    return null;
  }

  async set(_key: string, _value: string, _options?: CacheSetOptions): Promise<void> {}

  async delete(_key: string): Promise<void> {}
}
