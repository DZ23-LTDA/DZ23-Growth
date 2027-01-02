import type { PoolClient } from 'pg';

/**
 * A conexão que segura uma trava consultiva sem transação aberta. O banco só solta a trava quando a conexão acaba, e uma máquina congelada ou sem
 * rede não fecha a dela. Por isso o banco encerra sozinho a que fica calada por HELD_IDLE_MS. Enquanto o trabalho corre, um sinal a cada
 * HELD_BEAT_MS diz que a máquina está viva: trabalho demorado não perde a trava.
 */
export const HELD_IDLE_MS = 10_000;
const HELD_BEAT_MS = 3_000;
/** Soltar também tem prazo: sem resposta, a conexão é descartada, com a trava dela. */
const HELD_RELEASE_MS = 5_000;
/** Confirmar a trava também: a resposta que demora mais que isto não serve para agir. */
const HELD_CONFIRM_MS = 2_000;

/** A trava caiu, ou não deu para confirmar: o que dependia dela não pode ser dado como feito. */
export class HeldLockLostError extends Error {
  readonly expose = true;
  readonly code = 'HELD_LOCK_LOST';
  readonly statusCode = 503;

  constructor() {
    super('O sistema perdeu a conexão no meio do pedido e não confirmou o resultado. Espere um instante e repita o pedido.');
    this.name = 'HeldLockLostError';
  }
}

/**
 * Faz o que não tem volta (apagar num terceiro) só com a trava confirmada na própria conexão dela, logo antes, e confirma de novo logo depois:
 * sem resposta antes, nada é feito; sem resposta depois, é erro, e não "feito".
 */
export type WhileLocked = <T>(action: () => Promise<T>) => Promise<T>;
/** Sem banco (fora de produção) não há trava a confirmar. */
export const withoutLock: WhileLocked = (action) => action();

export async function whileHeld<T>(connection: PoolClient, work: (whileLocked: WhileLocked) => Promise<T>): Promise<T> {
  let lost = false;
  const confirm = async (): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    lost ||= !await Promise.race([
      connection.query('SELECT 1').then(() => true, () => false),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), HELD_CONFIRM_MS); }),
    ]);
    clearTimeout(timer);
    if (lost) throw new HeldLockLostError();
  };
  let waiting = false;
  const beat = setInterval(() => {
    if (waiting) return;
    waiting = true;
    connection.query('SELECT 1').then(() => { waiting = false; }, () => clearInterval(beat));
  }, HELD_BEAT_MS);
  try {
    return await work(async (action) => {
      await confirm();
      const done = await action();
      await confirm();
      return done;
    });
  } finally {
    clearInterval(beat);
  }
}

/** Solta todas as travas e devolve a conexão como veio. Não soltou, ou não respondeu no prazo: ela sai do pool. */
export async function releaseHeld(connection: PoolClient, held = true): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const clean = held && await Promise.race([
    connection.query('SELECT pg_catalog.pg_advisory_unlock_all(); RESET idle_session_timeout').then(() => true, () => false),
    new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), HELD_RELEASE_MS); }),
  ]);
  clearTimeout(timer);
  connection.release(!clean);
}
