/**
 * F7-FIX-K4 (achado 2) e F7-FIX-K4B (N1, N4 e N5): o registro que a pessoa conferiu é o que a rota da ação encontra, e a rota só muda o que ela conferiu.
 *
 * A confirmação anota a versão (`xmin`) dos registros ANTES de refazer a prévia. Enquanto a rota roda, cada transação dela abre conferindo as
 * mesmas versões, com as linhas travadas (`pool/context-pool.ts`): mudou, a transação não faz nada e o pedido termina em "o registro mudou". A rota
 * não precisa saber de nada, então vale para toda ação, inclusive as que ainda não têm ficha.
 *
 * O que a própria rota muda não conta: ao gravar, a versão nova passa a ser a esperada.
 *
 * A garantia não depende de a ficha estar certa. Antes de cada `commit` o servidor compara o que a rota mudou nas tabelas abaixo com o que a ficha
 * disse: mexeu em registro que ninguém conferiu, nada fica gravado. E conta as transações que gravam: mais de uma sem a ficha avisar é ficha errada.
 *
 * Quem está na tela tem prioridade: a trava segue a ordem das rotas (documento antes da pessoa), nunca espera segurando outra, e desiste em poucos
 * segundos com "não foi feito".
 */
import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from './connection/client.js';

/**
 * As tabelas que uma ficha pode citar e por onde se chega ao cadastro da pessoa, na ORDEM em que as rotas as travam. Tabela nova entra com uma linha
 * aqui; o teste confere no banco que ela tem empresa, RLS forçado e a coluna citada.
 */
export const GUARDED_TABLES = {
  sales_documents: { column: 'party_id', table: 'parties' },
  fin_payment_batches: null,
  fin_installments: { column: 'document_id', table: 'fin_documents' },
  fin_documents: { column: 'party_id', table: 'parties' },
  parties: null,
} as const satisfies Record<string, { column: string; table: string } | null>;
export type GuardedTable = keyof typeof GUARDED_TABLES;
export interface RecordRef { table: GuardedTable; id: string }
/** `version` vazia = o registro não existe para esta empresa. */
export interface RecordVersion extends RecordRef { version: string | null }

export interface RecordScope { tenantId: string; companyId: string }
type Send = (text: string, values?: unknown[]) => Promise<unknown>;
type Row = { id: string; version: string };
/** O que uma transação já gravou numa tabela, pela conta do próprio banco. */
export interface TableWrites { inserted: number; updated: number; deleted: number }

const ORDER = Object.keys(GUARDED_TABLES) as GuardedTable[];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const nameOf = ({ table, id }: RecordRef): string => `${table}:${id}`;

/** A ficha citou uma tabela conhecida e um código de verdade? Registro que não se acha não pode passar por "nada mudou". */
export const isRecordRef = (value: unknown): value is RecordRef => {
  const { table, id } = (value ?? {}) as { table?: unknown; id?: unknown };
  return typeof table === 'string' && Object.hasOwn(GUARDED_TABLES, table) && typeof id === 'string' && UUID.test(id);
};

/** Os registros citados e, subindo, o título da parcela e a pessoa de cada um, com a versão de agora. */
export async function readRecords(tx: DatabaseTransaction, scope: RecordScope, refs: readonly RecordRef[]): Promise<RecordVersion[]> {
  if (!refs.every(isRecordRef)) throw new Error('RECORD_REF_INVALID');
  const found = new Map<string, RecordVersion>();
  const waiting = refs.map(({ table, id }) => ({ table, id: id.toLowerCase() }));
  while (waiting.length > 0) {
    const ref = waiting.shift()!;
    if (found.has(nameOf(ref))) continue;
    const parent = GUARDED_TABLES[ref.table];
    const { rows } = await tx.execute(sql`SELECT xmin::text AS version, ${parent ? sql.raw(`${parent.column}::text`) : sql`NULL::text`} AS parent FROM public.${sql.raw(ref.table)}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${ref.id}::uuid`);
    const row = rows[0] as { version: string; parent: string | null } | undefined;
    found.set(nameOf(ref), { ...ref, version: row?.version ?? null });
    if (parent && row?.parent) waiting.push({ table: parent.table, id: row.parent.toLowerCase() });
  }
  return [...found.values()];
}

const REFUSALS = {
  mudou: ['OPERATION_RECORD_CHANGED', 'O registro mudou depois que a prévia foi conferida. Nada foi feito. Prepare de novo.'],
  ocupado: ['OPERATION_RECORD_BUSY', 'Há outra pessoa usando este registro agora. Nada foi feito. Prepare de novo em instantes.'],
  ficha: ['OPERATION_CARD_INVALID', 'Esta função tentou mudar um registro que não estava na prévia. Nada foi feito. Use a tela do DZ23.'],
} as const;
export type RecordRefusal = keyof typeof REFUSALS;

export class RecordGuardError extends Error {
  readonly code: string;
  readonly statusCode = 409;
  readonly expose = true;

  constructor(readonly refusal: RecordRefusal) {
    super(REFUSALS[refusal][1]);
    this.name = 'RecordGuardError';
    this.code = REFUSALS[refusal][0];
  }
}

/** `registros`: mudou o que a ficha não disse. `etapas`: gravou em mais de uma transação sem a ficha avisar. */
export type CardProblem = 'registros' | 'etapas';

export interface RecordGuardOptions {
  /** Depois da primeira gravação a rota não para mais no meio (`releaseAfterWrite`). */
  untilWrite?: boolean;
  /** Tabelas em que a rota muda outros registros, e a ficha explicou por quê (`alsoUpdates`). */
  alsoUpdates?: readonly string[];
  /** Avisa quem guarda a ficha, mesmo que ninguém mais espere pela rota. */
  onProblem?: (problem: CardProblem) => void;
  /** Quanto a ação espera por quem está usando o registro. Só teste troca. */
  waitMs?: number;
}

const RETRY_MS = 100;
/** Quanto qualquer outra trava pode segurar a ação depois que ela já tem os registros. */
export const LOCK_TIMEOUT_MS = 5_000;

export class RecordGuard {
  /** Uma transação da rota foi recusada, e por quê. */
  refused: RecordRefusal | undefined;
  /** Um comando da rota esperou demais por outra pessoa, ou os dois se esperavam. */
  blocked = false;
  /** Quantas transações da rota gravaram. */
  writes = 0;
  readonly untilWrite: boolean;
  private found: CardProblem | undefined;
  private readonly expected: Map<string, string | null>;
  private readonly tables = new Map<GuardedTable, string[]>();
  private holder: object | null = null;

  constructor(private readonly scope: RecordScope, records: readonly RecordVersion[], private readonly options: RecordGuardOptions = {}) {
    this.untilWrite = options.untilWrite === true;
    this.expected = new Map(records.map((record) => [nameOf(record), record.version]));
    for (const table of ORDER) {
      const ids = records.filter((record) => record.table === table).map(({ id }) => id).sort();
      if (ids.length > 0) this.tables.set(table, ids);
    }
  }

  get wrote(): boolean { return this.writes > 0; }

  get active(): boolean { return !(this.untilWrite && this.wrote); }

  get problem(): CardProblem | undefined { return this.found; }

  set problem(problem: CardProblem | undefined) {
    this.found = problem;
    if (problem !== undefined) this.options.onProblem?.(problem);
  }

  /** Só uma transação da rota trava de cada vez: a que ela abrir ao lado apenas confere, senão esperaria pela primeira para sempre. */
  hold(owner: object): boolean {
    this.holder ??= owner;
    return this.holder === owner;
  }

  leave(owner: object): void {
    if (this.holder === owner) this.holder = null;
  }

  /** As versões vistas por esta transação. */
  async read(send: Send, lock = false): Promise<Map<string, string | null>> {
    await this.enter(send);
    const seen = new Map<string, string | null>([...this.expected.keys()].map((name) => [name, null]));
    for (const [table, ids] of this.tables) {
      // `NO KEY`: quem só aponta para o registro (chave estrangeira) não espera.
      const { rows } = await send(`SELECT id::text AS id, xmin::text AS version FROM public.${table} WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[]) ORDER BY id${lock ? ' FOR NO KEY UPDATE NOWAIT' : ''}`, [this.scope.tenantId, this.scope.companyId, ids]) as { rows: Row[] };
      for (const row of rows) seen.set(nameOf({ table, id: row.id.toLowerCase() }), row.version);
    }
    return seen;
  }

  /**
   * As mesmas versões, e ninguém as muda até a transação terminar. Alguém está com um dos registros: solta todos, espera um pouco e tenta de novo.
   * Assim a ação nunca segura um registro esperando por outro, e quem está na tela não é derrubado por ela.
   */
  async lock(send: Send): Promise<Map<string, string | null>> {
    if (this.refused === 'ocupado') throw new RecordGuardError('ocupado');
    const deadline = Date.now() + (this.options.waitMs ?? 4_000);
    await send('SAVEPOINT dz23_registros');
    for (;;) {
      try {
        const seen = await this.read(send, true);
        await send('RELEASE SAVEPOINT dz23_registros');
        return seen;
      } catch (error) {
        if (codeOf(error) !== LOCK_NOT_AVAILABLE) throw error;
        await send('ROLLBACK TO SAVEPOINT dz23_registros');
        if (Date.now() >= deadline) throw new RecordGuardError('ocupado');
        await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
      }
    }
  }

  matches(seen: ReadonlyMap<string, string | null>): boolean {
    return [...this.expected].every(([name, version]) => seen.get(name) === version);
  }

  adopt(seen: ReadonlyMap<string, string | null>): void {
    for (const [name, version] of seen) this.expected.set(name, version);
  }

  /**
   * A transação mudou, numa tabela protegida, um registro que a pessoa não conferiu? Registro que ela mesma criou não conta. `seen`: as versões de
   * agora, dentro dela. Roda antes do `commit`, com a empresa ainda marcada por `read`.
   */
  async strays(send: Send, writes: ReadonlyMap<string, TableWrites>, seen: ReadonlyMap<string, string | null>): Promise<GuardedTable[]> {
    const strays: GuardedTable[] = [];
    for (const table of ORDER) {
      const { inserted, updated, deleted } = writes.get(`public.${table}`) ?? { inserted: 0, updated: 0, deleted: 0 };
      if (updated + deleted === 0 || this.options.alsoUpdates?.includes(table)) continue;
      const mine = this.tables.get(table) ?? [];
      const now = mine.map((id) => ({ before: this.expected.get(nameOf({ table, id })), after: seen.get(nameOf({ table, id })) }));
      const changed = now.filter(({ before, after }) => before !== after).length;
      const gone = now.filter(({ before, after }) => before !== null && after === null).length;
      // Cada registro conferido que mudou explica uma alteração. Se a conta fecha, não houve outra.
      if (updated + deleted <= changed) continue;
      if (deleted > gone || await this.othersTouched(send, table, mine) > inserted) strays.push(table);
    }
    return strays;
  }

  /** Linhas que ESTA transação (ou um pedaço dela) escreveu e que não são as conferidas: as novas e as alteradas. */
  private async othersTouched(send: Send, table: GuardedTable, mine: readonly string[]): Promise<number> {
    const { rows } = await send(`SELECT count(*)::text AS n FROM public.${table} WHERE tenant_id = $1 AND company_id = $2 AND NOT (id = ANY($3::uuid[]))
      AND CASE WHEN pg_catalog.age(xmin) <= 0 THEN pg_catalog.pg_xact_status((((pg_catalog.pg_current_xact_id()::text::bigint >> 32) << 32) + xmin::text::bigint)::text::xid8) = 'in progress' ELSE false END`,
    [this.scope.tenantId, this.scope.companyId, mine]) as { rows: { n: string }[] };
    return Number(rows[0]!.n);
  }

  private async enter(send: Send): Promise<void> {
    await send("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [this.scope.tenantId, this.scope.companyId]);
  }
}

const LOCK_NOT_AVAILABLE = '55P03';
const DEADLOCK = '40P01';
export const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
/** Outra pessoa estava com o que a rota precisava. */
export const isLockFailure = (error: unknown): boolean => codeOf(error) === LOCK_NOT_AVAILABLE || codeOf(error) === DEADLOCK;

/**
 * A resposta da rota, depois de olhar a trava. Quem recusou foi o banco; o que a rota disse sobre isso (um 500, ou um 200 de quem engoliu o erro) não
 * é o que aconteceu. Se ela já tinha gravado algo antes, ninguém sabe em que pé ficou: erro de servidor, que vira "incerto".
 */
export function guardedStatus(guard: RecordGuard | undefined, status: number): { status: number; body: { success: false; error: { code: string; message: string } } } | undefined {
  // Erro de servidor sem nada gravado, e a rota esperava por outra pessoa: não foi feito, e isso se sabe.
  const refusal = guard?.refused ?? (guard?.blocked && !guard.wrote && status >= 500 ? 'ocupado' : undefined);
  if (!guard || refusal === undefined) return undefined;
  const { code, message } = new RecordGuardError(refusal);
  return guard.wrote ? { status: 500, body: { success: false, error: { code, message: 'O registro mudou no meio da ação. Confira no DZ23.' } } } : { status: 409, body: { success: false, error: { code, message } } };
}
