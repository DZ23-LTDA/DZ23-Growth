/**
 * Portão em processo das travas de limite (F0-D6d, auditoria Codex da D6c).
 *
 * `withUsageLock` segura uma conexão do pool (pg_advisory_xact_lock na transação)
 * enquanto o corpo — contar membros, gravar o convite — usa outras conexões do
 * mesmo pool por outros serviços. Passar a transação para o corpo exigiria que
 * membros, usuários e convites aceitassem a transação da cobrança; em vez disso,
 * o portão garante o mesmo efeito (nunca esgotar o pool):
 *
 *   1. mesma chave (empresa + limite) espera em fila na memória, sem conexão: só
 *      a primeira do processo pega conexão e trava no banco;
 *   2. no máximo `maxHolders` travas ao mesmo tempo no processo, sempre menos que
 *      o pool: sobra conexão para o corpo de quem já tem a trava andar.
 *
 * A trava no banco continua valendo entre processos (cada processo tem o próprio
 * pool e o próprio portão).
 */
export class UsageLockGate {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly waiting: Array<() => void> = [];
  private holders = 0;

  constructor(readonly maxHolders: number) {
    if (!Number.isInteger(maxHolders) || maxHolders < 1) throw new Error('USAGE_LOCK_GATE_INVALID_SIZE');
  }

  /** Quantas travas cabem com um pool de `poolMax` conexões: metade, ao menos 1. */
  static forPool(poolMax: number): UsageLockGate {
    return new UsageLockGate(Math.max(1, Math.floor(poolMax / 2)));
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => mine);
    this.tails.set(key, tail);
    try {
      await previous;
      await this.acquire();
      try {
        return await fn();
      } finally {
        this.releaseSlot();
      }
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  private async acquire(): Promise<void> {
    if (this.holders < this.maxHolders) {
      this.holders += 1;
      return;
    }
    await new Promise<void>((resolve) => { this.waiting.push(resolve); });
  }

  private releaseSlot(): void {
    const next = this.waiting.shift();
    // A vaga passa direto para quem espera (holders não muda).
    if (next) next();
    else this.holders -= 1;
  }
}
