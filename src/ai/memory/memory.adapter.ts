export interface MemoryAdapter {
  remember(key: string, value: unknown): Promise<void>;
  recall<T = unknown>(key: string): Promise<T | null>;
}

export class InMemoryAdapter implements MemoryAdapter {
  private store = new Map<string, unknown>();
  async remember(key: string, value: unknown) {
    this.store.set(key, value);
  }
  async recall<T = unknown>(key: string) {
    return (this.store.get(key) as T) ?? null;
  }
}
