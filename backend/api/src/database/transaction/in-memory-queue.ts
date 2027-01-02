/** O par em memória de `withTenantScopeThen`: quem pede o mesmo assunto espera a ação de quem pediu antes acabar. */
export function inMemoryQueue(): <T>(work: (queue: (subject: string) => Promise<void>) => Promise<T>) => Promise<T> {
  const last = new Map<string, Promise<void>>();
  return async (work) => {
    const releases: Array<() => void> = [];
    try {
      return await work(async (subject) => {
        const before = last.get(subject) ?? Promise.resolve();
        last.set(subject, new Promise<void>((resolve) => { releases.push(resolve); }).then(() => before));
        await before;
      });
    } finally {
      for (const release of releases) release();
    }
  };
}
