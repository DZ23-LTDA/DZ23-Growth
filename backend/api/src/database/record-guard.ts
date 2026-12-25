/**
 * F7-FIX-K4 (achado 2): o registro que a pessoa conferiu é o que a rota da ação encontra.
 *
 * A confirmação anota a versão (`xmin`) dos registros ANTES de refazer a prévia. Enquanto a rota roda, cada transação dela abre conferindo as
 * mesmas versões, com as linhas travadas (`pool/context-pool.ts`): mudou, a transação não faz nada e o pedido termina em "o registro mudou". A rota
 * não precisa saber de nada, então vale para toda ação, inclusive as que ainda não têm ficha.
 *
 * O que a própria rota muda não conta: ao gravar, a versão nova passa a ser a esperada.
 */
import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from './connection/client.js';

/**
 * As tabelas que uma ficha pode citar e por onde se chega ao cadastro da pessoa. Tabela nova entra com uma linha aqui; o teste confere no banco que ela
 * tem empresa, RLS forçado e a coluna citada.
 */
export const GUARDED_TABLES = {
  parties: null,
  sales_documents: { column: 'party_id', table: 'parties' },
  fin_documents: { column: 'party_id', table: 'parties' },
  fin_installments: { column: 'document_id', table: 'fin_documents' },
} as const satisfies Record<string, { column: string; table: string } | null>;
export type GuardedTable = keyof typeof GUARDED_TABLES;
export interface RecordRef { table: GuardedTable; id: string }
/** `version` vazia = o registro não existe para esta empresa. */
export interface RecordVersion extends RecordRef { version: string | null }

export interface RecordScope { tenantId: string; companyId: string }
type Send = (text: string, values?: unknown[]) => Promise<unknown>;
type Row = { id: string; version: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const nameOf = ({ table, id }: RecordRef): string => `${table}:${id}`;

/** Os registros citados e, subindo, o título da parcela e a pessoa de cada um, com a versão de agora. */
export async function readRecords(tx: DatabaseTransaction, scope: RecordScope, refs: readonly RecordRef[]): Promise<RecordVersion[]> {
  const found = new Map<string, RecordVersion>();
  const waiting = refs.filter(({ id }) => UUID.test(id)).map(({ table, id }) => ({ table, id: id.toLowerCase() }));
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

export class RecordChangedError extends Error {
  readonly code = 'OPERATION_RECORD_CHANGED';
  readonly statusCode = 409;
  readonly expose = true;

  constructor() {
    super('O registro mudou depois que a prévia foi conferida. Nada foi feito. Prepare de novo.');
    this.name = 'RecordChangedError';
  }
}

export class RecordGuard {
  /** Uma transação da rota encontrou outra versão e foi recusada. */
  changed = false;
  /** A rota já gravou alguma coisa. */
  wrote = false;
  private readonly expected: Map<string, string | null>;
  private readonly tables: Map<GuardedTable, string[]>;
  private holder: object | null = null;

  constructor(private readonly scope: RecordScope, records: readonly RecordVersion[], private readonly untilWrite = false) {
    this.expected = new Map(records.map((record) => [nameOf(record), record.version]));
    this.tables = new Map();
    // Sempre na mesma ordem: duas ações nos mesmos registros não se esperam em círculo.
    for (const { table, id } of [...records].sort((a, b) => nameOf(a).localeCompare(nameOf(b)))) this.tables.set(table, [...this.tables.get(table) ?? [], id]);
  }

  get active(): boolean {
    return this.expected.size > 0 && !(this.untilWrite && this.wrote);
  }

  /** Só uma transação da rota trava de cada vez: a que ela abrir ao lado apenas confere, senão esperaria pela primeira para sempre. */
  hold(owner: object): boolean {
    this.holder ??= owner;
    return this.holder === owner;
  }

  leave(owner: object): void {
    if (this.holder === owner) this.holder = null;
  }

  /** As versões vistas por esta transação. `lock`: e ninguém as muda até ela terminar. */
  async read(send: Send, lock: boolean): Promise<Map<string, string | null>> {
    await send("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [this.scope.tenantId, this.scope.companyId]);
    const seen = new Map<string, string | null>([...this.expected.keys()].map((name) => [name, null]));
    for (const [table, ids] of this.tables) {
      // `NO KEY`: quem só aponta para o registro (chave estrangeira) não espera.
      const { rows } = await send(`SELECT id::text AS id, xmin::text AS version FROM public.${table} WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[]) ORDER BY id${lock ? ' FOR NO KEY UPDATE' : ''}`, [this.scope.tenantId, this.scope.companyId, ids]) as { rows: Row[] };
      for (const row of rows) seen.set(nameOf({ table, id: row.id.toLowerCase() }), row.version);
    }
    return seen;
  }

  matches(seen: ReadonlyMap<string, string | null>): boolean {
    return [...this.expected].every(([name, version]) => seen.get(name) === version);
  }

  adopt(seen: ReadonlyMap<string, string | null>): void {
    for (const [name, version] of seen) this.expected.set(name, version);
  }
}

/**
 * A resposta da rota, depois de olhar a trava. Quem recusou foi o banco; o que a rota disse sobre isso (um 500, ou um 200 de quem engoliu o erro) não
 * é o que aconteceu. Se ela já tinha gravado algo antes, ninguém sabe em que pé ficou: erro de servidor, que vira "incerto".
 */
export function guardedStatus(guard: RecordGuard | undefined): { status: number; body: { success: false; error: { code: string; message: string } } } | undefined {
  if (!guard?.changed) return undefined;
  const { code, message } = new RecordChangedError();
  return guard.wrote ? { status: 500, body: { success: false, error: { code, message: 'O registro mudou no meio da ação. Confira no DZ23.' } } } : { status: 409, body: { success: false, error: { code, message } } };
}
