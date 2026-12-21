/*
 * FIX-O21B (T-O20-04): rodadas dos consumidores do log `accounting_events` por cursor nos testes de integração.
 *
 * O limite seguro do cursor (`safeEventCursorBound`, `api/src/accounting-events/event-cursor.ts`) lê `pg_current_snapshot()`, que vale
 * para o SERVIDOR Postgres inteiro: uma transação de escrita aberta em OUTRO banco do mesmo contêiner faz o cursor andar uma rodada
 * depois. No produto isso é a proteção funcionando (nunca pular evento de transação lenta); num teste, "exatamente N rodadas" vira
 * falha de ambiente. Por isso nenhum teste de rodada pode supor um número de rodadas: espera o ESTADO esperado dentro de um limite.
 *
 * A prova de "uma rodada quando ninguém mais escreve" não depende do servidor e fica em `f4-fix-o17.integration.test.ts`
 * (`ownTransactionsWatermark`).
 */

/** Espera entre rodadas: maior que a vida de uma transação de escrita curta de outro banco (a regra da O10E já usa 1 s). */
export const EVENT_ROUNDS_GAP_MS = 1_000;
/** Limite de rodadas antes de falhar (com a lista do que cada rodada fez). */
export const EVENT_ROUNDS_MAX = 15;

export interface RunRoundsOptions {
  /** Limite de rodadas (padrão `EVENT_ROUNDS_MAX`). */
  max?: number;
  /** Espera entre rodadas, em ms (padrão `EVENT_ROUNDS_GAP_MS`). */
  gapMs?: number;
}

export interface RunRoundsResult<R> {
  /** Quantas rodadas foram necessárias até a condição ser verdadeira (≥ 1). */
  rounds: number;
  /** O que cada rodada devolveu, na ordem. */
  results: R[];
  /** O que a última rodada devolveu (a que satisfez a condição). */
  last: R;
}

function describeRound(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? item.toString() : item));
}

/**
 * Roda `run` (uma rodada do consumidor) até `done(resultado)` ser verdadeiro, no máximo `max` vezes, esperando `gapMs` entre elas.
 * Devolve quantas rodadas foram e o que cada uma fez. Passou do limite: FALHA com a lista dos resultados (o teste não passa
 * calado nem fica preso). A condição é sobre o estado final (cursor no `seq` esperado, vínculo conferido), nunca sobre o número de rodadas.
 */
export async function runRoundsUntil<R>(run: () => Promise<R>, done: (result: R, rounds: number) => boolean, options: RunRoundsOptions = {}): Promise<RunRoundsResult<R>> {
  const max = options.max ?? EVENT_ROUNDS_MAX;
  const gapMs = options.gapMs ?? EVENT_ROUNDS_GAP_MS;
  const results: R[] = [];
  for (let round = 1; round <= max; round += 1) {
    const result = await run();
    results.push(result);
    if (done(result, round)) return { rounds: round, results, last: result };
    if (round < max) await new Promise<void>((resolve) => { setTimeout(resolve, gapMs); });
  }
  throw new Error(`runRoundsUntil: a condição não foi atingida em ${max} rodadas. Resultados: ${results.map(describeRound).join(' | ')}`);
}
