import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from '../database/index.js';
import type { AccountingScope } from './accounting-event.js';

/**
 * Consumidores do log `accounting_events` por cursor (`accounting_event_cursors`): a emissão automática (`fiscal`, F4-H2) e a
 * conferência da liquidação (`fiscal-liquidacao`, F4-H4). FIX-O17: o limite seguro do FIX-O16 (M-3), antes só da emissão
 * automática, passa a ser um só para os dois.
 *
 * Limite seguro: `seq` é IDENTITY (nasce no INSERT, antes do COMMIT) e `recorded_at` é o início da transação, então uma transação
 * longa da F3 confirma um `seq` MENOR depois que um maior já ficou visível; ler só `seq > cursor` pularia esse evento para sempre.
 * O cursor só anda até o maior `seq` que já não pode mais ganhar vizinho abaixo.
 *
 * A prova (a ORDEM dos três passos é parte dela):
 *   1. lê o maior `seq` visível da empresa (M);
 *   2. DEPOIS pega um número de transação novo (B, `pg_current_xact_id()`) e confirma essa transação;
 *   3. DEPOIS, em outra transação, lê o `xmin` do retrato: todo número abaixo dele já terminou.
 * Quem recebeu um `seq` ≤ M já tinha número de transação ao recebê-lo (gatilho `trg_accounting_events_writer_xid`, 20261229000400),
 * e isso foi antes do passo 1; logo o número dele é menor que B. Com `xmin` > B, todos esses gravadores terminaram: cada `seq` ≤ M
 * está visível ou nunca existirá. Com `xmin` ≤ B, (M, B + 1) fica como marca e vale quando um retrato posterior passar dela.
 *
 * O `xmax` do retrato não serve no lugar de B: ele é "a última transação ENCERRADA + 1" (documentação do Postgres, funções de
 * informação de transação), então uma transação aberta de número maior não aparece no retrato. B precisa estar confirmado para o
 * retrato cobri-lo, por isso a transação separada. A marca fica no processo, por consumidor; reiniciar o worker só adia uma rodada.
 */

/**
 * O que uma leitura prova. `maxSeq` = maior `seq` visível da empresa; `barrier` = todo gravador de um `seq` ≤ `maxSeq` tem número de
 * transação MENOR que ela; `xmin` = a transação de escrita mais antiga ainda aberta, lida DEPOIS da barreira. `xmin` ≥ `barrier` =
 * nenhum `seq` ≤ `maxSeq` pode mais aparecer.
 */
export interface AccountingEventWatermark {
  xmin: string;
  barrier: string;
  maxSeq: string;
}

/** Leituras do retrato por rodada antes de deixar para a próxima (uma transação curta costuma terminar entre elas). */
export const EVENT_WATERMARK_READS = 3;
/** Espera do limite seguro (transação aberta no banco) a partir da qual o consumidor avisa no log. */
export const EVENT_WATERMARK_ALERT_MS = 30 * 60_000;

/**
 * Lê o limite seguro na ordem da prova (cabeçalho), em duas transações curtas, uma depois da outra (nunca duas conexões ao mesmo
 * tempo). `run` abre uma transação no escopo da empresa: chame FORA de qualquer transação. Sem evento depois do cursor não há o que
 * provar: volta o próprio cursor, sem gastar número de transação.
 */
export async function readAccountingEventWatermark(run: <T>(work: (tx: DatabaseTransaction) => Promise<T>) => Promise<T>, scope: AccountingScope, cursor: string):
  Promise<AccountingEventWatermark> {
  const taken = await run(async (tx) => {
    const seen = await tx.execute(sql`SELECT COALESCE(pg_catalog.max(e.seq), 0)::text AS max_seq FROM public.accounting_events AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId}`);
    const maxSeq = (seen.rows[0] as { max_seq: string }).max_seq;
    if (BigInt(maxSeq) <= BigInt(cursor)) return null;
    // Comando separado, depois da leitura: o número nasce depois do retrato que viu `maxSeq`.
    const own = await tx.execute(sql`SELECT pg_catalog.pg_current_xact_id()::text AS xid`);
    return { maxSeq, barrier: (BigInt((own.rows[0] as { xid: string }).xid) + 1n).toString() };
  });
  if (taken === null) return { xmin: '0', barrier: '0', maxSeq: cursor };
  const xmin = await run(async (tx) => {
    const result = await tx.execute(sql`SELECT pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())::text AS xmin`);
    return (result.rows[0] as { xmin: string }).xmin;
  });
  return { xmin, barrier: taken.barrier, maxSeq: taken.maxSeq };
}

/**
 * Estado do consumidor no processo: a marca do limite seguro e, por chave (empresa + evento), as rodadas seguidas com erro
 * inesperado (`failures`) e, à parte, as rodadas seguidas com erro PASSAGEIRO do banco (`transient`, FIX-O19).
 */
export type EventConsumerState = {
  marks: Map<string, { seq: string; barrier: string; since: number }>;
  failures: Map<string, number>;
  transient: Map<string, number>;
};

const states = new WeakMap<object, EventConsumerState>();

/** O estado de um consumidor (chave: o objeto do backend dele, um por banco; o worker remonta o resto a cada rodada). */
export function eventConsumerState(owner: object): EventConsumerState {
  let state = states.get(owner);
  if (!state) {
    state = { marks: new Map(), failures: new Map(), transient: new Map() };
    states.set(owner, state);
  }
  return state;
}

/**
 * FIX-O19 (T2): rodadas seguidas com erro passageiro no MESMO evento antes de desistir dele pelo caminho normal (pendência na
 * emissão automática; título deixado para trás, com registro na trilha, na conferência da liquidação). 30 rodadas = 1 h na emissão
 * automática (a cada 2 min) e 5 h na conferência (a cada 10 min): um "passageiro" que se repete por tanto tempo no mesmo evento não
 * é mais passageiro (comando que sempre estoura o tempo, trava que nunca solta) e não pode parar a fila da empresa para sempre.
 */
export const EVENT_TRANSIENT_MAX_ROUNDS = 30;

export const eventScopeKey = (scope: AccountingScope) => `${scope.tenantId}|${scope.companyId}`;

/**
 * FIX-O18 (S1): erro PASSAGEIRO do banco — o mesmo evento, tentado de novo, pode dar certo sem ninguém mexer: conflito de
 * serialização (40001), deadlock (40P01), trava indisponível (55P03), comando cancelado por tempo (57014), conexão (classe 08) e
 * o tempo esgotado pedindo conexão ao pool. FIX-O19 (T5): também o servidor derrubando a sessão, caindo ou subindo (57P01, 57P02,
 * 57P03), conexões esgotadas (53300), a rede (ECONNRESET, ECONNREFUSED, ETIMEDOUT) e o cliente do pool que perdeu a conexão. Os
 * consumidores do log NÃO contam rodada de erro por ele: a fila espera (e a rotina fica com falha na saúde), até
 * `EVENT_TRANSIENT_MAX_ROUNDS` rodadas seguidas no mesmo evento. O código pode vir na causa (o Drizzle embrulha o erro do `pg`).
 */
const TRANSIENT_CODES: ReadonlySet<string> = new Set(['40001', '40P01', '55P03', '57014', '57P01', '57P02', '57P03', '53300',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT']);
const TRANSIENT_MESSAGE = /timeout exceeded when trying to connect|connection terminated (unexpectedly|due to connection timeout)|connection error and is not queryable/iu;
const ERROR_CHAIN_DEPTH = 5;

export function isTransientDatabaseError(error: unknown): boolean {
  let current = error as { code?: unknown; message?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; current && typeof current === 'object' && depth < ERROR_CHAIN_DEPTH; depth += 1) {
    if (typeof current.code === 'string' && (TRANSIENT_CODES.has(current.code) || /^08[0-9A-Z]{3}$/u.test(current.code))) return true;
    if (typeof current.message === 'string' && TRANSIENT_MESSAGE.test(current.message)) return true;
    current = current.cause as typeof current;
  }
  return false;
}

/**
 * FIX-O19 (T8): o código estável do erro (o do domínio, o SQLSTATE do banco, o da rede), procurado também na causa — o Drizzle
 * embrulha o erro do `pg`. Só o código vai para log, pendência e trilha (a mensagem crua pode trazer dado interno). `null` = nenhum.
 */
export function eventErrorCode(error: unknown): string | null {
  let current = error as { code?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; current && typeof current === 'object' && depth < ERROR_CHAIN_DEPTH; depth += 1) {
    if (typeof current.code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(current.code)) return current.code;
    current = current.cause as typeof current;
  }
  return null;
}

/**
 * Maior `seq` até onde o cursor pode andar sem pular evento de transação ainda aberta. Devolve o próprio cursor quando ainda não
 * dá para andar (a marca desta rodada vale na próxima) e, nesse caso, há quanto tempo a marca espera (`waitingMs`, 0 = não espera).
 */
export async function safeEventCursorBound(input: {
  state: EventConsumerState; key: string; cursor: string; nowMs: number; read: () => Promise<AccountingEventWatermark>;
}): Promise<{ bound: string; waitingMs: number }> {
  const { marks } = input.state;
  for (let read = 0; read < EVENT_WATERMARK_READS; read += 1) {
    const seen = await input.read();
    if (BigInt(seen.xmin) >= BigInt(seen.barrier)) {
      // Todo gravador de um `seq` ≤ `maxSeq` já terminou: cada um deles está confirmado ou desfeito.
      marks.delete(input.key);
      return { bound: seen.maxSeq, waitingMs: 0 };
    }
    const mark = marks.get(input.key);
    if (mark && BigInt(seen.xmin) >= BigInt(mark.barrier)) {
      // Todo gravador de um `seq` ≤ marca terminou: nenhum deles ainda pode aparecer.
      marks.set(input.key, { seq: seen.maxSeq, barrier: seen.barrier, since: input.nowMs });
      return { bound: mark.seq, waitingMs: 0 };
    }
    if (!mark) marks.set(input.key, { seq: seen.maxSeq, barrier: seen.barrier, since: input.nowMs });
  }
  return { bound: input.cursor, waitingMs: input.nowMs - marks.get(input.key)!.since };
}
