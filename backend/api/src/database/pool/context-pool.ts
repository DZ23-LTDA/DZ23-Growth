/**
 * F7-FIX-SEG-2: o pool que sabe em nome de quem a transação roda. É o ponto por onde passa TODO comando do app: os escopos do
 * `DatabaseService`, quem usa `getClient()` direto e quem guardou o cliente na subida.
 *
 *   consulta despachada (SEG2-2)   a transação abre `read only`; o que tenta gravar falha no Postgres e fica anotado (ver `../read-only.ts`);
 *   ação despachada (SEG2-3)       a transação leva a origem (`dz23.via_*`), e as trilhas a gravam sozinhas pelo valor padrão das colunas.
 *
 *   ação confirmada (F7-FIX-K4)     a transação só segue se os registros conferidos continuam iguais, e só termina se não mudou outros (`../record-guard.ts`);
 *                                   depois da primeira gravação, ou de algo ter saído do DZ23, ela segue sem travar, e a conta do que mudou continua.
 *
 * Pedido comum não passa por nada disto: usa o pool como sempre. Não abre segunda conexão.
 */
import { Pool } from 'pg';

import { currentAuditOrigin, currentRecordGuard } from '../../audit-trail/audit-origin.js';
import { READ_ONLY_VIOLATION, isDatabaseReadOnly, readOnlyMode, reportBlockedWrite, writableTables } from '../read-only.js';
import { LOCK_TIMEOUT_MS, RecordGuardError, TooManyLinkedError, codeOf, isLockFailure, isUndone } from '../record-guard.js';

import type { PoolClient } from 'pg';
import type { CommitAnswer, RecordGuard, TableWrites } from '../record-guard.js';

type Query = (...args: unknown[]) => Promise<unknown>;
type ConnectCallback = (error: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

/** Linhas que ESTA conexão criou, alterou e apagou por tabela. Sobra de transações anteriores ainda não somada ao geral entra na conta: por isso vale a diferença. */
const WRITTEN = `SELECT s.schemaname || '.' || s.relname AS name, s.n_tup_ins || ' ' || s.n_tup_upd || ' ' || s.n_tup_del AS rows
  FROM pg_catalog.pg_stat_xact_user_tables AS s WHERE s.n_tup_ins + s.n_tup_upd + s.n_tup_del > 0`;

/** A entrada da pessoa (a sessão que ela usa para tocar em confirmar) também grava, na trilha dela, antes da rota: não é gravação da ação. */
const NOT_THE_ACTION: ReadonlySet<string> = new Set(['public.auth_session_audit_events']);

type Counts = Map<string, string>;
const minus = (a: string, b = '0 0 0', sign = -1): string => { const other = b.split(' ').map(Number); return a.split(' ').map((count, index) => Number(count) + sign * other[index]!).join(' '); };
const between = (base: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): Counts => new Map([...now].map(([name, rows]) => [name, minus(rows, base.get(name))] as const).filter(([, rows]) => rows !== '0 0 0'));
const add = (counts: Counts, more: ReadonlyMap<string, string>): void => { for (const [name, rows] of more) counts.set(name, minus(rows, counts.get(name), 1)); };

/** O que a ação gravou entre duas contas. */
function writesBetween(base: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): Map<string, TableWrites> {
  return new Map([...between(base, now)].filter(([name]) => !NOT_THE_ACTION.has(name)).map(([name, rows]) => { const [inserted, updated, deleted] = rows.split(' ').map(Number) as [number, number, number]; return [name, { inserted, updated, deleted }]; }));
}

const BEGIN = /^\s*(?:begin|start\s+transaction)\b/iu;
const END = /^\s*(?:commit|rollback|end)\s*;?\s*$/iu;
/** `savepoint x`, `release x` e `rollback to x`: o verbo e, quando dá para ler, o nome. */
const POINT = /^\s*(savepoint|release|rollback(?:\s+(?:work|transaction))?\s+to)\b(?:\s+savepoint\b)?(?:\s+("(?:[^"]|"")+"|[a-z_]\w*)\s*;?\s*$)?/iu;
/** `x`, `X` e `"x"` são o mesmo ponto no Postgres; `"X"` é outro. O driver e o projeto só usam nomes simples em minúsculas. */
const pointIn = (text: string): { verb: 'savepoint' | 'release' | 'rollback'; name: string | undefined } | undefined => {
  const [, verb, name] = POINT.exec(text) ?? [];
  if (verb === undefined) return undefined;
  return { verb: verb.toLowerCase().split(/\s/u)[0] as 'savepoint' | 'release' | 'rollback', name: name?.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name?.toLowerCase() };
};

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
  /** A conferência dos registros nesta transação; `denied` = ela não pode fazer nada; `points` = a conta em cada `savepoint` aberto. */
  let guarding: { guard: RecordGuard; owner: object; locked: boolean; base: Counts; points: { name: string; counts: Counts }[]; denied?: unknown } | undefined;

  const written = async (): Promise<Counts> => new Map((await send(WRITTEN) as { rows: { name: string; rows: string }[] }).rows.map((row) => [row.name, row.rows]));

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
    guarding = { guard, owner, locked: false, base: new Map(), points: [] };
    try {
      if (guard.refused !== undefined) throw new RecordGuardError(guard.refused);
      // Já gravou, ou já falou com alguém de fora: não trava nem para no meio. O que ela mudar continua na conta.
      if (!guard.wrote && !guard.released) {
        guarding.locked = main && !/\bread\s+only\b/iu.test(text);
        const same = guard.matches(await (guarding.locked ? guard.lock(send) : guard.read(send)));
        await send("SELECT set_config('dz23.tenant_id', '', true), set_config('dz23.company_id', '', true), set_config('lock_timeout', $1, true)", [String(LOCK_TIMEOUT_MS)]);
        if (!same) throw new RecordGuardError('mudou');
      }
      guarding.base = await written();
    } catch (error) {
      // 40001: a linha mudou depois do retrato desta transação. Ligados demais: na prévia não eram.
      const denied = codeOf(error) === '40001' || error instanceof TooManyLinkedError ? new RecordGuardError('mudou') : error;
      if (denied instanceof RecordGuardError) guard.refused ??= denied.refusal;
      guarding.denied = denied;
    }
  };

  /** `commit` ou `rollback`. O que a ação não pode ter gravado é desfeito aqui. */
  const end = async (args: unknown[], commit: boolean): Promise<unknown> => {
    const current = guarding;
    guarding = undefined;
    open = false;
    if (!current) return send(...args);
    const { guard, owner, locked, base, denied } = current;
    try {
      if (denied !== undefined) {
        const answer = await send('rollback');
        if (commit) throw denied;
        return answer;
      }
      if (!commit) return await send(...args);
      let settled: ((answer: CommitAnswer) => void) | undefined;
      try {
        // Gatilho adiado grava aqui, à vista da conta, e não depois dela.
        await send('SET CONSTRAINTS ALL IMMEDIATE');
        const writes = writesBetween(base, await written());
        if (writes.size > 0) {
          await guard.settle(send, writes, locked);
          settled = guard.commit(writes);
        }
      } catch (error) {
        // Transação que já tinha falhado: o Postgres desfaz no `commit`. Qualquer outro erro não pode virar um `commit` que não gravou.
        if (codeOf(error) !== '25P02') { await send('rollback').catch(() => undefined); throw error; }
      }
      try {
        const answer = await send(...args);
        settled?.('aceito');
        return answer;
      } catch (error) {
        settled?.(isUndone(error) ? 'desfeito' : 'sem resposta');
        throw error;
      }
    } finally {
      guard.undone();
      guard.leave(owner);
    }
  };

  /**
   * Pedaço desfeito (`rollback to`) não gravou nada, e o banco continua contando: sai da conta, senão uma linha criada ali esconderia outra alterada fora.
   * Ponto que o banco conhece e aqui não se achou: a conta não vale mais, e a transação não pode ser gravada.
   */
  const forget = async (current: NonNullable<typeof guarding>, name: string | undefined): Promise<void> => {
    const at = current.points.map((point) => point.name as string | undefined).lastIndexOf(name);
    if (at === -1) { current.denied = new Error('SAVEPOINT_UNKNOWN: a transação voltou a um ponto que o servidor não acompanhou'); return; }
    const undone = between(current.points[at]!.counts, await written());
    current.points.length = at + 1;
    for (const counts of [current.base, ...current.points.map((point) => point.counts)]) add(counts, undone);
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
      if (guard) await guardRecords(guard, text);
    }
    return answer;
  };

  const run = async (args: unknown[], text: string): Promise<unknown> => {
    const current = guarding;
    if (!current) return guarded(() => send(...args), text);
    if (current.denied !== undefined) throw current.denied;
    if (current.guard.refused !== undefined) throw new RecordGuardError(current.guard.refused);
    const point = pointIn(text);
    if (point?.verb === 'savepoint' && point.name !== undefined) current.points.push({ name: point.name, counts: await written() });
    let answer: unknown;
    try {
      answer = await guarded(() => send(...args), text);
    } catch (error) {
      if (isLockFailure(error)) current.guard.blocked = true;
      throw error;
    }
    if (point?.verb === 'rollback') await forget(current, point.name);
    // Solto, o ponto deixa de existir, com os abertos depois dele: o nome volta a ser o de fora.
    if (point?.verb === 'release') current.points.length = Math.max(0, current.points.map(({ name }) => name as string | undefined).lastIndexOf(point.name));
    return answer;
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
