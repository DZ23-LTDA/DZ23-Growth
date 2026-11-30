export type LockHandle = {
  key: string;
  token: string;
  expiresAt: Date;
};

export interface DistributedLock {
  acquire(key: string, ttlMs: number): Promise<LockHandle | null>;
  release(handle: LockHandle): Promise<void>;
}

export class RedisDistributedLock implements DistributedLock {
  async acquire(_key: string, _ttlMs: number): Promise<LockHandle | null> {
    return null;
  }

  async release(_handle: LockHandle): Promise<void> {}
}
