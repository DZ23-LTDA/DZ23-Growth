import type { SessionRepository } from './session.types.js';

/**
 * Sessão recém-criada só fica se o que vem depois dela terminar. Se falhar, ninguém recebeu o token: a sessão é encerrada, para não sobrar
 * um acesso que ninguém usa na lista da pessoa. O erro que chega a quem chamou é o original.
 */
export async function keepSessionIf<T>(sessions: Pick<SessionRepository, 'revokeSession'>, sessionId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    await sessions.revokeSession({ sessionId }).catch(() => undefined);
    throw error;
  }
}
