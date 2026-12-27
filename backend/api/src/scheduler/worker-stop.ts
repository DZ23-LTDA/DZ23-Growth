/**
 * PEND-306: parada limpa dos programas de fundo. O `SIGTERM` espera a rodada em curso antes de fechar o banco, com um
 * limite que cabe na tolerância do contêiner (60 s). O que passar do limite volta pela trava vencida.
 */
export const WORKER_STOP_LIMIT_MS = 50_000;

export function createInFlight(): { track<T>(work: Promise<T>): Promise<T>; drain(limitMs?: number): Promise<boolean> } {
  const running = new Set<Promise<unknown>>();
  return {
    track(work) {
      running.add(work);
      const done = (): void => { running.delete(work); };
      work.then(done, done);
      return work;
    },
    /** `true` quando tudo terminou dentro do limite. */
    async drain(limitMs = WORKER_STOP_LIMIT_MS) {
      let timer: NodeJS.Timeout | undefined;
      const finished = await Promise.race([
        Promise.allSettled([...running]).then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), limitMs); }),
      ]);
      clearTimeout(timer);
      return finished;
    },
  };
}
