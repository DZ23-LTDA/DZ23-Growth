/**
 * As vagas de quem segura uma trava depois do COMMIT (`withTenantScopeThen`): poucas por empresa, para o provedor lento de uma não parar as
 * outras. Quem não consegue vaga a tempo recebe uma resposta clara, nunca um erro interno.
 */
export const HOLD_PER_COMPANY = 2;
export const HOLD_WAIT_MS = 15_000;

export class HoldSlotsBusyError extends Error {
  readonly code = 'EXTERNAL_ACTION_BUSY';
  readonly statusCode = 503;
  readonly expose = true;
  readonly responseHeaders = { 'Retry-After': '10' };

  constructor() {
    super('Há outros envios ou consultas em andamento e este ainda não começou. Espere alguns segundos e tente de novo.');
    this.name = 'HoldSlotsBusyError';
  }
}

export class HoldSlots {
  private readonly busy = new Map<string, number>();
  private readonly queues = new Map<string, Array<() => void>>();

  constructor(private readonly perKey = HOLD_PER_COMPANY, private readonly waitMs = HOLD_WAIT_MS) {}

  /** Devolve a função que libera a vaga (uma vez só). Quem chegou primeiro é atendido primeiro. */
  async take(key: string): Promise<() => void> {
    const inUse = this.busy.get(key) ?? 0;
    if (inUse < this.perKey) this.busy.set(key, inUse + 1);
    else await this.wait(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queues.get(key)?.shift();
      // A vaga passa direto para o próximo: ninguém fura a fila.
      if (next) { next(); return; }
      this.queues.delete(key);
      const left = (this.busy.get(key) ?? 1) - 1;
      if (left > 0) this.busy.set(key, left); else this.busy.delete(key);
    };
  }

  private wait(key: string): Promise<void> {
    const queue = this.queues.get(key) ?? [];
    this.queues.set(key, queue);
    return new Promise((resolve, reject) => {
      const serve = (): void => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        queue.splice(queue.indexOf(serve), 1);
        reject(new HoldSlotsBusyError());
      }, this.waitMs);
      queue.push(serve);
    });
  }
}
