/**
 * F7-K4 (R-F7-74): o pedido de uma conexão, em `agent_tool_operations`. A mesma tabela da C5, mas cada caminho só enxerga o seu: aqui, só
 * linha com `connection_id`; na C5, só linha sem.
 *
 * Quem decide o que pode mudar é o banco (gatilho da migração 001210): conteúdo, prévia, valor e prazo não mudam, e o estado só anda para a
 * frente. `start` é a única porta para `running`: troca condicional numa linha travada, então de vinte confirmações juntas uma ganha.
 */
import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { canonicalJson, sha256 } from '../agent-executions/action-preview.js';
import { integerOf, rowsOf } from '../connection-permissions/connection-permissions.repository.js';
import { withoutAuditOrigin } from '../audit-trail/audit-origin.js';
import { EFFECT_EVENT, LEAVING_EVENT, LOCK_TIMEOUT_MS, isBusy } from '../database/record-guard.js';
import { IntegrationCredentialCrypto } from '../integration-connections/integration-credential.crypto.js';

import type { SQL } from 'drizzle-orm';
import type { ConnectionScope } from '../connection-permissions/types.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { EncryptedCredentialEnvelope } from '../integration-connections/integration-connection.types.js';
import type { Likeness } from './same-request.js';
import type { TouchedRecord } from './types.js';

export type OperationStatus = 'pending_approval' | 'running' | 'completed' | 'failed' | 'uncertain' | 'cancelled' | 'denied' | 'expired';

/** O que a pessoa lê. Texto que veio do cadastro já está limpo, cortado e entre aspas. */
export interface OperationPreview {
  summary: string;
  /** `null` = a ação não tem valor, ou não dá para saber (e aí vai para a tela). */
  amountCents: number | null;
  effects: string[];
  reversible: boolean;
  undoNote: string | null;
  recipients: string[];
}

export interface OperationOutput { status: number | null; data: unknown; foreignText: boolean; notice: string | null; /** O motivo da recusa, como a tela diz. */ message: string | null; /** Uma pessoa escreveu `message`: a conexão a lê sem dado pessoal. */ byPerson?: true }

export interface ConnectionOperation extends ConnectionScope {
  id: string;
  connectionId: string;
  functionKey: string;
  requestedBy: string;
  requestId: string;
  idempotencyKey: string;
  status: OperationStatus;
  payloadHash: string;
  /** Como a IA mandou, sem a chave de repetição. */
  input: unknown;
  previewHash: string;
  preview: OperationPreview;
  fingerprint: string;
  needsScreen: boolean;
  touchReason: string | null;
  /** Quem confirmou na tela. Vazio = confirmado pela conexão. */
  approvedBy: string | null;
  expired: boolean;
  /** Em andamento há mais tempo do que qualquer rota leva: quem rodava caiu. */
  abandoned: boolean;
  expiresAt: Date;
  completedAt: Date | null;
  errorCode: string | null;
  output: OperationOutput | null;
  /** Passou do prazo de guarda: o conteúdo foi apagado; ficam o estado, os hashes e a trilha. */
  purged: boolean;
}

/**
 * Um pedido com o mesmo conteúdo, ou quase, na mesma empresa, por qualquer conexão. O `incerto` e o `em_andamento` levam o novo para a tela. Depois de
 * `UNCERTAIN_DAYS` sem ninguém saber, o incerto que só mexe no próprio DZ23 e não tem valor vira `incerto_antigo`: o resumo avisa, e a função não fica
 * presa (F7-FIX-K4C, A5). Com valor, ou falando com alguém de fora, não há prazo: só a prova de fora ou uma pessoa resolve (F7-FIX-K4E, `resolve`).
 */
export interface SameOperation { id: string; state: 'incerto' | 'em_andamento' | 'concluido' | 'incerto_antigo'; at: Date; likeness: Likeness }
/** Sem resultado certo: outra igual pode fazer duas vezes. */
export const isOpen = ({ state }: Pick<SameOperation, 'state'>): boolean => state === 'incerto' || state === 'em_andamento';
export const UNCERTAIN_DAYS = 7;
/** O que procurar: a função e a comparação do conteúdo (`same-request.ts`). */
export interface SameQuery { functionKey: string; payloadHash: string; /** A dúvida perde a força com o tempo? */ expires: boolean; likeness: (stored: unknown, open: boolean) => Likeness | undefined }

export class TooManyPendingError extends Error {}

/** O que a tela mostra do pedido além da prévia (F7-FIX-K4F). */
export interface ScreenFacts {
  startedAt: Date | null;
  /** Até quando a ação ainda pode estar rodando. `null` = não pode mais. */
  runningUntil: Date | null;
  /** Quando a primeira gravação da ação valeu, pela marca na trilha do pedido. `null` = nenhuma. */
  effectAt: Date | null;
  /** Quem conferiu por fora e respondeu. */
  answered: { at: Date; by: string; happened: boolean } | null;
}
export const NO_FACTS: ScreenFacts = { startedAt: null, runningUntil: null, effectAt: null, answered: null };
/** O que uma resposta conseguiu: `gravada`; `sem_duvida`: já havia resultado; `efeito`: a ação já gravou; `ocupado`: ela está gravando agora; data: pode rodar até ali. */
export type Answered = 'gravada' | 'sem_duvida' | 'efeito' | 'ocupado' | Date;
/** O ponto da lista onde a página parou: o último pedido examinado. */
export interface ListCursor { mine: boolean; at: string; id: string }
/** Os pedidos que uma pessoa pode resolver, ou os que alguém já resolveu. */
export type OperationList = 'duvida' | 'historico';
/** O histórico vai até aqui: depois, o motivo escrito é apagado. */
const HISTORY_DAYS = 90;
/** Escrito no comando, e não como parâmetro: o índice só vale para este valor. */
const EFFECT = sql.raw(`'${EFFECT_EVENT}'`);
const ANSWERS = sql`('connection.operation.resolve_done', 'connection.operation.resolve_not_done')`;

export type NewOperation = Pick<ConnectionOperation, 'tenantId' | 'companyId' | 'id' | 'connectionId' | 'functionKey' | 'requestedBy' | 'requestId' | 'idempotencyKey' | 'payloadHash' | 'input' | 'previewHash' | 'preview' | 'fingerprint' | 'touchReason'>;
export type OperationEvent = { action: string; outcome: 'success' | 'rejected' | 'failed'; actorId: string; requestId: string; errorCode?: string | undefined };

/** Quanto a resposta de uma pessoa espera pela ação que está gravando. */
const ANSWER_WAIT_MS = 3_000;
/** Quanto quem só consulta espera por ela: o pedido continua como está, e a próxima consulta confere. */
const LOOK_WAIT_MS = 500;

const waitAtMost = (ms: number): SQL => sql`SELECT pg_catalog.set_config('lock_timeout', ${String(ms)}, true)`;
/** Muito além do tempo de uma rota (30 s). O mesmo prazo do limite (`usage.ts`). */
const ABANDONED_MINUTES = 10;
const RUNNING_FOR = sql`pg_catalog.make_interval(mins => ${ABANDONED_MINUTES})`;
/** A última saída do DZ23 que ainda conta no prazo: o que é mais velho do que ele não muda nada, e a trilha é procurada só nesses minutos. */
const lastLeft = (operation: 'o' | 'agent_tool_operations'): SQL => sql`(SELECT pg_catalog.max(gone.occurred_at) FROM public.agent_tool_audit_events AS gone WHERE gone.tenant_id = ${sql.raw(operation)}.tenant_id AND gone.company_id = ${sql.raw(operation)}.company_id
  AND gone.operation_id = ${sql.raw(operation)}.id AND gone.action = ${LEAVING_EVENT} AND gone.occurred_at > pg_catalog.clock_timestamp() - ${RUNNING_FOR})`;
/** Quem rodava caiu, ou parou: nem começou nem falou com alguém de fora nos últimos minutos. */
const isAbandoned = (operation: 'o' | 'agent_tool_operations'): SQL => sql`(${sql.raw(operation)}.started_at < pg_catalog.clock_timestamp() - ${RUNNING_FOR} AND ${lastLeft(operation)} IS NULL)`;
/** Pedidos esperando confirmação, por conexão. Uma pessoa não confere mais do que isto em 10 minutos. */
export const MAX_PENDING = 50;
/** Quantos pedidos guardados da função são comparados: os de conteúdo idêntico, depois os sem resultado certo, depois os concluídos mais novos. Se só os sem resultado já enchem a conta, o novo é tratado como parecido. */
const MAX_COMPARED = 300;
/** O que fica no lugar do conteúdo apagado (migração 001220). */
const PURGED_PREVIEW: Omit<OperationPreview, 'amountCents'> = { summary: 'O conteúdo deste pedido já passou do prazo de guarda.', effects: [], reversible: false, undoNote: null, recipients: [] };

export class ConnectionOperationRepository {
  private readonly crypto: IntegrationCredentialCrypto;

  constructor(private readonly database: Pick<DatabaseService, 'withTenantScope'>, secret: string) {
    this.crypto = new IntegrationCredentialCrypto({ secret, keyId: 'agent-tool-payload-v1' });
  }

  find(scope: ConnectionScope, id: string): Promise<ConnectionOperation | undefined> {
    return this.inScope(scope, (tx) => this.read(tx, scope, sql`id = ${id}::uuid`));
  }

  findByKey(scope: ConnectionScope, idempotencyKey: string): Promise<ConnectionOperation | undefined> {
    return this.inScope(scope, (tx) => this.read(tx, scope, sql`idempotency_key = ${idempotencyKey}`));
  }

  /** Dois pedidos com a mesma chave: vale o primeiro, e os dois recebem o que está gravado. */
  insert(operation: NewOperation, event: OperationEvent): Promise<ConnectionOperation> {
    return this.inScope(operation, async (tx) => {
      // Uma fila por conexão: muitos preparos juntos não passam do teto.
      await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`pedidos:${operation.tenantId}:${operation.companyId}:${operation.connectionId}`}, 0))`);
      const known = await this.read(tx, operation, sql`idempotency_key = ${operation.idempotencyKey}`);
      if (known) return known;
      const [waiting] = await rowsOf(tx, sql`SELECT pg_catalog.count(*) AS n FROM public.agent_tool_operations WHERE tenant_id = ${operation.tenantId} AND company_id = ${operation.companyId} AND connection_id = ${operation.connectionId}::uuid
        AND status = 'pending_approval' AND expires_at > pg_catalog.clock_timestamp()`);
      if (integerOf(waiting?.n) >= MAX_PENDING) throw new TooManyPendingError();
      return this.insertIn(tx, operation, event);
    });
  }

  /** O registro mudou: o pedido antigo morre e o novo nasce na mesma transação. `undefined` = o antigo já não esperava confirmação. */
  replace(old: ConnectionOperation, next: NewOperation, event: OperationEvent): Promise<ConnectionOperation | undefined> {
    return this.inScope(old, async (tx) => {
      if (!await this.move(tx, old, 'pending_approval', 'cancelled', sql`, error_code = 'OPERATION_CHANGED', completed_at = pg_catalog.clock_timestamp()`)) return undefined;
      await this.record(tx, old, { ...event, action: 'connection.operation.changed', outcome: 'rejected', errorCode: 'OPERATION_CHANGED' });
      return this.insertIn(tx, next, event);
    });
  }

  /**
   * `true` = esta chamada, e só ela, executa. `check` roda na mesma transação, com o pedido travado; recusar ali não deixa nada para trás.
   * `approvedBy`: a pessoa que confirmou na tela. `same`: o pedido igual que a prévia mostrou; se agora é outro, não começa, e a prévia é refeita.
   */
  start(operation: ConnectionOperation, event: OperationEvent, check: (tx: DatabaseTransaction) => Promise<void>, { approvedBy, same, query }: { approvedBy?: string; same: SameOperation | undefined; query: SameQuery }): Promise<boolean> {
    return this.inScope(operation, async (tx) => {
      // Dois pedidos da mesma função entram em fila: o segundo já encontra o primeiro, mesmo escrito de outro jeito.
      await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`igual:${operation.tenantId}:${operation.companyId}:${query.functionKey}`}, 0))`);
      const now = await this.sameIn(tx, operation, query, operation.id);
      if (now?.id !== same?.id || now?.state !== same?.state || now?.likeness !== same?.likeness) return false;
      const [locked] = await rowsOf(tx, sql`SELECT status, expires_at > pg_catalog.clock_timestamp() AS alive, needs_screen FROM public.agent_tool_operations WHERE ${this.at(operation)} FOR UPDATE`);
      if (locked?.status !== 'pending_approval' || locked.alive !== true || (locked.needs_screen === true && approvedBy === undefined)) return false;
      await check(tx);
      const approval = approvedBy === undefined ? sql`` : sql`, approved_by = ${approvedBy}, approved_at = pg_catalog.clock_timestamp()`;
      await this.move(tx, operation, 'pending_approval', 'running', sql`, started_at = pg_catalog.clock_timestamp()${approval}`);
      await this.record(tx, operation, event);
      return true;
    });
  }

  /** `false` = outra chamada já tinha dito o resultado. `looking`: quem chama só consulta, e não espera a ação que está gravando agora (F7-FIX-K4G). */
  async finish(operation: ConnectionOperation, from: 'running' | 'uncertain', to: 'completed' | 'failed' | 'uncertain', output: OperationOutput, event: OperationEvent, { looking = false } = {}): Promise<boolean> {
    const text = canonicalJson(output);
    const envelope = JSON.stringify(this.crypto.encrypt(text, this.context(operation)));
    const saved = this.inScope(operation, async (tx) => {
      if (looking) await tx.execute(waitAtMost(LOOK_WAIT_MS));
      const done = to === 'uncertain' ? sql`` : sql`, completed_at = pg_catalog.clock_timestamp()`;
      if (!await this.move(tx, operation, from, to, sql`, output_hash = ${sha256(text)}, output_envelope = ${envelope}::jsonb, error_code = ${event.errorCode ?? null}${done}`)) return false;
      await this.record(tx, operation, event);
      return true;
    });
    return looking ? saved.catch((error: unknown) => { if (isBusy(error)) return false; throw error; }) : saved;
  }

  /**
   * K4H: a ação vai falar com alguém de fora. O pedido é travado e tem de ser dela; a hora fica na trilha, e o prazo dela conta dali. Transação própria, fora
   * da trava dos registros: vale mesmo que a rota não grave mais nada.
   */
  leave(scope: ConnectionScope, id: string): Promise<boolean> {
    return withoutAuditOrigin(() => this.inScope(scope, async (tx) => {
      await tx.execute(waitAtMost(LOCK_TIMEOUT_MS));
      return (await rowsOf(tx, sql`WITH mine AS MATERIALIZED (SELECT o.tenant_id, o.company_id, o.id, o.agent_id, COALESCE(o.approved_by, o.requested_by) AS actor_id, o.request_id, o.status FROM public.agent_tool_operations AS o
          WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.id = ${id}::uuid AND o.connection_id IS NOT NULL FOR NO KEY UPDATE)
        INSERT INTO public.agent_tool_audit_events (id, tenant_id, company_id, operation_id, agent_id, actor_id, request_id, action, outcome, occurred_at)
        SELECT pg_catalog.gen_random_uuid(), mine.tenant_id, mine.company_id, mine.id, mine.agent_id, mine.actor_id, mine.request_id, ${LEAVING_EVENT}, 'success', pg_catalog.clock_timestamp()
          FROM mine WHERE mine.status IN ('running', 'uncertain') RETURNING id`)).length === 1;
    }));
  }

  /**
   * F7-FIX-K4F e K4G: a dúvida termina pela resposta de uma pessoa, ou pela consulta que leu "não". "Não aconteceu" libera um pedido igual, então não vale
   * com a marca do efeito na trilha, nem enquanto a ação puder estar rodando. O pedido e a reserva ficam travados até o fim: a ação trava o mesmo pedido
   * antes de gravar (`record-guard.ts`), então ou ela grava antes e a marca aparece aqui, ou encontra a resposta e desfaz tudo.
   * `ended`: a rota já respondeu que não fez, não há o que esperar. `registered`: quem está de fora respondeu que não
   * fez, mas a marca existe; é o que se diz então, porque a tentativa ficou gravada aqui (K4H). A ação que acordar depois não sai: o pedido já não é dela.
   */
  async resolve(operation: ConnectionOperation, happened: boolean, output: OperationOutput, event: OperationEvent, { ended = false, registered }: { ended?: boolean; registered?: OperationOutput | undefined } = {}): Promise<Answered> {
    try {
      return await this.inScope(operation, async (tx) => {
        let said = output;
        await tx.execute(waitAtMost(ANSWER_WAIT_MS));
        const [locked] = await rowsOf(tx, sql`SELECT status FROM public.agent_tool_operations WHERE ${this.at(operation)} FOR UPDATE`);
        if (locked?.status !== 'running' && locked?.status !== 'uncertain') return 'sem_duvida';
        await tx.execute(sql`SELECT 1 FROM public.connection_daily_usage WHERE tenant_id = ${operation.tenantId} AND company_id = ${operation.companyId} AND operation_id = ${operation.id}::uuid FOR UPDATE`);
        if (!happened) {
          const facts = (await this.factsIn(tx, operation, [operation.id])).get(operation.id) ?? NO_FACTS;
          if (facts.effectAt && !registered) return 'efeito';
          if (facts.runningUntil && !ended) return facts.runningUntil;
          if (facts.effectAt) said = registered!;
        }
        const text = canonicalJson(said);
        const envelope = JSON.stringify(this.crypto.encrypt(text, this.context(operation)));
        const moved = await this.move(tx, operation, locked.status, happened ? 'completed' : 'failed',
          sql`, output_hash = ${sha256(text)}, output_envelope = ${envelope}::jsonb, error_code = ${event.errorCode ?? null}, completed_at = pg_catalog.clock_timestamp()`);
        if (moved) await this.record(tx, operation, event);
        return moved ? 'gravada' : 'sem_duvida';
      });
    } catch (error) {
      if (isBusy(error)) return 'ocupado';
      throw error;
    }
  }

  screenFacts(scope: ConnectionScope, ids: readonly string[]): Promise<Map<string, ScreenFacts>> {
    return ids.length === 0 ? Promise.resolve(new Map()) : this.inScope(scope, (tx) => this.factsIn(tx, scope, ids));
  }

  private async factsIn(tx: DatabaseTransaction, scope: ConnectionScope, ids: readonly string[]): Promise<Map<string, ScreenFacts>> {
    const wait = RUNNING_FOR;
    // A resposta da pessoa e o fim do pedido são gravados na mesma transação: a trilha é procurada só em volta daquela hora.
    const rows = await rowsOf(tx, sql`SELECT kept.*, CASE WHEN kept.until > pg_catalog.clock_timestamp() THEN kept.until END AS running_until FROM (
      SELECT o.id::text AS id, o.started_at, answer.occurred_at, answer.actor_id, answer.action,
          (SELECT f.occurred_at FROM public.agent_tool_audit_events AS f WHERE f.tenant_id = o.tenant_id AND f.company_id = o.company_id AND f.operation_id = o.id AND f.action = ${EFFECT}) AS effect_at, CASE WHEN o.status IN ('running', 'uncertain') THEN GREATEST(o.started_at + ${wait}, ${lastLeft('o')} + ${wait},
          (SELECT pg_catalog.max(u.created_at) + ${wait} FROM public.connection_daily_usage AS u WHERE u.tenant_id = o.tenant_id AND u.company_id = o.company_id AND u.operation_id = o.id AND u.status = 'reservada')) END AS until
        FROM public.agent_tool_operations AS o LEFT JOIN LATERAL (SELECT e.occurred_at, e.actor_id, e.action FROM public.agent_tool_audit_events AS e
          WHERE e.tenant_id = o.tenant_id AND e.company_id = o.company_id AND e.operation_id = o.id AND e.action IN ${ANSWERS}
            AND e.occurred_at BETWEEN o.completed_at AND o.completed_at + '00:01:00'::interval ORDER BY e.occurred_at LIMIT 1) AS answer ON true
       WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.connection_id IS NOT NULL AND o.id IN (SELECT value::uuid FROM pg_catalog.jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))) AS kept`);
    return new Map(rows.map((row) => [String(row.id), {
      startedAt: dateOf(row.started_at), runningUntil: dateOf(row.running_until), effectAt: dateOf(row.effect_at),
      answered: row.occurred_at ? { at: new Date(String(row.occurred_at)), by: String(row.actor_id), happened: row.action === 'connection.operation.resolve_done' } : null,
    }]));
  }

  /**
   * Os códigos dos pedidos da lista: os da própria pessoa primeiro, depois os das funções que `reaches` deixa. O perfil corta aqui, antes do teto, para os
   * pedidos que ela não pode ver não tomarem o lugar dos que pode. Cada pedido aparece uma vez, pela resposta mais nova; `after` continua dali em diante.
   */
  list(scope: ConnectionScope, which: OperationList, userId: string, reaches: (functionKey: string) => Promise<boolean>, max: number, after?: ListCursor): Promise<ListCursor[]> {
    return this.inScope(scope, async (tx) => {
      const from = which === 'duvida'
        ? sql`SELECT o.id, o.function_key, o.requested_by, COALESCE(o.started_at, o.created_at) AS at FROM public.agent_tool_operations AS o WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.connection_id IS NOT NULL
            AND (o.status = 'uncertain' OR (o.status = 'running' AND ${isAbandoned('o')}))`
        : sql`SELECT o.id, o.function_key, o.requested_by, pg_catalog.max(e.occurred_at) AS at FROM public.agent_tool_audit_events AS e JOIN public.agent_tool_operations AS o ON o.id = e.operation_id AND o.tenant_id = e.tenant_id AND o.company_id = e.company_id
            WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.occurred_at > pg_catalog.clock_timestamp() - pg_catalog.make_interval(days => ${HISTORY_DAYS}) AND e.action IN ${ANSWERS} AND o.connection_id IS NOT NULL
            GROUP BY o.id, o.function_key, o.requested_by`;
      const keys: string[] = [];
      for (const row of await rowsOf(tx, sql`SELECT DISTINCT found.function_key FROM (${from}) AS found`)) if (await reaches(String(row.function_key))) keys.push(String(row.function_key));
      // Na dúvida, os da própria pessoa vêm antes. No histórico, só a data conta.
      const mine = which === 'duvida' ? sql`(found.requested_by = ${userId})` : sql`false`;
      const next = after ? sql`AND (listed.mine < ${after.mine} OR (listed.mine = ${after.mine} AND (listed.at < ${after.at}::timestamptz OR (listed.at = ${after.at}::timestamptz AND listed.id > ${after.id}::uuid))))` : sql``;
      const rows = await rowsOf(tx, sql`SELECT listed.id::text AS id, listed.mine, pg_catalog.to_char(listed.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM (SELECT found.*, ${mine} AS mine FROM (${from}) AS found) AS listed
        WHERE (listed.requested_by = ${userId} OR listed.function_key IN (SELECT pg_catalog.jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))) ${next}
        ORDER BY listed.mine DESC, listed.at DESC, listed.id LIMIT ${max}`);
      return rows.map((row) => ({ id: String(row.id), mine: row.mine === true, at: String(row.at) }));
    });
  }

  /** Só a pessoa, na tela, termina. De `running` só quando nada rodou: o limite acabou entre a conferência e a reserva. */
  sendToScreen(operation: ConnectionOperation, from: 'pending_approval' | 'running', reason: string, event: OperationEvent): Promise<boolean> {
    return this.inScope(operation, async (tx) => {
      if (!await this.move(tx, operation, from, 'pending_approval', sql`, needs_screen = true, touch_reason = ${reason}`)) return false;
      await this.record(tx, operation, event);
      return true;
    });
  }

  close(operation: ConnectionOperation, to: 'cancelled' | 'expired', event: OperationEvent): Promise<boolean> {
    return this.inScope(operation, async (tx) => {
      if (!await this.move(tx, operation, 'pending_approval', to, sql`, error_code = ${event.errorCode ?? null}, completed_at = pg_catalog.clock_timestamp()`)) return false;
      await this.record(tx, operation, event);
      return true;
    });
  }

  /** Pedido igual, ou parecido, na empresa, por qualquer conexão: o que ficou incerto, o que está em andamento, o concluído nas últimas 24 horas ou o incerto antigo, nesta ordem. */
  lastSame(scope: ConnectionScope, query: SameQuery, exceptId: string): Promise<SameOperation | undefined> {
    return this.inScope(scope, (tx) => this.sameIn(tx, scope, query, exceptId));
  }

  private async sameIn(tx: DatabaseTransaction, scope: ConnectionScope, { functionKey, payloadHash, likeness, expires }: SameQuery, exceptId: string): Promise<SameOperation | undefined> {
    const order = sql`CASE kept.state WHEN 'incerto' THEN 0 WHEN 'em_andamento' THEN 1 WHEN 'concluido' THEN 2 ELSE 3 END`;
    const rows = await rowsOf(tx, sql`SELECT * FROM (SELECT id::text AS id, payload_envelope, purged_at IS NOT NULL AS purged, kept.state, ${order} AS place, CASE kept.state WHEN 'concluido' THEN completed_at ELSE COALESCE(started_at, created_at) END AS at
      FROM public.agent_tool_operations CROSS JOIN LATERAL (SELECT CASE WHEN status = 'completed' THEN 'concluido'
        WHEN status = 'running' AND NOT ${isAbandoned('agent_tool_operations')} THEN 'em_andamento'
        WHEN ${expires} AND amount_cents IS NULL AND COALESCE(started_at, created_at) < pg_catalog.clock_timestamp() - pg_catalog.make_interval(days => ${UNCERTAIN_DAYS}) THEN 'incerto_antigo' ELSE 'incerto' END AS state) AS kept
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND connection_id IS NOT NULL AND function_key = ${functionKey} AND id <> ${exceptId}::uuid
        AND (purged_at IS NULL OR (status IN ('running', 'uncertain', 'completed') AND payload_hash = ${payloadHash} AND NOT (${expires} AND amount_cents IS NULL)))
        AND (status IN ('running', 'uncertain') OR (status = 'completed' AND completed_at > pg_catalog.clock_timestamp() - '24:00:00'::interval))
      ORDER BY payload_hash = ${payloadHash} DESC, place, at DESC, id LIMIT ${MAX_COMPARED}) AS found
      ORDER BY found.place, found.at DESC, found.id`);
    let similar: SameOperation | undefined;
    for (const row of rows) {
      const [id, state] = [String(row.id), row.state as SameOperation['state']];
      // Já passou para um estado mais fraco: o parecido do estado mais forte vale mais que um igual daqui.
      if (similar && similar.state !== state) break;
      // O conteúdo já foi apagado: sobrou o resumo em código, que só diz se é igual.
      const found = row.purged === true ? 'igual' : likeness(this.open(scope, id, row.payload_envelope), isOpen({ state }));
      if (found === undefined || (found === 'parecido' && similar)) continue;
      const same: SameOperation = { id, state, at: new Date(String(row.at)), likeness: found };
      if (found === 'igual') return same;
      similar = same;
    }
    // Há mais pedidos sem resultado do que dá para comparar: o igual pode estar entre os que ficaram de fora.
    const last = rows.at(-1);
    if (!similar && rows.length === MAX_COMPARED && isOpen({ state: last!.state as SameOperation['state'] })) return { id: String(last!.id), state: last!.state as SameOperation['state'], at: new Date(String(last!.at)), likeness: 'parecido' };
    return similar;
  }
  /** O que esta operação gravou, pela trilha da empresa: é a prova de que foi ela, e não outra pessoa. */
  touchedBy(scope: ConnectionScope, id: string): Promise<TouchedRecord[]> {
    return this.inScope(scope, async (tx) => (await rowsOf(tx, sql`SELECT DISTINCT resource, record_id FROM public.audit_trail WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
      AND via_operation_id = ${id}::uuid AND record_id IS NOT NULL LIMIT 500`)).map((row) => ({ resource: String(row.resource), recordId: String(row.record_id) })));
  }

  note(operation: ConnectionOperation, event: OperationEvent): Promise<void> {
    return this.inScope(operation, (tx) => this.record(tx, operation, event));
  }

  private inScope<T>({ tenantId, companyId }: ConnectionScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.database.withTenantScope({ tenantId, companyId }, work);
  }

  private at({ tenantId, companyId, id }: ConnectionScope & { id: string }): SQL {
    return sql`tenant_id = ${tenantId} AND company_id = ${companyId} AND id = ${id}::uuid AND connection_id IS NOT NULL`;
  }

  private context({ tenantId, companyId, id }: ConnectionScope & { id: string }) {
    return { tenantId, companyId, providerId: 'agent-tools', connectionId: `agent-tool:${id}` };
  }

  private open(scope: ConnectionScope, id: string, envelope: unknown): unknown {
    return JSON.parse(this.crypto.decrypt(envelope as EncryptedCredentialEnvelope, this.context({ ...scope, id })));
  }

  private async move(tx: DatabaseTransaction, operation: ConnectionOperation, from: OperationStatus, to: OperationStatus, more: SQL): Promise<boolean> {
    return (await rowsOf(tx, sql`UPDATE public.agent_tool_operations SET status = ${to}${more} WHERE ${this.at(operation)} AND status = ${from} RETURNING id`)).length === 1;
  }

  private async insertIn(tx: DatabaseTransaction, operation: NewOperation, event: OperationEvent): Promise<ConnectionOperation> {
    const context = this.context(operation);
    const [payload, preview] = [operation.input, operation.preview].map((value) => JSON.stringify(this.crypto.encrypt(canonicalJson(value ?? null), context)));
    const created = await rowsOf(tx, sql`WITH clock AS (SELECT pg_catalog.clock_timestamp() AS now)
      INSERT INTO public.agent_tool_operations (id, tenant_id, company_id, agent_id, connection_id, tool_name, function_key, requested_by, request_id, idempotency_key, approval_class, status, explanation,
        payload_hash, payload_envelope, preview_hash, preview_envelope, record_fingerprint, amount_cents, needs_screen, touch_reason, cost_units, created_at, expires_at)
      SELECT ${operation.id}::uuid, ${operation.tenantId}, ${operation.companyId}, ${operation.connectionId}::uuid, ${operation.connectionId}::uuid, ${operation.functionKey}, ${operation.functionKey}, ${operation.requestedBy},
        ${operation.requestId}, ${operation.idempotencyKey}, 'human_required', 'pending_approval', 'Pedido de uma conexão de IA.', ${operation.payloadHash}, ${payload}::jsonb, ${operation.previewHash}, ${preview}::jsonb,
        ${operation.fingerprint}, ${operation.preview.amountCents}::bigint, ${operation.touchReason !== null}, ${operation.touchReason}, 0, clock.now, clock.now + '00:10:00'::interval FROM clock
      ON CONFLICT (tenant_id, company_id, idempotency_key) DO NOTHING RETURNING id`);
    if (created.length === 1) await this.record(tx, operation, event);
    const stored = await this.read(tx, operation, sql`idempotency_key = ${operation.idempotencyKey}`);
    if (!stored) throw new Error('CONNECTION_OPERATION_WRITE_FAILED');
    return stored;
  }

  private async record(tx: DatabaseTransaction, { tenantId, companyId, id, connectionId }: Pick<ConnectionOperation, 'tenantId' | 'companyId' | 'id' | 'connectionId'>, event: OperationEvent): Promise<void> {
    await tx.execute(sql`INSERT INTO public.agent_tool_audit_events (id, tenant_id, company_id, operation_id, agent_id, actor_id, request_id, action, outcome, error_code, occurred_at)
      VALUES (${randomUUID()}::uuid, ${tenantId}, ${companyId}, ${id}::uuid, ${connectionId}::uuid, ${event.actorId}, ${event.requestId}, ${event.action}, ${event.outcome}, ${event.errorCode ?? null}, pg_catalog.clock_timestamp())`);
  }

  private async read(tx: DatabaseTransaction, scope: ConnectionScope, where: SQL): Promise<ConnectionOperation | undefined> {
    const [row] = await rowsOf(tx, sql`SELECT id::text AS id, connection_id::text AS connection_id, function_key, requested_by, request_id, idempotency_key, status, payload_hash, payload_envelope, preview_hash, preview_envelope,
        record_fingerprint, needs_screen, touch_reason, approved_by, expires_at, completed_at, error_code, output_envelope, amount_cents, purged_at, expires_at <= pg_catalog.clock_timestamp() AS expired,
        COALESCE(${isAbandoned('agent_tool_operations')}, false) AS abandoned
      FROM public.agent_tool_operations WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND connection_id IS NOT NULL AND ${where}`);
    if (!row) return undefined;
    const id = String(row.id);
    const purged = row.purged_at !== null;
    const open = (envelope: unknown): unknown => this.open(scope, id, envelope);
    return {
      tenantId: scope.tenantId, companyId: scope.companyId, id, connectionId: String(row.connection_id), functionKey: String(row.function_key), requestedBy: String(row.requested_by), requestId: String(row.request_id),
      idempotencyKey: String(row.idempotency_key), status: row.status as OperationStatus, payloadHash: String(row.payload_hash), input: purged ? null : open(row.payload_envelope), previewHash: String(row.preview_hash),
      preview: purged ? { ...PURGED_PREVIEW, amountCents: row.amount_cents === null ? null : integerOf(row.amount_cents) } : open(row.preview_envelope) as OperationPreview, fingerprint: String(row.record_fingerprint), needsScreen: row.needs_screen === true, touchReason: textOf(row.touch_reason), approvedBy: textOf(row.approved_by),
      expired: row.expired === true, abandoned: row.abandoned === true, expiresAt: new Date(String(row.expires_at)), completedAt: row.completed_at ? new Date(String(row.completed_at)) : null, errorCode: textOf(row.error_code),
      output: row.output_envelope ? open(row.output_envelope) as OperationOutput : null, purged,
    };
  }
}

const dateOf = (value: unknown): Date | null => (value ? new Date(String(value)) : null);
const textOf = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
