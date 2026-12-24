/**
 * F6-FIX-POOL: conexão que cai não derruba o processo.
 *
 * O `pg` avisa a queda com o evento `error` do cliente, além de recusar o comando em curso. Evento `error` sem ouvinte é exceção não tratada, e o
 * processo termina. O `pg-pool` só ouve o cliente PARADO: enquanto ele está emprestado, ninguém ouve. Aqui cada conexão ganha um ouvinte que
 * vale a vida toda (posto uma vez, na abertura). Quem estava usando recebe o erro no próprio comando, e a conexão morta sai do pool na hora.
 */
import type { Pool, PoolClient } from 'pg';

export type PoolErrorReport = (error: Error) => void;

/** Só o código vai ao registro: a mensagem e os campos do erro podem citar endereço, usuário ou consulta. */
export function connectionLossCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/u.test(code) ? code : 'CONNECTION_TERMINATED';
}

/** Sem registro injetado, uma linha no erro padrão. */
export const reportToStderr: PoolErrorReport = (error) => {
  process.stderr.write(`${JSON.stringify({ level: 'error', event: 'database.connection_lost', code: connectionLossCode(error) })}\n`);
};

export function guardPool<P extends Pool>(pool: P, report: PoolErrorReport = reportToStderr): P {
  const borrowed = new WeakSet<PoolClient>();
  // O cliente parado que cai avisa também o pool, que o descarta: quem registra é o ouvinte do cliente, uma vez por conexão.
  pool.on('error', () => undefined);
  pool.on('acquire', (client) => { borrowed.add(client); });
  pool.on('release', (_error, client) => { borrowed.delete(client); });
  pool.on('connect', (client) => {
    let told = false;
    client.on('error', (error: Error) => {
      if (borrowed.has(client)) {
        // Devolve já, como perdida: o drizzle não devolve a conexão quando o próprio `begin` falha, e a vaga ficaria ocupada para sempre.
        // A devolução de quem a usava, se vier, não tem mais o que fazer.
        client.release(error);
        client.release = () => undefined;
      }
      if (told) return;
      told = true;
      report(error);
    });
  });
  return pool;
}
