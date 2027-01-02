import { Client } from 'pg';

/**
 * Derruba a conexão do banco no comando escolhido, como uma queda de verdade: o soquete fecha, e quem usava recebe o erro do `pg`.
 *
 * Os comandos contados são os das conexões abertas com `user` (o da aplicação); as do próprio teste ficam de fora. Depois do COMMIT é um ponto à
 * parte: o banco gravou e a resposta se perdeu.
 */
export type Queda = { parar(): void; comandos(): readonly string[]; houve(): boolean };
type Ponto = { comando: number; quando: 'antes' | 'depois' };
type Consulta = (...args: unknown[]) => unknown;

const textoDe = (arg: unknown): string => (typeof arg === 'string' ? arg : String((arg as { text?: unknown } | null)?.text ?? ''));
const soqueteDe = (client: Client) => (client as unknown as { connection: { stream: { destroy(): void; destroyed: boolean } } }).connection.stream;
const derrubar = (client: Client): void => { soqueteDe(client).destroy(); };

export function vigiarComandos(user: string, ponto: Ponto | null): Queda {
  const original = Client.prototype.query as unknown as Consulta;
  const comandos: string[] = [];
  let houve = false;
  Client.prototype.query = function (this: Client, ...args: unknown[]): unknown {
    if (this.user !== user || houve) return original.apply(this, args);
    comandos.push(textoDe(args[0]).trim());
    if (ponto === null || comandos.length !== ponto.comando) return original.apply(this, args);
    houve = true;
    if (ponto.quando === 'antes') {
      derrubar(this);
      return original.apply(this, args);
    }
    return Promise.resolve(original.apply(this, args)).then(() => { derrubar(this); throw new Error('Connection terminated unexpectedly'); });
  } as unknown as typeof Client.prototype.query;
  return { parar: () => { Client.prototype.query = original as unknown as typeof Client.prototype.query; }, comandos: () => comandos, houve: () => houve };
}

/** O que muda o banco ou abre e fecha a transação. */
const MUDA = /^(?!select\b(?!.*(?:for (?:no key )?(?:update|share)|pg_advisory|set_config|nextval|dz23_(?:api|private)\.)))/isu;

/**
 * Os pontos que dão resultados diferentes: antes de cada comando que muda o banco ou a transação, antes da primeira leitura depois dele, e depois de
 * cada COMMIT. As outras leituras seguidas deixam o banco exatamente como a primeira delas.
 */
export function pontosDeQueda(comandos: readonly string[]): Array<Ponto & { texto: string }> {
  return comandos.flatMap((texto, indice) => [
    ...(MUDA.test(texto) || indice === 0 || MUDA.test(comandos[indice - 1]!) ? [{ comando: indice + 1, quando: 'antes' as const, texto }] : []),
    ...(/^commit/iu.test(texto) ? [{ comando: indice + 1, quando: 'depois' as const, texto }] : []),
  ]);
}

/** O maior tempo sem comando dentro de uma transação, em milissegundos: é o que o limite de transação parada mede. */
export async function maiorParada(user: string, trabalho: () => Promise<unknown>): Promise<{ maiorMs: number; comandos: number }> {
  const original = Client.prototype.query as unknown as Consulta;
  const abertas = new WeakMap<Client, number>();
  let maiorMs = 0;
  let comandos = 0;
  Client.prototype.query = function (this: Client, ...args: unknown[]): unknown {
    const resposta = original.apply(this, args);
    if (this.user !== user || !(resposta instanceof Promise)) return resposta;
    comandos += 1;
    const desde = abertas.get(this);
    if (desde !== undefined) maiorMs = Math.max(maiorMs, performance.now() - desde);
    const fim = /^(commit|rollback)\b/iu.test(textoDe(args[0]).trim());
    const anotar = (): void => { if (fim) abertas.delete(this); else abertas.set(this, performance.now()); };
    return resposta.then((valor: unknown) => { anotar(); return valor; }, (falha: unknown) => { anotar(); throw falha; });
  } as unknown as typeof Client.prototype.query;
  try { await trabalho(); } finally { Client.prototype.query = original as unknown as typeof Client.prototype.query; }
  return { maiorMs, comandos };
}

/** Quantas transações da aplicação estão abertas agora, neste processo. A da conexão que caiu acabou com ela. */
export function vigiarTransacoes(user: string): { abertas(): number; parar(): void } {
  const original = Client.prototype.query as unknown as Consulta;
  const abertas = new Set<Client>();
  Client.prototype.query = function (this: Client, ...args: unknown[]): unknown {
    const texto = textoDe(args[0]).trim();
    if (this.user === user) {
      if (/^begin\b/iu.test(texto)) abertas.add(this);
      if (/^(commit|rollback)\b(?!\s+to)/iu.test(texto)) abertas.delete(this);
    }
    return original.apply(this, args);
  } as unknown as typeof Client.prototype.query;
  return { abertas: () => [...abertas].filter((client) => !soqueteDe(client).destroyed).length, parar: () => { Client.prototype.query = original as unknown as typeof Client.prototype.query; } };
}
