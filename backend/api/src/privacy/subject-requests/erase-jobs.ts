import { sql } from 'drizzle-orm';

import { underLegalHold } from './legal-hold-guard.js';
import { eraseDoubtCounts } from './erase-doubts.store.js';
import { keepLegalHolds, lockLegalHolds, lockPeopleForErase } from './legal-hold-reach.js';
import { eraseMustWait } from './legal-holds.js';
import { ERASE_MESSAGE_BATCH, eraseMessageBatch, erasePlaces, stillStored } from './party-conversations.eraser.js';
import { drizzlePrivacySubjectsStore } from './subject-requests.repository.js';
import { SOFIA_MEMORY_UNCHECKED_TEXT } from './subject-requests.types.js';

import type { SQL } from 'drizzle-orm';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction, WhileLocked } from '../../database/index.js';
import type { PendingErases, SubjectScope } from './subject-requests.types.js';

/*
 * SEG-13: o que o apagamento faz depois da primeira transação: as mensagens que faltam, em lotes, a memória da Sofia e os arquivos. A tarefa
 * nasce na MESMA transação que limpa a conversa e roda depois do COMMIT, por etapas: o que já saiu não volta nem se repete. O que falhar fica
 * como "incompleto", à vista no pedido do titular, e é tentado de novo sozinho (rotina `apagamento-titular`). No fim o banco é conferido; só
 * então, e sem dúvida por decidir, o pedido é concluído.
 */
export interface ConversationErasePorts {
  /** A memória da Sofia está ligada neste servidor. Desligada, nada é conferido e a resposta ao titular diz isso. */
  memoryEnabled(): boolean;
  /**
   * Apaga da memória da Sofia o que veio destas mensagens e deste cliente. Lança se o índice não confirmar. Devolve false
   * quando a memória está desligada neste servidor. Aceita repetição.
   */
  forgetMemory(input: { scope: SubjectScope; messageIds: readonly string[]; customerId?: string; whileLocked: WhileLocked }): Promise<boolean>;
  /** Apaga o arquivo e o nome dele. Lança se o armazenamento não confirmar. Aceita repetição. */
  removeFile(input: { scope: SubjectScope; assetId: string; actorId: string; requestId: string; whileLocked: WhileLocked }): Promise<void>;
}

export interface EraseJobInput {
  scope: SubjectScope;
  /** Pedido do titular que espera a tarefa; nulo no "esquecer" da Sofia. */
  requestId: string | null;
  messageIds: readonly string[];
  customerId?: string;
  /** Quem mais as conversas alcançavam: cada tentativa confere se algum destes cadastros tem processo aberto. */
  partyIds?: readonly string[];
  fileIds: readonly string[];
  /** Conversas da caixa de entrada cujas mensagens saem em lotes; a conferência do fim é sobre elas e sobre `recordIds`. */
  conversationIds?: readonly string[];
  recordIds?: readonly string[];
  /** Conversas apagadas, para a resposta ao titular. */
  erased?: number;
  /** O pedido tem dúvidas a decidir: a tarefa existe mesmo sem mais nada a apagar. */
  hasDoubts?: boolean;
  actorId: string;
}
export interface EraseJobsOptions {
  /** Trilha da conclusão e da primeira falha. Na conclusão, vai na transação. */
  audit?: (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
  /** Só para o registro do servidor. A mensagem e o detalhe do erro podem trazer dado da pessoa: não saem daqui. */
  onError?: (failure: EraseFailure) => void;
}

/** O que dá para dizer de uma falha sem dado pessoal: a etapa, o tipo do erro e o código dele. */
export interface EraseFailure {
  step: string;
  errorType: string;
  errorCode?: string;
}

function eraseFailure(step: string, error: unknown): EraseFailure {
  const { code } = (error ?? {}) as { code?: unknown };
  return {
    step,
    errorType: error instanceof Error ? error.constructor.name : typeof error,
    ...(typeof code === 'string' && /^[A-Z0-9_]{2,60}$/u.test(code) ? { errorCode: code } : {}),
  };
}

/** Uma rodada: `held` são as tarefas que esperam um processo; `running`, as que ainda têm lotes; `waiting`, as que só esperam a decisão de dúvidas (nenhuma é falha). */
export interface EraseRound { done: number; failed: number; held?: number; running?: number; waiting?: number }
type Outcome = 'done' | 'failed' | 'held' | 'running' | 'waiting';

type Pending = {
  id: string; requestId: string | null; messageIds: string[]; customerId: string | null; partyIds: string[]; memoryPending: boolean; fileIds: string[]; conversationIds: string[]; recordIds: string[];
  attempts: number; response: string | null; legalBasis: string | null; createdBy: string;
};

export const PRIVACY_ERASE_SYSTEM_ACTOR = 'sistema:apagamento-titular';

const RETRY_BASE_SECONDS = 5 * 60;
const RETRY_MAX_SECONDS = 6 * 3_600;
/** Quem pediu já está rodando a tarefa: a rotina só a pega depois disto. */
const FIRST_TRY_SECONDS = 60;
const MAX_PER_ROUND = 50;
/** Nada mais a apagar: a tarefa espera alguém decidir as dúvidas do pedido (a consulta do pedido usa este código). */
const DOUBTS_PENDING = 'DOUBTS_PENDING';
/** Mensagens por ida à memória da Sofia. */
const MEMORY_BATCH = 500;
/** Quem pediu não espera mais do que isto; o resto a rotina termina. */
const ANSWER_WITHIN_MS = 15_000;

/** As frases das conversas na resposta ao titular: o que foi conferido depois de apagado, o que alguém decidiu manter e o que não foi procurado, com o porquê. */
export function conversationsResponseText({ erased, kept, unsearchedPhones, memoryChecked }: { erased: number; kept: number; unsearchedPhones: number; memoryChecked: boolean }): string {
  return [
    ...(erased === 0 ? [] : [`Conversas: ${erased} apagada(s), ${memoryChecked ? 'com as mensagens, os arquivos enviados e o que a Sofia guardou delas' : 'com as mensagens e os arquivos enviados'}. Arquivo que também está em outra conversa continua nela.`]),
    ...(kept === 0 ? [] : [`${kept} conversa(s) ou registro(s) ficaram guardados, porque na conferência não deu para confirmar que são seus.`]),
    ...(unsearchedPhones === 0 ? [] : [`${unsearchedPhones} telefone(s) do seu cadastro estavam incompletos ou sem o código do país, e as conversas deles não foram procuradas. Se quiser que sejam, responda com o número inteiro, com DDD; se for de outro país, comece com + e o código do país.`]),
    ...(memoryChecked ? [] : [SOFIA_MEMORY_UNCHECKED_TEXT]),
  ].join(' ');
}
const owned = (scope: SubjectScope): SQL => sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export class PrivacyEraseJobs implements PendingErases<unknown> {
  constructor(private readonly database: DatabaseService, private readonly ports: ConversationErasePorts, private readonly options: EraseJobsOptions = {}) {}

  memoryEnabled(): boolean {
    return this.ports.memoryEnabled();
  }

  /** Guarda o que falta apagar, na transação recebida; no mesmo pedido, soma à tarefa que já existe. Nada a apagar nem a conferir: nenhuma tarefa (nulo). */
  async create(tx: DatabaseTransaction, input: EraseJobInput): Promise<string | null> {
    const enabled = this.ports.memoryEnabled();
    const memory = enabled && (input.messageIds.length > 0 || input.customerId !== undefined);
    const { conversationIds = [], recordIds = [], erased = 0 } = input;
    if (!memory && input.fileIds.length + conversationIds.length + recordIds.length === 0 && input.hasDoubts !== true) return null;
    const list = (values: readonly string[]) => sql`${JSON.stringify([...new Set(values)].sort())}::jsonb`;
    const result = await tx.execute(sql`
      INSERT INTO public.privacy_erase_jobs AS job (tenant_id, company_id, request_id, message_ids, customer_id, party_ids, memory_pending, memory_checked, file_ids, conversation_ids, record_ids, erased, next_attempt_at, created_by)
      VALUES (${input.scope.tenantId}, ${input.scope.companyId}, ${input.requestId}::uuid, ${list(memory ? input.messageIds : [])}, ${input.customerId ?? null}, ${list(input.partyIds ?? [])}, ${memory}, ${enabled},
        ${list(input.fileIds)}, ${list(conversationIds)}, ${list(recordIds)}, ${erased}, pg_catalog.now() + pg_catalog.make_interval(secs => ${FIRST_TRY_SECONDS}), ${input.actorId})
      ON CONFLICT (tenant_id, company_id, request_id) DO UPDATE SET message_ids = job.message_ids || EXCLUDED.message_ids, party_ids = job.party_ids || EXCLUDED.party_ids,
        memory_pending = job.memory_pending OR EXCLUDED.memory_pending, memory_checked = job.memory_checked AND EXCLUDED.memory_checked, file_ids = job.file_ids || EXCLUDED.file_ids,
        conversation_ids = job.conversation_ids || EXCLUDED.conversation_ids, record_ids = job.record_ids || EXCLUDED.record_ids, erased = job.erased + EXCLUDED.erased,
        last_error_code = NULL, next_attempt_at = EXCLUDED.next_attempt_at, updated_at = pg_catalog.now()
      RETURNING id::text AS id`);
    return String((result.rows[0] as { id: unknown }).id);
  }

  /** Uma dúvida foi decidida: a tarefa do pedido volta a rodar já. */
  async wake(tx: DatabaseTransaction, scope: SubjectScope, requestId: string): Promise<void> {
    await tx.execute(sql`UPDATE public.privacy_erase_jobs SET last_error_code = NULL, next_attempt_at = pg_catalog.now() + pg_catalog.make_interval(secs => ${FIRST_TRY_SECONDS}), updated_at = pg_catalog.now()
       WHERE ${owned(scope)} AND request_id = ${requestId}::uuid AND status = 'incompleto'`);
  }
  async hold(transaction: unknown, scope: SubjectScope, jobId: string, close: { response: string; legalBasis: string }): Promise<void> {
    await (transaction as DatabaseTransaction).execute(sql`
      UPDATE public.privacy_erase_jobs SET response = ${close.response}, legal_basis = ${close.legalBasis}, updated_at = pg_catalog.now()
       WHERE ${owned(scope)} AND id = ${jobId}::uuid`);
  }

  async resume(scope: SubjectScope, requestId: string): Promise<void> {
    await this.runWhere(scope, sql`request_id = ${requestId}::uuid`, { until: Date.now() + ANSWER_WITHIN_MS });
  }

  /** As tarefas do "esquecer" da empresa (sem pedido do titular), sem esperar a hora: quem pediu está esperando a resposta. */
  async runWithoutRequest(scope: SubjectScope): Promise<EraseRound> {
    return this.runWhere(scope, sql`request_id IS NULL`, { until: Date.now() + ANSWER_WITHIN_MS });
  }

  /** O que já venceu a espera, para a rotina automática. */
  async runDue(scope: SubjectScope, options: { now: Date; checkpoint?: () => Promise<void> }): Promise<EraseRound> {
    return this.runWhere(scope, sql`next_attempt_at <= ${options.now.toISOString()}::timestamptz`, options.checkpoint ? { checkpoint: options.checkpoint } : {});
  }

  /** Todas as que faltam, sem esperar a hora de cada uma: quem restaurou uma cópia está esperando. */
  async runPending(scope: SubjectScope): Promise<EraseRound> {
    return this.runWhere(scope, sql`true`, {});
  }

  private async runWhere(scope: SubjectScope, condition: SQL, limits: { until?: number; checkpoint?: () => Promise<void> }): Promise<EraseRound> {
    const ids = (await this.database.withTenantScope(scope, (tx) => tx.execute(sql`
      SELECT id::text AS id FROM public.privacy_erase_jobs WHERE ${owned(scope)} AND status = 'incompleto' AND ${condition} ORDER BY next_attempt_at, id LIMIT ${MAX_PER_ROUND}`))).rows.map((row) => String(row.id));
    const count: Record<Outcome, number> = { done: 0, failed: 0, held: 0, running: 0, waiting: 0 };
    for (const id of ids) {
      await limits.checkpoint?.();
      count[await this.run(scope, id, limits)] += 1;
    }
    const { done, failed, ...others } = count;
    return { done, failed, ...Object.fromEntries(Object.entries(others).filter(([, total]) => total > 0)) };
  }

  /** A tarefa como está agora; nulo se outra tentativa já a concluiu. */
  private async load(tx: DatabaseTransaction, scope: SubjectScope, id: string): Promise<Pending | null> {
    const row = (await tx.execute(sql`
      SELECT request_id::text AS request_id, message_ids, customer_id, party_ids, memory_pending, file_ids, conversation_ids, record_ids, attempts, response, legal_basis, created_by
        FROM public.privacy_erase_jobs WHERE ${owned(scope)} AND id = ${id}::uuid AND status = 'incompleto'`)).rows[0] as Record<string, unknown> | undefined;
    return row === undefined ? null : {
      id, requestId: textOrNull(row.request_id), messageIds: texts(row.message_ids), customerId: textOrNull(row.customer_id), partyIds: texts(row.party_ids), memoryPending: row.memory_pending === true, fileIds: [...new Set(texts(row.file_ids))],
      conversationIds: texts(row.conversation_ids), recordIds: texts(row.record_ids), attempts: Number(row.attempts), response: textOrNull(row.response), legalBasis: textOrNull(row.legal_basis), createdBy: String(row.created_by),
    };
  }
  /** R-SEG-19: há processo aberto de alguma das pessoas da tarefa? No pedido do titular, a espera fica gravada nele. */
  private async mustWait(tx: DatabaseTransaction, scope: SubjectScope, job: Pending): Promise<boolean> {
    if (job.requestId === null) return underLegalHold(tx, scope, { partyIds: [job.customerId, ...job.partyIds] });
    const store = drizzlePrivacySubjectsStore(this.database);
    // O pedido, a pessoa e a empresa, nesta ordem: a mesma de quem registra o processo. A trava do pedido deixa `complete` fechá-lo por outra conexão.
    await tx.execute(sql`SELECT 1 FROM public.privacy_subject_requests WHERE ${owned(scope)} AND id = ${job.requestId}::uuid FOR KEY SHARE`);
    const request = await store.getRequest(tx, scope, job.requestId);
    if (!request?.partyId) return false;
    await lockPeopleForErase(tx, scope, [request.partyId, ...job.partyIds]);
    return eraseMustWait(store, tx, { scope, request, partyId: request.partyId, others: job.partyIds, actorId: PRIVACY_ERASE_SYSTEM_ACTOR, audit: async (event) => { await this.options.audit?.(event, tx); } });
  }

  /**
   * Uma tentativa: cada etapa confirmada é gravada na hora; a falha da memória não impede os arquivos, nem o contrário. O processo aberto
   * para tudo, e quem for registrar um espera a etapa em curso. A tarefa é relida a cada etapa: uma decisão nova pode ter somado algo a ela.
   */
  private async run(scope: SubjectScope, id: string, limits: { until?: number; checkpoint?: () => Promise<void> }): Promise<Outcome> {
    let failure: string | null = null;
    let outcome: Outcome | null = null;
    let job = await this.database.withTenantScope(scope, (tx) => this.load(tx, scope, id));
    if (job === null) return 'done';
    const reload = async (): Promise<void> => { job = (await this.database.withTenantScope(scope, (tx) => this.load(tx, scope, id))) ?? null; };
    /** `true`: a etapa foi feita. */
    const attempt = async (code: string, step: { inside: (tx: DatabaseTransaction, current: Pending) => Promise<void> } | { outside: (current: Pending, whileLocked: WhileLocked) => Promise<void> }): Promise<boolean> => {
      if (outcome !== null || job === null) return false;
      if (limits.until !== undefined && Date.now() >= limits.until) { outcome = 'running'; return false; }
      await limits.checkpoint?.();
      const current: Pending = job;
      try {
        if ('inside' in step) {
          await this.database.withTenantScope(scope, async (tx) => {
            if (await this.mustWait(tx, scope, current)) outcome = 'held';
            else await step.inside(tx, current);
          });
        } else {
          // A memória e o armazenamento são de terceiros: a conferência termina antes, e a trava do processo fica até a etapa acabar.
          await this.database.withTenantScopeThen(scope, async (tx, hold) => {
            if (await this.mustWait(tx, scope, current)) return true;
            await lockLegalHolds(tx, scope);
            await keepLegalHolds(hold, scope);
            return false;
          }, async (wait, whileLocked) => {
            if (wait) outcome = 'held';
            else await step.outside(current, whileLocked);
          });
        }
        return outcome === null;
      } catch (error) {
        failure ??= code;
        this.options.onError?.(eraseFailure(code, error));
        return false;
      }
    };

    // 1. As mensagens que faltam no banco, um lote por transação.
    let more = job.conversationIds.length > 0;
    while (more) {
      const done = await attempt('MESSAGES_UNAVAILABLE', { inside: async (tx, current) => {
        const batch = await eraseMessageBatch(tx, scope, current.conversationIds);
        more = batch.count === ERASE_MESSAGE_BATCH;
        const known = new Set(current.messageIds);
        // Mensagem que chegou depois do pedido também sai da memória.
        const enabled = this.ports.memoryEnabled();
        const late = batch.messageIds.filter((message) => !known.has(message));
        if (late.length + batch.fileIds.length > 0) {
          await tx.execute(sql`UPDATE public.privacy_erase_jobs SET message_ids = message_ids || ${JSON.stringify(enabled ? late : [])}::jsonb, memory_pending = memory_pending OR ${enabled && late.length > 0},
              memory_checked = memory_checked AND ${enabled || late.length === 0}, file_ids = file_ids || ${JSON.stringify(batch.fileIds)}::jsonb, updated_at = pg_catalog.now()
             WHERE ${owned(scope)} AND id = ${id}::uuid AND status = 'incompleto'`);
        }
      } });
      if (!done) break;
      await reload();
    }

    // 2. A memória, por partes; o cadastro fica na tarefa até o fim: é por ele que as próximas etapas conferem se há processo.
    while (failure === null && job?.memoryPending === true) {
      const done = await attempt('MEMORY_UNAVAILABLE', { outside: async (current, whileLocked) => {
        const messageIds = [...new Set(current.messageIds)].slice(0, MEMORY_BATCH);
        const last = new Set(current.messageIds).size <= MEMORY_BATCH;
        const confirmed = await this.ports.forgetMemory({ scope, messageIds, whileLocked, ...(last && current.customerId !== null ? { customerId: current.customerId } : {}) });
        if (!confirmed) throw new Error('PRIVACY_ERASE_MEMORY_OFF');
        await this.update(scope, id, sql`message_ids = message_ids - ${`{${messageIds.map((message) => JSON.stringify(message)).join(',')}}`}::text[],
          memory_pending = (message_ids - ${`{${messageIds.map((message) => JSON.stringify(message)).join(',')}}`}::text[]) <> '[]'::jsonb`);
      } });
      if (!done) break;
      await reload();
    }

    // 3. Os arquivos, depois que nenhuma mensagem aponta mais para eles.
    if (!more) {
      for (const assetId of job?.fileIds ?? []) {
        await attempt('FILE_UNAVAILABLE', { outside: async (current, whileLocked) => {
          await this.ports.removeFile({ scope, assetId, actorId: current.createdBy, requestId: current.requestId ?? id, whileLocked });
          await this.update(scope, id, sql`file_ids = file_ids - ${assetId}::text`);
        } });
      }
    }

    // 4. Conferir que nada sobrou e concluir, ou esperar as dúvidas do pedido.
    if (failure === null && outcome === null) {
      await reload();
      if (job === null) return 'done';
      let waiting = false;
      if (await attempt('COMPLETION_UNAVAILABLE', { inside: async () => { waiting = await this.complete(scope, id) === 'waiting'; } })) return waiting ? 'waiting' : 'done';
    }
    const postponed = async (code: string | null, seconds: number): Promise<void> => {
      await this.update(scope, id, sql`last_error_code = ${code}, next_attempt_at = pg_catalog.now() + pg_catalog.make_interval(secs => ${seconds})`).catch((error: unknown) => this.options.onError?.(eraseFailure('POSTPONE_UNAVAILABLE', error)));
    };
    if (outcome === 'held') { await postponed('LEGAL_HOLD', RETRY_BASE_SECONDS); return 'held'; }
    if (outcome === 'running' && failure === null) { await postponed(null, 0); return 'running'; }
    if (job !== null) await this.postpone(scope, job, failure ?? 'COMPLETION_UNAVAILABLE');
    return 'failed';
  }

  /**
   * Só conclui o que conferiu: nada das conversas pode ter sobrado no banco. Com dúvida sem decisão, o pedido continua aberto. Tarefa concluída
   * não guarda identificador; o pedido do titular fecha com o texto preparado mais o que de fato aconteceu com as conversas, na mesma transação.
   */
  private async complete(scope: SubjectScope, id: string): Promise<'done' | 'waiting'> {
    return this.database.withTenantScope(scope, async (tx) => {
      await tx.execute(sql`SELECT 1 FROM public.privacy_erase_jobs WHERE ${owned(scope)} AND id = ${id}::uuid AND status = 'incompleto' FOR UPDATE`);
      const job = await this.load(tx, scope, id);
      // Outra tentativa ao mesmo tempo já concluiu.
      if (job === null) return 'done';
      if (job.memoryPending || job.fileIds.length > 0) throw new Error('PRIVACY_ERASE_CHANGED');
      if (await stillStored(tx, scope, job)) {
        await erasePlaces(tx, scope, job, job.createdBy);
        const late = await eraseMessageBatch(tx, scope, job.conversationIds);
        if (late.messageIds.length + late.fileIds.length > 0) {
          await tx.execute(sql`UPDATE public.privacy_erase_jobs SET message_ids = ${JSON.stringify(this.ports.memoryEnabled() ? late.messageIds : [])}::jsonb, memory_pending = ${this.ports.memoryEnabled() && late.messageIds.length > 0},
              memory_checked = memory_checked AND ${this.ports.memoryEnabled() || late.messageIds.length === 0},
              file_ids = ${JSON.stringify(late.fileIds)}::jsonb, next_attempt_at = pg_catalog.now(), updated_at = pg_catalog.now() WHERE ${owned(scope)} AND id = ${id}::uuid`);
          return 'waiting';
        }
        if (await stillStored(tx, scope, job)) throw Object.assign(new Error('PRIVACY_ERASE_STILL_STORED'), { code: 'PRIVACY_ERASE_STILL_STORED' });
      }
      const doubts = job.requestId === null ? { open: 0, kept: 0, unsearchedPhones: 0 } : await eraseDoubtCounts(tx, scope, job.requestId);
      if (doubts.open > 0) {
        await tx.execute(sql`UPDATE public.privacy_erase_jobs SET last_error_code = ${DOUBTS_PENDING}, attempts = 0, next_attempt_at = pg_catalog.now() + pg_catalog.make_interval(secs => ${RETRY_MAX_SECONDS}), updated_at = pg_catalog.now()
           WHERE ${owned(scope)} AND id = ${id}::uuid`);
        return 'waiting';
      }
      const closed = (await tx.execute(sql`
        UPDATE public.privacy_erase_jobs SET status = 'concluido', completed_at = pg_catalog.now(), customer_id = NULL, party_ids = '[]'::jsonb, message_ids = '[]'::jsonb, conversation_ids = '[]'::jsonb, record_ids = '[]'::jsonb,
               response = NULL, legal_basis = NULL, last_error_code = NULL, updated_at = pg_catalog.now()
         WHERE ${owned(scope)} AND id = ${id}::uuid AND status = 'incompleto' RETURNING erased, memory_checked`)).rows[0] as { erased: unknown; memory_checked: unknown };
      const facts = { erased: Number(closed.erased), kept: doubts.kept, unsearchedPhones: doubts.unsearchedPhones, memoryChecked: closed.memory_checked === true };
      if (job.requestId !== null && job.response !== null) {
        await drizzlePrivacySubjectsStore(this.database).closeRequest(tx, scope, job.requestId, {
          status: 'concluido', response: [job.response, conversationsResponseText(facts)].filter((part) => part !== '').join(' '), ...(job.legalBasis === null ? {} : { legalBasis: job.legalBasis }), at: new Date(), actorId: job.createdBy,
        });
      }
      await this.options.audit?.({
        action: 'privacy.subject.erase_completed', resource: 'privacy_requests', recordId: job.requestId ?? id,
        summary: `Apagamento concluído e conferido: ${facts.erased} conversa(s), com os arquivos${facts.memoryChecked ? ' e a memória da Sofia' : '; memória da Sofia desligada, não conferida'}; ${facts.kept} mantida(s) por decisão; ${facts.unsearchedPhones} telefone(s) sem procurar`,
        after: { tentativas: job.attempts + 1, apagadas: facts.erased, mantidas: facts.kept, telefonesNaoProcurados: facts.unsearchedPhones }, scope,
      }, tx);
      return 'done';
    });
  }
  private async postpone(scope: SubjectScope, job: Pending, code: string): Promise<void> {
    const wait = Math.min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2 ** Math.min(job.attempts, 10));
    try {
      await this.update(scope, job.id, sql`attempts = attempts + 1, last_error_code = ${code}, next_attempt_at = pg_catalog.now() + pg_catalog.make_interval(secs => ${wait})`);
      if (job.attempts === 0) {
        await this.options.audit?.({
          action: 'privacy.subject.erase_pending', resource: 'privacy_requests', recordId: job.requestId ?? job.id,
          summary: 'Apagamento incompleto: falta a memória da Sofia ou um arquivo; o sistema tenta de novo sozinho', after: { motivo: code }, scope,
        }, undefined);
      }
    } catch (error) {
      // A tarefa continua "incompleta": a rotina a pega de novo.
      this.options.onError?.(eraseFailure('POSTPONE_UNAVAILABLE', error));
    }
  }

  private async update(scope: SubjectScope, id: string, change: SQL): Promise<void> {
    await this.database.withTenantScope(scope, async (tx) => {
      await tx.execute(sql`UPDATE public.privacy_erase_jobs SET ${change}, updated_at = pg_catalog.now() WHERE ${owned(scope)} AND id = ${id}::uuid AND status = 'incompleto'`);
    });
  }
}
