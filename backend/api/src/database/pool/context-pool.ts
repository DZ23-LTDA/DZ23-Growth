/**
 * F7-FIX-SEG-2: o pool que sabe em nome de quem a transação roda. É o ponto por onde passa TODO comando do app: os escopos do
 * `DatabaseService`, quem usa `getClient()` direto e quem guardou o cliente na subida.
 *
 *   consulta despachada (SEG2-2)   a transação abre `read only`; o que tenta gravar falha no Postgres e fica anotado (ver `../read-only.ts`);
 *   ação despachada (SEG2-3)       a transação leva a origem (`dz23.via_*`), e as trilhas a gravam sozinhas pelo valor padrão das colunas.
 *
 *   ação confirmada (F7-FIX-K4)     a transação só segue se os registros conferidos continuam iguais, e só termina se não mudou outros (`../record-guard.ts`).
 *
 * Pedido comum não passa por nada disto: usa o pool como sempre. Não abre segunda conexão.
 */
import { Pool } from 'pg';

import { currentAuditOrigin, currentRecordGuard } from '../../audit-trail/audit-origin.js';
import { READ_ONLY_VIOLATION, isDatabaseReadOnly, readOnlyMode, reportBlockedWrite, writableTables } from '../read-only.js';
import { LOCK_TIMEOUT_MS, RecordGuardError, codeOf, isLockFailure } from '../record-guard.js';

import type { PoolClient } from 'pg';
import type { RecordGuard, RecordRefusal, TableWrites } from '../record-guard.js';

type Query = (...args: unknown[]) => Promise<unknown>;
type ConnectCallback = (error: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

/** Linhas que ESTA conexão criou, alterou e apagou por tabela. Sobra de transações anteriores ainda não somada ao geral entra na conta: por isso vale a diferença. */
const WRITTEN = `SELECT s.schemaname || '.' || s.relname AS name, s.n_tup_ins || ' ' || s.n_tup_upd || ' ' || s.n_tup_del AS rows
  FROM pg_catalog.pg_stat_xact_user_tables AS s WHERE s.n_tup_ins + s.n_tup_upd + s.n_tup_del > 0`;

/** A entrada da pessoa (a sessão que ela usa para tocar em confirmar) também grava, na trilha dela, antes da rota: não é gravação da ação. */
const NOT_THE_ACTION: ReadonlySet<string> = new Set(['public.auth_session_audit_events']);

/** O que a ação gravou entre duas contas. */
function writesBetween(base: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): Map<string, TableWrites> {
  const found = new Map<string, TableWrites>();
  for (const [name, rows] of now) {
    if (NOT_THE_ACTION.has(name)) continue;
    const before = (base.get(name) ?? '0 0 0').split(' ').map(Number);
    const [inserted, updated, deleted] = rows.split(' ').map((count, index) => Number(count) - before[index]!) as [number, number, number];
    if (inserted + updated + deleted > 0) found.set(name, { inserted, updated, deleted });
  }
  return found;
}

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
  let allowed: ReadonlySet<string> = new Set();
  /** A conferência dos registros nesta transação; `denied` = ela não pode fazer nada; `stale` = pode ler, mas não gravar. */
  let guarding: { guard: RecordGuard; owner: object; main: boolean; base: Map<string, string>; stale?: boolean; denied?: unknown } | undefined;

  const written = async (): Promise<Map<string, string>> => new Map((await send(WRITTEN) as { rows: { name: string; rows: string }[] }).rows.map((row) => [row.name, row.rows]));

  /** Modo `trilha`: só as tabelas permitidas quando a transação abriu podem ter mudado. */
  const onlyTrail = async (): Promise<void> => {
    if (!before) return;
    const others = [...await written()].filter(([name, rows]) => !allowed.has(name) && before!.get(name) !== rows).map(([name]) => name);
    if (others.length === 0) return;
    for (const name of others) reportBlockedWrite(`gravou em ${name}`);
    await send('rollback');
    open = false;
    throw Object.assign(new Error('consulta tentou gravar fora da trilha'), { code: READ_ONLY_VIOLATION });
  };

  /** A recusa espera o próximo comando: quem abriu a transação só devolve a conexão ao pool se o `begin` responder. */
  const guardRecords = async (guard: RecordGuard, text: string): Promise<void> => {
    const owner = {};
    const main = guard.hold(owner);
    guarding = { guard, owner, main, base: new Map() };
    const refuse = (refusal: RecordRefusal): void => { guard.refused = refusal; guarding!.denied = new RecordGuardError(refusal); };
    try {
      const readOnly = /\bread\s+only\b/iu.test(text);
      // Depois da primeira gravação a rota só relê o que fez: não trava ninguém.
      const same = guard.matches(await (main && !readOnly && !guard.wrote ? guard.lock(send) : guard.read(send)));
      await send("SELECT set_config('dz23.tenant_id', '', true), set_config('dz23.company_id', '', true), set_config('lock_timeout', $1, true)", [String(LOCK_TIMEOUT_MS)]);
      guarding.base = await written();
      if (same) return;
    } catch (error) {
      if (error instanceof RecordGuardError) refuse(error.refusal);
      // 40001: a linha mudou depois do retrato desta transação.
      else if (codeOf(error) === '40001') refuse('mudou');
      else guarding.denied = error;
      return;
    }
    // Já gravou e alguém mexeu depois: a rota ainda pode ler para responder. Se tentar gravar de novo, `end` recusa.
    if (guard.wrote) guarding.stale = true;
    else refuse('mudou');
  };

  /** `commit` ou `rollback`, com o que a rota mudou nos próprios registros virando o esperado. */
  const end = async (args: unknown[], commit: boolean): Promise<unknown> => {
    const current = guarding;
    guarding = undefined;
    open = false;
    if (!current) return send(...args);
    const { guard, owner, main, base, stale, denied } = current;
    try {
      if (denied !== undefined) {
        const answer = await send('rollback');
        if (commit) throw denied;
        return answer;
      }
      if (!commit) return await send(...args);
      let seen: Map<string, string | null> | undefined;
      let wrote = false;
      try {
        const writes = writesBetween(base, await written());
        wrote = writes.size > 0;
        if (wrote) {
          if (guard.wrote && !guard.untilWrite) guard.problem = 'etapas';
          if (stale) { guard.refused = 'mudou'; throw new RecordGuardError('mudou'); }
          seen = await guard.read(send);
          const strays = await guard.strays(send, writes, seen);
          if (strays.length > 0) { guard.problem = 'registros'; guard.refused = 'ficha'; throw new RecordGuardError('ficha'); }
        }
      } catch (error) {
        // Transação que já tinha falhado: o Postgres desfaz no `commit`. Qualquer outro erro não pode virar um `commit` que não gravou.
        if (codeOf(error) !== '25P02') { await send('rollback').catch(() => undefined); throw error; }
        wrote = false;
        seen = undefined;
      }
      const answer = await send(...args);
      if (seen && main) guard.adopt(seen);
      if (wrote) guard.writes += 1;
      return answer;
    } finally {
      guard.leave(owner);
    }
  };

  const begin = async (query: unknown, rest: unknown[]): Promise<unknown> => {
    const text = textOf(query);
    const readOnly = readOnlyMode() === 'estrito';
    const answer = await send(readOnly && !/\bread\s+only\b/iu.test(text) ? withText(query, `${text.replace(/;\s*$/u, '')} read only`) : query, ...rest);
    open = true;
    before = readOnlyMode() === 'trilha' ? await written() : undefined;
    allowed = writableTables();
    const origin = currentAuditOrigin();
    if (origin && !readOnly) {
      await send("SELECT set_config('dz23.via_connection_id', $1, true), set_config('dz23.via_client_name', $2, true), set_config('dz23.via_function_key', $3, true), set_config('dz23.via_operation_id', $4, true)",
        [origin.connectionId, origin.clientName, origin.functionKey, origin.operationId ?? '']);
      const guard = currentRecordGuard();
      if (guard?.active) await guardRecords(guard, text);
    }
    return answer;
  };

  const run = (args: unknown[], text: string): Promise<unknown> => {
    const current = guarding;
    if (current?.denied !== undefined) throw current.denied;
    return guarded(() => send(...args), text).catch((error: unknown) => { if (current && isLockFailure(error)) current.guard.blocked = true; throw error; });
  };

  const query: Query = async (...args) => {
    const [statement, ...rest] = args;
    const text = textOf(statement);
    if (readOnlyMode() === 'estrito' && /^\s*(?:select|with)\b/iu.test(text) && ROW_LOCK.test(text)) return query(withText(statement, text.replace(ROW_LOCK, '')), ...rest);
    if (BEGIN.test(text)) return begin(statement, rest);
    if (END.test(text)) {
      if (open && !/^\s*rollback/iu.test(text)) await onlyTrail();
      return end(args, !/^\s*rollback/iu.test(text));
    }
    if (open) return run(args, text);
    await begin('begin', []);
    try {
      const answer = await run(args, text);
      await onlyTrail();
      await end(['commit'], true);
      return answer;
    } catch (error) {
      await end(['rollback'], false).catch(() => undefined);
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
