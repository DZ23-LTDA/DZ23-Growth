/**
 * F7-ON-AUTO: um laço do programa contínuo. `overlap: false`: a rodada que chega com a anterior ainda em curso não começa. O preparo do emissor precisa
 * disso, porque o limite de tempo e de conferências dele é por rodada.
 */
export interface WorkerLoop<Job> {
  name: string;
  jobs: readonly Job[];
  overlap: boolean;
}

export function loopRound(loop: Pick<WorkerLoop<unknown>, 'overlap'>, run: () => Promise<unknown>): () => Promise<void> {
  let busy = false;
  return async () => {
    if (busy && !loop.overlap) return;
    busy = true;
    await run().finally(() => { busy = false; });
  };
}
