/**
 * O banco desistiu do pedido, ou a conexão caiu: repetir resolve. Dois casos, porque a resposta a quem pediu é diferente.
 *
 *   ocupado       o banco recusou ou desfez antes de gravar (trava, limite de tempo, impasse, sem vaga): com certeza nada foi gravado;
 *   interrompido  a conexão acabou no meio (transação parada demais, banco reiniciado, rede): se foi na hora da confirmação, pode ter gravado.
 */
export type DatabaseFailure = 'ocupado' | 'interrompido';

const BUSY_CODES: ReadonlySet<string> = new Set(['40001', '40P01', '53300', '55P03', '57014', '57P03']);
const LOST_CODES: ReadonlySet<string> = new Set(['25P03', '57P01', '57P02']);
const NETWORK_CODES: ReadonlySet<string> = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT']);
const BUSY_MESSAGE = /timeout exceeded when trying to connect|connection terminated due to connection timeout/iu;
const LOST_MESSAGE = /connection terminated unexpectedly|connection error and is not queryable|client was closed and is not queryable/iu;
const CHAIN_DEPTH = 5;

type Link = { code?: unknown; message?: unknown; cause?: unknown } | null | undefined;

/** Procura também na causa: o drizzle embrulha o erro do `pg`. `null` = não é do banco, ou repetir não resolve. */
export function databaseFailure(error: unknown): DatabaseFailure | null {
  let current = error as Link;
  for (let depth = 0; current && typeof current === 'object' && depth < CHAIN_DEPTH; depth += 1) {
    if (typeof current.code === 'string') {
      if (BUSY_CODES.has(current.code)) return 'ocupado';
      if (LOST_CODES.has(current.code) || /^08[0-9A-Z]{3}$/u.test(current.code)) return 'interrompido';
    }
    if (typeof current.message === 'string') {
      if (BUSY_MESSAGE.test(current.message)) return 'ocupado';
      if (LOST_MESSAGE.test(current.message)) return 'interrompido';
    }
    current = current.cause as Link;
  }
  return null;
}

/** Erro passageiro para quem consome fila: o do banco e o de rede até ele. */
export function isTransientDatabaseError(error: unknown): boolean {
  if (databaseFailure(error)) return true;
  let current = error as Link;
  for (let depth = 0; current && typeof current === 'object' && depth < CHAIN_DEPTH; depth += 1) {
    if (typeof current.code === 'string' && NETWORK_CODES.has(current.code)) return true;
    current = current.cause as Link;
  }
  return false;
}
