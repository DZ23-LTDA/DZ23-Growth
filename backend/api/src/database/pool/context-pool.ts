/**
 * F7-FIX-SEG-2: o pool que sabe em nome de quem a transação roda. É o ponto por onde passa TODO comando do app: os escopos do
 * `DatabaseService`, quem usa `getClient()` direto e quem guardou o cliente na subida.
 *
 *   consulta despachada (SEG2-2)   a transação abre `read only`; o que tenta gravar falha no Postgres e fica anotado (ver `../read-only.ts`);
 *   ação despachada (SEG2-3)       a transação leva a origem (`dz23.via_*`), e as trilhas a gravam sozinhas pelo valor padrão das colunas.
 *
 * Pedido comum não passa por nada disto: usa o pool como sempre. Não abre segunda conexão.
 */
import { Pool } from 'pg';

import { currentAuditOrigin } from '../../audit-trail/audit-origin.js';
import { READ_ONLY_VIOLATION, isDatabaseReadOnly, readOnlyMode, reportBlockedWrite } from '../read-only.js';

import type { PoolClient } from 'pg';

type Query = (...args: unknown[]) => Promise<unknown>;
type ConnectCallback = (error: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

/** Linhas que ESTA conexão gravou por tabela. Sobra de transações anteriores ainda não somada ao geral entra na conta: por isso vale a diferença. */
const WRITTEN = `SELECT s.schemaname || '.' || s.relname AS name, (s.n_tup_ins + s.n_tup_upd + s.n_tup_del)::text AS rows
  FROM pg_catalog.pg_stat_xact_user_tables AS s WHERE s.n_tup_ins + s.n_tup_upd + s.n_tup_del > 0`;
/** Os registros obrigatórios de quem leu ou levou: o que as consultas de `function-catalog/audited-reads.ts` podem gravar. */
export const TRAIL_TABLES: ReadonlySet<string> = new Set(['public.audit_trail', 'public.report_exports']);

const BEGIN = /^\s*(?:begin|start\s+transaction)\b/iu;
const END = /^\s*(?:commit|rollback|end)\s*;?\s*$/iu;

/**
 * A trava de linha no fim de uma leitura (`… for update of x`). Numa transação que não grava ela não protege nada, e o Postgres a recusa: a consulta
 * que usa o mesmo comando da gravação lê sem travar. Só o fim do comando conta; em outro lugar, a recusa do banco vale.
 */
const ROW_LOCK = /\s+for\s+(?:no\s+key\s+update|update|key\s+share|share)(?:\s+of\s+[\w".]+(?:\s*,\s*[\w".]+)*)?(?:\s+(?:nowait|skip\s+locked))?\s*;?\s*$/iu;

const isScoped = (): boolean => isDatabaseReadOnly() || currentAuditOrigin() !== null;
const textOf = (query: unknown): string => (typeof query === 'string' ? query : String((query as { text?: unknown } | null)?.text ?? ''));
const withText = (query: unknown, text: string): unknown => (typeof query === 'string' ? text : { ...(query as object), text });

export class ContextPool extends Pool {
  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    if (callback) {
      // O próprio `Pool.query` usa este caminho, mas só fora do contexto: dentro, `query` abaixo não o chama.
      if (isScoped()) throw new Error('DATABASE_CONTEXT_CALLBACK_NOT_SUPPORTED');
      return super.connect(callback as never);
    }
    return isScoped() ? super.connect().then(scopedClient) : super.connect();
  }

  /** Comando solto, sem transação: no contexto, ganha a sua. */
  override query = ((...args: unknown[]) => {
    if (!isScoped()) return (Pool.prototype.query as unknown as Query).apply(this, args);
    if (typeof args.at(-1) === 'function') throw new Error('DATABASE_CONTEXT_CALLBACK_NOT_SUPPORTED');
    return this.connect().then(async (client) => {
      try {
        return await (client.query as unknown as Query)(...args);
      } finally {
        client.release();
      }
    });
  }) as Pool['query'];
}

/** A mesma conexão, com `begin` e comando solto passando pelas regras do contexto. */
function scopedClient(client: PoolClient): PoolClient {
  const send = client.query.bind(client) as unknown as Query;
  let open = false;
  let before: Map<string, string> | undefined;

  const written = async (): Promise<Map<string, string>> => new Map((await send(WRITTEN) as { rows: { name: string; rows: string }[] }).rows.map((row) => [row.name, row.rows]));

  /** Modo `trilha`: só os registros obrigatórios podem ter mudado. */
  const onlyTrail = async (): Promise<void> => {
    if (!before) return;
    const others = [...await written()].filter(([name, rows]) => !TRAIL_TABLES.has(name) && before!.get(name) !== rows).map(([name]) => name);
    if (others.length === 0) return;
    for (const name of others) reportBlockedWrite(`gravou em ${name}`);
    await send('rollback');
    open = false;
    throw Object.assign(new Error('consulta tentou gravar fora da trilha'), { code: READ_ONLY_VIOLATION });
  };

  const begin = async (query: unknown, rest: unknown[]): Promise<unknown> => {
    const text = textOf(query);
    const readOnly = readOnlyMode() === 'estrito';
    const answer = await send(readOnly && !/\bread\s+only\b/iu.test(text) ? withText(query, `${text.replace(/;\s*$/u, '')} read only`) : query, ...rest);
    open = true;
    before = readOnlyMode() === 'trilha' ? await written() : undefined;
    const origin = currentAuditOrigin();
    if (origin && !readOnly) {
      await send("SELECT set_config('dz23.via_connection_id', $1, true), set_config('dz23.via_client_name', $2, true), set_config('dz23.via_function_key', $3, true), set_config('dz23.via_operation_id', $4, true)",
        [origin.connectionId, origin.clientName, origin.functionKey, origin.operationId ?? '']);
    }
    return answer;
  };

  const query: Query = async (...args) => {
    const [statement, ...rest] = args;
    const text = textOf(statement);
    if (readOnlyMode() === 'estrito' && /^\s*(?:select|with)\b/iu.test(text) && ROW_LOCK.test(text)) return query(withText(statement, text.replace(ROW_LOCK, '')), ...rest);
    if (BEGIN.test(text)) return begin(statement, rest);
    if (END.test(text)) {
      if (open && !/^\s*rollback/iu.test(text)) await onlyTrail();
      open = false;
      return send(...args);
    }
    if (open) return guarded(() => send(...args), text);
    await begin('begin', []);
    try {
      const answer = await guarded(() => send(...args), text);
      await onlyTrail();
      await send('commit');
      return answer;
    } catch (error) {
      await send('rollback').catch(() => undefined);
      throw error;
    } finally {
      open = false;
    }
  };

  return new Proxy(client, {
    get(target, name) {
      if (name === 'query') return query;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

async function guarded(work: () => Promise<unknown>, text: string): Promise<unknown> {
  try {
    return await work();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === READ_ONLY_VIOLATION) reportBlockedWrite(text);
    throw error;
  }
}
