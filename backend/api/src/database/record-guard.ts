/**
 * F7-FIX-K4 (achado 2), F7-FIX-K4B (N1, N4 e N5) e F7-FIX-K4C (A1 a A4, A7 e A8): o que a pessoa conferiu é o que a rota da ação encontra, e a rota só
 * faz o que a prévia disse.
 *
 * A confirmação anota a versão (`xmin`) dos registros ANTES de refazer a prévia. Enquanto a rota roda, cada transação dela abre conferindo as
 * mesmas versões, com as linhas travadas (`pool/context-pool.ts`): mudou, a transação não faz nada e o pedido termina em "o registro mudou". A rota
 * não precisa saber de nada, então vale para toda ação, inclusive as que ainda não têm ficha.
 *
 * A garantia não depende de a ficha estar certa. A regra é uma só, e na dúvida recusa:
 *
 *   alterar ou apagar   antes do `commit`, o banco conta as linhas que a transação alterou e apagou em TODAS as tabelas. Linha que já existia, não foi
 *                       conferida e não é das tabelas técnicas (lista curta, abaixo): nada fica gravado. Criar linha nova é livre. O dono que o servidor
 *                       achou sozinho (o título da parcela, a pessoa da venda) é travado e conferido, mas só pode mudar se a ficha disse (`alsoUpdates`).
 *   gravar de novo      uma segunda transação que grava só passa se a ficha avisou (`releaseAfterWrite`).
 *   falar com terceiro  o que sai do DZ23 é marcado no ponto de saída (`leaving-port.ts`), e não pela ficha. Saiu: nenhuma falha depois disso vira "nada
 *                       foi feito". O que só entra na fila de envio conta como saída quando o banco aceita a gravação.
 *   ainda ser dona      antes de cada `commit`, na mesma transação, o pedido é travado e conferido (`fence`, R-F7-87). Alguém já disse que não aconteceu:
 *                       a gravação é desfeita inteira. Valeu: a trilha do pedido ganha a marca do efeito junto, e "não aconteceu" deixa de ser aceito.
 *
 *   sair ainda dona     antes de cada saída, o pedido é travado e conferido outra vez, e a hora vai para a trilha (`claim`, K4H): a ação que ficou parada
 *                       entre gravar e enviar não envia por um pedido que já tem resposta, e ninguém responde por ela com o envio no ar.
 *
 * Uma parte que já valeu (gravada, ou lá fora) nunca é escondida: a resposta vira "incerto", e o limite não volta.
 *
 * Quem está na tela tem prioridade: a trava segue a ordem das rotas (documento antes da pessoa), nunca espera segurando outra, e desiste em poucos
 * segundos com "não foi feito".
 */
import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from './connection/client.js';

/**
 * As tabelas em que se sobe do registro para o dono dele, na ORDEM em que as rotas as travam. As outras entram depois, em ordem alfabética: `records`
 * aceita qualquer tabela com código, empresa e RLS (`shapeOf` confere no banco).
 */
export const GUARDED_TABLES = {
  sales_documents: { column: 'party_id', table: 'parties' },
  fin_payment_batches: null,
  fin_installments: { column: 'document_id', table: 'fin_documents' },
  fin_documents: { column: 'party_id', table: 'parties' },
  parties: null,
} as const satisfies Record<string, { column: string; table: string } | null>;

/**
 * Tabelas do próprio servidor, que mudam por baixo de uma ação sem mudar nada que a pessoa conferiria. Só entra aqui o que não é dado da empresa, com
 * o motivo; tabela de negócio vai na ficha (`records` ou `alsoUpdates`). Há teste que confere a lista.
 */
export const TECHNICAL_TABLES: Readonly<Record<string, string>> = {
  'public.document_sequences': 'só guarda o próximo número de orçamento, pedido, venda e contrato',
  'public.purchase_sequences': 'só guarda o próximo número de pedido de compra',
  'public.service_order_sequences': 'só guarda o próximo número de ordem de serviço',
};
/** Trilhas: só recebem linha nova. Registrar uma recusa não é ter feito uma parte da ação. */
export const TRAIL_TABLES: ReadonlySet<string> = new Set(['public.audit_trail']);

export interface RecordRef { table: string; id: string }
/** `version` vazia = o registro não existe para esta empresa. `owner`: a ficha não o citou; o servidor subiu até ele. */
export interface RecordVersion extends RecordRef { version: string | null; owner?: true }
/**
 * Como se chega de um registro conferido aos outros que a ação muda: `column` = a coluna de `table` que guarda o código de `of` (as parcelas do título);
 * `from` = a coluna de `of` que guarda o código de `table` (o título da parcela).
 */
export type RecordLink = { table: string; of: string } & ({ column: string; from?: undefined } | { from: string; column?: undefined });

/** A marca, na trilha do pedido, de que uma gravação da ação valeu. Uma por pedido (índice da migração 001260), gravada na transação do efeito. */
export const EFFECT_EVENT = 'connection.operation.effect';
/** Gravado antes de cada saída do DZ23: o prazo da ação conta de novo dali (K4H). */
export const LEAVING_EVENT = 'connection.operation.leaving';
/** Enquanto o pedido está assim, a ação pode terminar. `completed`: alguém disse que aconteceu, e terminar só confirma. */
const OWNING: ReadonlySet<unknown> = new Set(['running', 'uncertain', 'completed']);
/**
 * Trava o pedido e, se a gravação é efeito, põe a marca. A trava espera quem está respondendo pela pessoa, e lê o estado que ela deixou.
 * `$5`: algo já valeu ou já saiu, então a marca entra mesmo que o pedido não seja mais da ação.
 */
const FENCE = `WITH mine AS MATERIALIZED (SELECT o.tenant_id, o.company_id, o.id, o.agent_id, COALESCE(o.approved_by, o.requested_by) AS actor_id, o.request_id, o.status FROM public.agent_tool_operations AS o
    WHERE o.tenant_id = $1 AND o.company_id = $2 AND o.id = $3::uuid AND o.connection_id IS NOT NULL FOR NO KEY UPDATE),
  mark AS (INSERT INTO public.agent_tool_audit_events (id, tenant_id, company_id, operation_id, agent_id, actor_id, request_id, action, outcome, occurred_at)
    SELECT pg_catalog.gen_random_uuid(), mine.tenant_id, mine.company_id, mine.id, mine.agent_id, mine.actor_id, mine.request_id, '${EFFECT_EVENT}', 'success', pg_catalog.clock_timestamp() FROM mine
     WHERE $4::boolean AND ($5::boolean OR mine.status IN ('running', 'uncertain', 'completed')) ON CONFLICT DO NOTHING)
  SELECT mine.status FROM mine`;

/** O que impede de fazer duas vezes lá fora (`function-catalog/external-effects.ts`). `fila`: só sai pela fila. `chave`: só sai depois de registrado aqui. */
export type OutsideGuarantee = 'fila' | 'chave' | 'nenhuma';

export interface RecordScope { tenantId: string; companyId: string }
type Send = (text: string, values?: unknown[]) => Promise<unknown>;
type Row = { id: string; version: string };
/** O que uma transação já gravou numa tabela, pela conta do próprio banco. */
export interface TableWrites { inserted: number; updated: number; deleted: number }

const ORDER = Object.keys(GUARDED_TABLES);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const NAME = /^[a-z][a-z0-9_]{0,62}$/u;
const nameOf = ({ table, id }: RecordRef): string => `${table}:${id}`;
const place = (table: string): number => { const at = ORDER.indexOf(table); return at === -1 ? ORDER.length : at; };
const inOrder = (a: string, b: string): number => place(a) - place(b) || (a < b ? -1 : a > b ? 1 : 0);
/** Quantos registros ligados uma ação confere. Mais do que isto se faz na tela. */
export const MAX_LINKED = 500;

/** A ficha citou um nome de tabela e um código de verdade? Registro que não se acha não pode passar por "nada mudou". */
export const isRecordRef = (value: unknown): value is RecordRef => {
  const { table, id } = (value ?? {}) as { table?: unknown; id?: unknown };
  return typeof table === 'string' && NAME.test(table) && typeof id === 'string' && UUID.test(id);
};

/** A ficha fala de uma tabela ou coluna que não serve para conferir. */
export class RecordSourceError extends Error {
  constructor(detail: string) { super(`RECORD_SOURCE_INVALID: ${detail}`); this.name = 'RecordSourceError'; }
}
/** Registros ligados demais para conferir e travar numa ação. */
export class TooManyLinkedError extends Error {}

interface TableShape { columns: ReadonlyMap<string, string>; /** O papel da aplicação pode alterar a tabela: então pode travar a linha. */ locks: boolean }
/** O desenho das tabelas só muda com migração, e aí o processo é outro. Tabela que não serve não fica guardada. */
const shapes = new Map<string, TableShape>();

async function shapeOf(send: Send, table: string): Promise<TableShape> {
  const known = shapes.get(table);
  if (known) return known;
  if (!NAME.test(table)) throw new RecordSourceError(table.slice(0, 80));
  const { rows } = await send(`SELECT a.attname::text AS name, pg_catalog.format_type(a.atttypid, NULL) AS type, pg_catalog.has_any_column_privilege(c.oid, 'UPDATE') AS locks, c.relrowsecurity AND c.relforcerowsecurity AS guarded
    FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped WHERE c.oid = pg_catalog.to_regclass($1) AND c.relkind = 'r'`, [`public.${table}`]) as { rows: { name: string; type: string; locks: boolean; guarded: boolean }[] };
  const columns = new Map(rows.map(({ name, type }) => [name, type]));
  if (rows[0]?.guarded !== true || columns.get('id') !== 'uuid' || !columns.has('tenant_id') || !columns.has('company_id')) throw new RecordSourceError(`a tabela ${table} não existe, ou não tem código, empresa e isolamento por empresa`);
  const shape = { columns, locks: rows[0].locks };
  shapes.set(table, shape);
  return shape;
}

/** O comando de `$1, $2` na transação do Drizzle. */
const sendIn = (tx: DatabaseTransaction): Send => (text, values = []) => tx.execute(sql.join(text.split(/(\$\d+)/u).map((part) => (/^\$\d+$/u.test(part) ? sql`${sql.param(values[Number(part.slice(1)) - 1])}` : sql.raw(part)))));

const idsIn = (seen: ReadonlyMap<string, string | null>, table: string): string[] => [...seen].flatMap(([name, version]) => (version !== null && name.startsWith(`${table}:`) ? [name.slice(table.length + 1)] : []));

/** As linhas ligadas ao que já foi visto, com a versão de cada uma. */
async function linkedRows(send: Send, scope: RecordScope, { table, of, column, from }: RecordLink, seen: ReadonlyMap<string, string | null>, lock: boolean): Promise<Row[]> {
  const [shape, source] = [await shapeOf(send, table), await shapeOf(send, of)];
  const type = column === undefined ? source.columns.get(from!) : shape.columns.get(column);
  if (type !== 'uuid' && type !== 'text') throw new RecordSourceError(`a ligação de ${table} com ${of} não é uma coluna de código que exista`);
  const ids = idsIn(seen, of);
  const where = column === undefined ? `id::text IN (SELECT owner.${from!}::text FROM public.${of} AS owner WHERE owner.tenant_id = $1 AND owner.company_id = $2 AND owner.id = ANY($3::uuid[]))` : `${column} = ANY($3::${type}[])`;
  const { rows } = await send(`SELECT id::text AS id, xmin::text AS version FROM public.${table} WHERE tenant_id = $1 AND company_id = $2 AND ${where} ORDER BY id LIMIT ${MAX_LINKED + 1}${lock && shape.locks ? ' FOR NO KEY UPDATE NOWAIT' : ''}`, [scope.tenantId, scope.companyId, ids]) as { rows: Row[] };
  if (rows.length > MAX_LINKED) throw new TooManyLinkedError();
  return rows;
}

/** Os registros citados e, subindo, o título da parcela e a pessoa de cada um; depois, os ligados que a ficha diz mudar. Com a versão de agora. */
export async function readRecords(tx: DatabaseTransaction, scope: RecordScope, refs: readonly RecordRef[], links: readonly RecordLink[] = []): Promise<RecordVersion[]> {
  if (!refs.every(isRecordRef)) throw new Error('RECORD_REF_INVALID');
  const send = sendIn(tx);
  const seen = new Map<string, string | null>();
  const waiting = refs.map(({ table, id }) => ({ table, id: id.toLowerCase() }));
  while (waiting.length > 0) {
    const ref = waiting.shift()!;
    if (seen.has(nameOf(ref))) continue;
    await shapeOf(send, ref.table);
    const parent = (GUARDED_TABLES as Readonly<Record<string, { column: string; table: string } | null>>)[ref.table] ?? null;
    const { rows } = await send(`SELECT xmin::text AS version, ${parent ? `${parent.column}::text` : 'NULL::text'} AS parent FROM public.${ref.table} WHERE tenant_id = $1 AND company_id = $2 AND id = $3::uuid`, [scope.tenantId, scope.companyId, ref.id]) as { rows: { version: string; parent: string | null }[] };
    seen.set(nameOf(ref), rows[0]?.version ?? null);
    if (parent && rows[0]?.parent) waiting.push({ table: parent.table, id: rows[0].parent.toLowerCase() });
  }
  const told = new Set(refs.map(({ table, id }) => nameOf({ table, id: id.toLowerCase() })));
  for (const link of links) for (const row of await linkedRows(send, scope, link, seen, false)) {
    const name = nameOf({ table: link.table, id: row.id.toLowerCase() });
    seen.set(name, row.version);
    told.add(name);
  }
  return [...seen].map(([name, version]) => { const cut = name.indexOf(':'); return { table: name.slice(0, cut), id: name.slice(cut + 1), version, ...(told.has(name) ? {} : { owner: true as const }) }; });
}

const REFUSALS = {
  mudou: ['OPERATION_RECORD_CHANGED', 'O registro mudou depois que a prévia foi conferida. Nada foi feito. Prepare de novo.'],
  ocupado: ['OPERATION_RECORD_BUSY', 'Há outra pessoa usando este registro agora. Nada foi feito. Prepare de novo em instantes.'],
  ficha: ['OPERATION_CARD_INVALID', 'Esta função tentou mudar um registro que não estava na prévia. Nada foi feito. Use a tela do DZ23.'],
  etapas: ['OPERATION_CARD_INVALID', 'Esta função tentou gravar em mais de uma etapa sem avisar. Use a tela do DZ23.'],
  terceiro: ['OPERATION_CARD_INVALID', 'Esta função tentou falar com um serviço de fora sem avisar na prévia. Nada foi feito. Use a tela do DZ23.'],
  parado: ['OPERATION_STOPPED', 'A ação demorou demais, ou já tinha resposta, e foi parada antes de gravar. Nada foi feito. Prepare de novo.'],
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

/** `registros`: mudou o que a ficha não disse. `etapas`: gravou em mais de uma transação sem avisar. `terceiro`: falou com alguém de fora sem avisar. */
export type CardProblem = 'registros' | 'etapas' | 'terceiro';

export interface RecordGuardOptions {
  /** Depois da primeira gravação a rota não para mais no meio (`releaseAfterWrite`). */
  untilWrite?: boolean;
  /** A ficha disse com quem a rota fala fora do DZ23 (`sendsOut`). */
  sendsOut?: boolean;
  /** A garantia da rota com quem está de fora. Sem ela, vale só o aviso. */
  outside?: OutsideGuarantee | undefined;
  /**
   * K4H: antes de falar com alguém de fora, numa transação própria, o pedido é travado e a hora da saída fica na trilha. `false` = ele não é mais desta
   * ação, e nada sai. Sem isto vale só a memória do processo; toda ação de verdade o passa (`prepare.service.ts`, há teste).
   */
  claim?: () => Promise<boolean>;
  /** Os outros registros que a rota muda, e como se chega a eles (`alsoUpdates`). */
  links?: readonly RecordLink[];
  /** Avisa quem guarda a ficha, mesmo que ninguém mais espere pela rota. */
  onProblem?: (problem: CardProblem, detail: string) => void;
  /** Quanto a ação espera por quem está usando o registro. Só teste troca. */
  waitMs?: number;
}

const RETRY_MS = 100;
/** Entre pedir para sair e sair. Passou disto, o processo ficou parado: a hora gravada já não vale. */
const LEAVE_WITHIN_MS = 60_000;
/** Quanto qualquer outra trava pode segurar a ação depois que ela já tem os registros. */
export const LOCK_TIMEOUT_MS = 5_000;

export class RecordGuard {
  /** Uma transação da rota foi recusada, e por quê. */
  refused: RecordRefusal | undefined;
  /** Um comando da rota esperou demais por outra pessoa, ou os dois se esperavam. */
  blocked = false;
  /** Quantas transações da rota gravaram. */
  writes = 0;
  /** Alguma gravou mais do que a trilha. */
  kept = false;
  /** O primeiro ponto por onde algo pode ter saído do DZ23. Nunca volta a vazio. */
  out: string | undefined;
  /** Ficou gravado algo que a ficha não disse, e desfazer seria pior: o resultado não pode ser "feito" nem "nada foi feito". */
  doubt = false;
  readonly untilWrite: boolean;
  readonly sendsOut: boolean;
  /** Um `commit` já foi pedido ao banco e ele ainda não respondeu (ou a conexão caiu). */
  private committing = 0;
  /** A conexão caiu no meio de um `commit`: ninguém sabe se ele valeu. */
  private lost = false;
  /** Algo foi posto na fila de envio: sai do DZ23 se a transação valer. */
  private queued: string | undefined;
  private found: CardProblem | undefined;
  private readonly expected: Map<string, string | null>;
  /** Os donos que a ficha não citou: conferidos, e a ação não pode mudá-los. */
  private readonly owners: ReadonlySet<string>;
  private readonly tables = new Map<string, Set<string>>();
  private holder: object | null = null;

  constructor(private readonly scope: RecordScope, records: readonly RecordVersion[], private readonly options: RecordGuardOptions = {}) {
    this.untilWrite = options.untilWrite === true;
    this.sendsOut = options.sendsOut === true;
    this.expected = new Map(records.map((record) => [nameOf(record), record.version]));
    this.owners = new Set(records.filter(({ owner }) => owner === true).map(nameOf));
    for (const table of [...new Set(records.map((record) => record.table))].sort(inOrder)) this.tables.set(table, new Set(records.filter((record) => record.table === table).map(({ id }) => id).sort()));
  }

  get wrote(): boolean { return this.writes > 0; }

  /** Alguma parte da ação já valeu, ou pode ter valido. */
  get left(): boolean { return this.wrote || this.committing > 0 || this.lost || this.out !== undefined || this.doubt; }

  /** Não dá para saber se um `commit` valeu: ficou sem resposta, ou a rota já disse que falhou e o banco ainda não respondeu. */
  undecided(failed: boolean): boolean { return this.lost || (failed && this.committing > 0); }

  /** A rota não para mais no meio: já gravou e a ficha avisou que há mais, ou já falou com alguém de fora e precisa registrar o que houve. */
  get released(): boolean { return (this.untilWrite && this.wrote) || this.out !== undefined; }

  get problem(): CardProblem | undefined { return this.found; }

  report(problem: CardProblem, detail: string): void {
    this.found ??= problem;
    this.options.onProblem?.(problem, detail);
  }

  /** Algo vai sair por uma porta do sistema. Sem a ficha avisar, com a ação já recusada, ou com o pedido respondido por outra pessoa, não sai. */
  async leaving(port: string): Promise<void> {
    const check = () => { this.mayLeave(port, this.direct ? undefined : `${port}, antes de ficar registrado no DZ23`); };
    check();
    const asked = Date.now();
    let mine: boolean;
    try {
      mine = await this.options.claim?.() ?? true;
    } catch (error) {
      throw this.held(isBusy(error) ? 'ocupado' : 'parado', error);
    }
    if (!mine || Date.now() - asked > LEAVE_WITHIN_MS) throw this.held('parado');
    // Quem esperava pode ter desistido enquanto o banco respondia.
    check();
    this.out ??= port;
  }

  /** Esta saída não acontece. Se outra já aconteceu, a rota ainda precisa registrar o que houve com ela. */
  private held(refusal: RecordRefusal, cause?: unknown): RecordGuardError {
    if (this.out === undefined) this.refused ??= refusal;
    return Object.assign(new RecordGuardError(refusal), cause === undefined ? {} : { cause });
  }

  /** Algo entra na fila de envio: quem decide enviar é esta ação, embora outro trabalho envie depois. Vale como saída quando o banco aceitar a gravação. */
  queueing(port: string): void {
    this.mayLeave(port);
    this.queued ??= port;
  }

  /** A transação acabou: o que ela pôs na fila já contou como saída, ou não existe. */
  undone(): void { this.queued = undefined; }

  /** Pode falar com quem está de fora sem passar pela fila? Com chave de repetição, só depois de a gravação que guarda a chave ter valido. */
  private get direct(): boolean {
    const { outside } = this.options;
    return this.out !== undefined || (outside === 'chave' ? this.kept : outside !== 'fila');
  }

  private mayLeave(port: string, early?: string): void {
    if (this.refused !== undefined) throw new RecordGuardError(this.refused);
    if (this.sendsOut && early === undefined) return;
    this.refused = 'terceiro';
    this.report('terceiro', this.sendsOut ? early! : port);
    throw new RecordGuardError('terceiro');
  }

  /** Já saiu: a rede viu um pedido que não passou por porta nenhuma. Não dá mais para impedir, só para dizer a verdade: sem o aviso da ficha, nem "feito" serve. */
  wentOut(port: string): void {
    const first = this.out === undefined;
    const allowed = this.sendsOut && this.direct;
    this.out ??= port;
    if (!allowed) this.doubt = true;
    if (first && !allowed) this.report('terceiro', port);
    else if (this.refused !== undefined) this.report('terceiro', `${port}, depois da recusa`);
  }

  /** Quem esperava desistiu. `true` = nada foi gravado nem saiu, e nada mais vai: a rota que ficou para trás não grava. */
  abandon(): boolean {
    if (this.left) return false;
    this.refused ??= 'parado';
    return true;
  }

  /** Só uma transação da rota trava de cada vez: a que ela abrir ao lado apenas confere, senão esperaria pela primeira para sempre. */
  hold(owner: object): boolean {
    this.holder ??= owner;
    return this.holder === owner;
  }

  leave(owner: object): void {
    if (this.holder === owner) this.holder = null;
  }

  /** As versões vistas por esta transação, com os ligados que existem agora. */
  async read(send: Send, lock = false): Promise<Map<string, string | null>> {
    await this.enter(send);
    const seen = new Map<string, string | null>([...this.expected.keys()].map((name) => [name, null]));
    for (const [table, ids] of this.tables) {
      const { locks } = await shapeOf(send, table);
      // `NO KEY`: quem só aponta para o registro (chave estrangeira) não espera.
      const { rows } = await send(`SELECT id::text AS id, xmin::text AS version FROM public.${table} WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[]) ORDER BY id${lock && locks ? ' FOR NO KEY UPDATE NOWAIT' : ''}`, [this.scope.tenantId, this.scope.companyId, [...ids]]) as { rows: Row[] };
      for (const row of rows) seen.set(nameOf({ table, id: row.id.toLowerCase() }), row.version);
    }
    for (const link of this.options.links ?? []) for (const row of await linkedRows(send, this.scope, link, seen, lock)) seen.set(nameOf({ table: link.table, id: row.id.toLowerCase() }), row.version);
    return seen;
  }

  /**
   * As mesmas versões, e ninguém as muda até a transação terminar. Alguém está com um dos registros: solta todos, espera um pouco e tenta de novo.
   * Assim a ação nunca segura um registro esperando por outro, e quem está na tela não é derrubado por ela.
   */
  async lock(send: Send): Promise<Map<string, string | null>> {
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
        if (Date.now() >= deadline || this.refused !== undefined) throw new RecordGuardError(this.refused ?? 'ocupado');
        await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
      }
    }
  }

  /** Tudo igual ao que foi conferido, e nenhum registro ligado a mais. */
  matches(seen: ReadonlyMap<string, string | null>): boolean {
    return seen.size === this.expected.size && [...this.expected].every(([name, version]) => seen.get(name) === version);
  }

  /**
   * Antes do `commit` de uma transação que gravou: ela pode valer? Recusa lança; o que não dá mais para desfazer vira dúvida. `locked`: os registros
   * conferidos estão travados por ela, então toda diferença neles é obra dela.
   */
  async settle(send: Send, writes: ReadonlyMap<string, TableWrites>, locked: boolean): Promise<void> {
    if (this.refused !== undefined) throw new RecordGuardError(this.refused);
    const seen = await this.read(send);
    if (this.wrote && !this.untilWrite) this.wrong('etapas', [...writes.keys()].join(', '));
    const strays = await this.strays(send, writes, seen, locked);
    if (strays.length > 0) this.wrong('registros', strays.join(', '));
    if (this.untilWrite || this.released) await this.remember(send, writes, seen);
  }

  /**
   * R-F7-87: a última conferência antes do `commit`, na mesma transação. O pedido fica travado até ele valer, então ninguém responde por ele no meio.
   * Não é mais da ação: desfaz tudo. Se uma parte já valeu ou já saiu do DZ23, desfazer o registro esconderia o que houve: grava, com a marca.
   */
  async fence(send: Send, operation: string | null, writes: ReadonlyMap<string, TableWrites>): Promise<void> {
    if (operation === null) throw new Error('OPERATION_MISSING: ação com registros conferidos e sem pedido');
    const past = this.kept || this.out !== undefined || this.doubt;
    const effect = past || this.queued !== undefined || [...writes.keys()].some((name) => !TRAIL_TABLES.has(name));
    let status: unknown;
    try {
      ({ rows: [{ status } = { status: undefined }] } = await send(FENCE, [this.scope.tenantId, this.scope.companyId, operation, effect, past]) as { rows: { status?: unknown }[] });
    } catch (error) {
      if (isLockFailure(error)) this.blocked = true;
      // 40001: o pedido mudou depois do retrato desta transação. Ela não sabe o que virou, e não grava.
      if (codeOf(error) !== '40001' || past) throw error;
    }
    if (past || OWNING.has(status)) return;
    this.refused = 'parado';
    throw new RecordGuardError('parado');
  }

  /** O `commit` vai sair agora. Devolve quem anota o que o banco respondeu. */
  commit(writes: ReadonlyMap<string, TableWrites>): (answer: CommitAnswer) => void {
    if (this.refused !== undefined) throw new RecordGuardError(this.refused);
    this.committing += 1;
    return (answer) => {
      this.committing -= 1;
      if (answer === 'desfeito') { this.undone(); return; }
      this.out ??= this.queued;
      this.queued = undefined;
      if (answer === 'sem resposta') { this.lost = true; return; }
      this.writes += 1;
      this.kept ||= [...writes.keys()].some((name) => !TRAIL_TABLES.has(name));
    };
  }

  private wrong(problem: 'etapas' | 'registros', detail: string): void {
    this.report(problem, detail);
    if (this.released) { this.doubt = true; return; }
    this.refused = problem === 'etapas' ? 'etapas' : 'ficha';
    throw new RecordGuardError(this.refused);
  }

  /**
   * Em que tabelas a transação alterou ou apagou linha que já existia e que ninguém conferiu? As contas são do banco. Com `T` = linhas de agora escritas
   * por ela, `I` = as que criou, `D` = as que apagou e `G` = as conferidas que apagou: toda linha criada continua lá (`T`) ou foi apagada por ela mesma
   * (`D - G`). Se `T` não é `I - (D - G)`, sobrou linha dos outros. Tabela que o papel da aplicação não lê conta como mexida.
   * O dono que a ficha não citou não está entre as conferidas: se ESTA transação o escreveu, é linha dos outros.
   */
  private async strays(send: Send, writes: ReadonlyMap<string, TableWrites>, seen: ReadonlyMap<string, string | null>, locked: boolean): Promise<string[]> {
    const strays: string[] = [];
    for (const [name, { inserted, updated, deleted }] of writes) {
      if (updated + deleted === 0 || Object.hasOwn(TECHNICAL_TABLES, name)) continue;
      const table = name.startsWith('public.') ? name.slice('public.'.length) : undefined;
      if (table === undefined || !NAME.test(table)) { strays.push(name); continue; }
      const now = [...seen].filter(([record]) => record.startsWith(`${table}:`)).map(([record, after]) => ({ id: record.slice(table.length + 1), before: this.owners.has(record) ? undefined : this.expected.get(record), after }));
      // Cada registro conferido que mudou explica uma alteração. Se a conta fecha, não houve outra.
      const mine = now.filter(({ before }) => before !== undefined);
      const changed = mine.filter(({ before, after }) => before !== after).length;
      if (locked && updated + deleted <= changed) continue;
      const gone = mine.filter(({ before, after }) => before !== null && after === null).length;
      const touched = await this.touched(send, table, mine.map(({ id }) => id));
      // Alterou, e nada do que ela vê mudou: a linha é de outra empresa.
      const unseen = updated > 0 && touched === 0 && inserted + deleted + changed === 0;
      if (touched === null || unseen || touched !== inserted - (deleted - gone)) strays.push(name);
    }
    return strays;
  }

  /** Quantas linhas ESTA transação (ou um pedaço dela) escreveu fora as conferidas. `null` = não dá para ver. */
  private async touched(send: Send, table: string, mine: readonly string[]): Promise<number | null> {
    await send('SAVEPOINT dz23_conta');
    try {
      const { rows } = await send(`SELECT pg_catalog.count(*)::text AS n FROM public.${table} WHERE ${OWN}${mine.length === 0 ? '' : ' AND NOT (id = ANY($1::uuid[]))'}`, mine.length === 0 ? [] : [mine]) as { rows: { n: string }[] };
      await send('RELEASE SAVEPOINT dz23_conta');
      return Number(rows[0]!.n);
    } catch (error) {
      if (codeOf(error) !== '42501') throw error;
      await send('ROLLBACK TO SAVEPOINT dz23_conta');
      return null;
    }
  }

  /** A rota ainda vai gravar: o que ela criou agora é dela, e o que mudou nos conferidos também. */
  private async remember(send: Send, writes: ReadonlyMap<string, TableWrites>, seen: ReadonlyMap<string, string | null>): Promise<void> {
    for (const [name, version] of seen) this.expect(name, version);
    for (const [name, { inserted }] of writes) {
      const table = name.slice(name.indexOf('.') + 1);
      if (inserted === 0 || TRAIL_TABLES.has(name) || !name.startsWith('public.') || !await shapeOf(send, table).then(() => true, (error: unknown) => { if (error instanceof RecordSourceError) return false; throw error; })) continue;
      const { rows } = await send(`SELECT id::text AS id, xmin::text AS version FROM public.${table} WHERE ${OWN}`) as { rows: Row[] };
      for (const row of rows) this.expect(nameOf({ table, id: row.id.toLowerCase() }), row.version);
    }
  }

  private expect(name: string, version: string | null): void {
    this.expected.set(name, version);
    const cut = name.indexOf(':');
    const ids = this.tables.get(name.slice(0, cut)) ?? new Set<string>();
    this.tables.set(name.slice(0, cut), ids.add(name.slice(cut + 1)));
  }

  private async enter(send: Send): Promise<void> {
    await send("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('lock_timeout', $3, true)", [this.scope.tenantId, this.scope.companyId, String(LOCK_TIMEOUT_MS)]);
  }
}

/** A linha foi escrita por esta transação, ou por um pedaço dela (`savepoint`): quem é de fora e já se vê está terminado, nunca "em andamento". */
const OWN = `CASE WHEN pg_catalog.age(xmin) <= 0 THEN pg_catalog.pg_xact_status((((pg_catalog.pg_current_xact_id()::text::bigint >> 32) << 32) + xmin::text::bigint)::text::xid8) = 'in progress' ELSE false END`;

const LOCK_NOT_AVAILABLE = '55P03';
const DEADLOCK = '40P01';
export const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
/** O que o banco disse do `commit`. `sem resposta`: a conexão caiu, e ele pode ter valido. */
export type CommitAnswer = 'aceito' | 'desfeito' | 'sem resposta';
/** Só estes erros do Postgres, no `commit`, garantem que nada valeu: conflito entre transações e regra do banco que não passou. */
export const isUndone = (error: unknown): boolean => /^(?:40001|40P01|23[0-9A-Z]{3})$/u.test(String(codeOf(error)));
/** Outra pessoa estava com o que a rota precisava. */
export const isLockFailure = (error: unknown): boolean => codeOf(error) === LOCK_NOT_AVAILABLE || codeOf(error) === DEADLOCK;
/** O mesmo, também quando a biblioteca do banco embrulhou o erro. */
export const isBusy = (error: unknown): boolean => isLockFailure(error) || isLockFailure((error as { cause?: unknown } | null)?.cause);

export const OUTSIDE_UNKNOWN = 'OPERATION_OUTSIDE_UNKNOWN';
type GuardedAnswer = { status: number; body: { success: false; error: { code: string; message: string } } };
const answerOf = (status: number, code: string, message: string): GuardedAnswer => ({ status, body: { success: false, error: { code, message } } });

/**
 * A resposta da rota, depois de olhar a trava. Quem recusou foi o servidor; o que a rota disse sobre isso (um 500, ou um 200 de quem engoliu o erro)
 * não é o que aconteceu. "Nada foi feito" só com certeza: se uma parte já valeu, aqui ou lá fora, é erro de servidor, que vira "incerto".
 */
export function guardedStatus(guard: RecordGuard | undefined, status: number): GuardedAnswer | undefined {
  if (!guard) return undefined;
  const failed = status >= 400;
  // Esperou demais por outra pessoa: vale quando a rota falhou no servidor, e também quando ela engoliu a falha e disse que deu certo.
  const refusal = guard.refused ?? (guard.blocked && !guard.left && (status >= 500 || !failed) ? 'ocupado' : undefined);
  if (refusal !== undefined && !guard.left) { const { code, message } = new RecordGuardError(refusal); return answerOf(409, code, message); }
  if (refusal === undefined && !guard.doubt && !guard.undecided(failed) && !(guard.blocked && !failed) && !(failed && (guard.out !== undefined || guard.kept))) return undefined;
  if (guard.out === undefined && !guard.wrote && guard.undecided(failed)) return answerOf(500, 'OPERATION_WRITE_UNKNOWN', 'O banco não confirmou se a ação ficou gravada. Confira no DZ23 antes de pedir de novo.');
  return guard.out !== undefined
    ? answerOf(500, OUTSIDE_UNKNOWN, 'Algo pode ter saído do DZ23 antes da falha. Confira no DZ23 antes de pedir de novo.')
    : answerOf(500, refusal === undefined ? 'OPERATION_PARTIAL' : new RecordGuardError(refusal).code, 'Uma parte da ação ficou gravada. Confira no DZ23 antes de pedir de novo.');
}