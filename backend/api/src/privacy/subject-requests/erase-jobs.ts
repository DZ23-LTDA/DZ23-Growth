import { sql } from 'drizzle-orm';

import { underLegalHold } from './legal-hold-guard.js';
import { lockPeopleForErase } from './legal-hold-reach.js';
import { eraseMustWait } from './legal-holds.js';
import { drizzlePrivacySubjectsStore } from './subject-requests.repository.js';

import type { SQL } from 'drizzle-orm';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { PendingErases, SubjectScope } from './subject-requests.types.js';

/*
 * SEG-13: a parte do apagamento que fica fora do banco (memória da Sofia e arquivos). A tarefa nasce na MESMA transação que limpa o
 * banco e roda depois do COMMIT, por etapas: o que já saiu não volta nem se repete. O que falhar fica como "incompleto", à vista no
 * pedido do titular, e é tentado de novo sozinho (rotina `apagamento-titular`) até acabar; só então o pedido é concluído.
 */
export interface ConversationErasePorts {
  /** A memória da Sofia está ligada neste servidor. Desligada, nada é conferido e a resposta ao titular diz isso. */
  memoryEnabled(): boolean;
  /**
   * Apaga da memória da Sofia o que veio destas mensagens e deste cliente. Lança se o índice não confirmar. Devolve false
   * quando a memória está desligada neste servidor. Aceita repetição.
   */
  forgetMemory(input: { scope: SubjectScope; messageIds: readonly string[]; customerId?: string }): Promise<boolean>;
  /** Apaga o arquivo e o nome dele. Lança se o armazenamento não confirmar. Aceita repetição. */
  removeFile(input: { scope: SubjectScope; assetId: string; actorId: string; requestId: string }): Promise<void>;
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

/** Uma rodada: `held` são as tarefas que esperam um processo (não é falha). */
export interface EraseRound { done: number; failed: number; held?: number }

type Pending = { id: string; requestId: string | null; messageIds: string[]; customerId: string | null; partyIds: string[]; memoryPending: boolean; fileIds: string[]; attempts: number; response: string | null; legalBasis: string | null; createdBy: string };

export const PRIVACY_ERASE_SYSTEM_ACTOR = 'sistema:apagamento-titular';

const RETRY_BASE_SECONDS = 5 * 60;
const RETRY_MAX_SECONDS = 6 * 3_600;
/** Quem pediu já está rodando a tarefa: a rotina só a pega depois disto. */
const FIRST_TRY_SECONDS = 60;
const MAX_PER_ROUND = 50;

const owned = (scope: SubjectScope): SQL => sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export class PrivacyEraseJobs implements PendingErases<unknown> {
  constructor(private readonly database: DatabaseService, private readonly ports: ConversationErasePorts, private readonly options: EraseJobsOptions = {}) {}

  memoryEnabled(): boolean {
    return this.ports.memoryEnabled();
  }

  /** Guarda o que falta apagar, na transação recebida. Nada fora do banco: nenhuma tarefa (nulo). */
  async create(tx: DatabaseTransaction, input: EraseJobInput): Promise<string | null> {
    const memory = this.ports.memoryEnabled() && (input.messageIds.length > 0 || input.customerId !== undefined);
    if (!memory && input.fileIds.length === 0) return null;
    const result = await tx.execute(sql`
      INSERT INTO public.privacy_erase_jobs (tenant_id, company_id, request_id, message_ids, customer_id, party_ids, memory_pending, file_ids, next_attempt_at, created_by)
      VALUES (${input.scope.tenantId}, ${input.scope.companyId}, ${input.requestId}::uuid, ${JSON.stringify(memory ? input.messageIds : [])}::jsonb, ${input.customerId ?? null},
        ${JSON.stringify([...new Set(input.partyIds ?? [])].sort())}::jsonb, ${memory}, ${JSON.stringify([...input.fileIds].sort())}::jsonb, pg_catalog.now() + pg_catalog.make_interval(secs => ${FIRST_TRY_SECONDS}), ${input.actorId})
      RETURNING id::text AS id`);
    return String((result.rows[0] as { id: unknown }).id);
  }

  async hold(transaction: unknown, scope: SubjectScope, jobId: string, close: { response: string; legalBasis: string }): Promise<void> {
    await (transaction as DatabaseTransaction).execute(sql`
      UPDATE public.privacy_erase_jobs SET response = ${close.response}, legal_basis = ${close.legalBasis}, updated_at = pg_catalog.now()
       WHERE ${owned(scope)} AND id = ${jobId}::uuid`);
  }

  async resume(scope: SubjectScope, requestId: string): Promise<void> {
    await this.runWhere(scope, sql`request_id = ${requestId}::uuid`);
  }

  /** As tarefas do "esquecer" da empresa (sem pedido do titular), sem esperar a hora: quem pediu está esperando a resposta. */
  async runWithoutRequest(scope: SubjectScope): Promise<EraseRound> {
    return this.runWhere(scope, sql`request_id IS NULL`);
  }

  /** O que já venceu a espera, para a rotina automática. */
  async runDue(scope: SubjectScope, options: { now: Date; checkpoint?: () => Promise<void> }): Promise<EraseRound> {
    return this.runWhere(scope, sql`next_attempt_at <= ${options.now.toISOString()}::timestamptz`, options.checkpoint);
  }

  private async runWhere(scope: SubjectScope, condition: SQL, checkpoint?: () => Promise<void>): Promise<EraseRound> {
    const jobs = await this.database.withTenantScope(scope, async (tx) => (await tx.execute(sql`
      SELECT id::text AS id, request_id::text AS request_id, message_ids, customer_id, party_ids, memory_pending, file_ids, attempts, response, legal_basis, created_by
        FROM public.privacy_erase_jobs WHERE ${owned(scope)} AND status = 'incompleto' AND ${condition}
       ORDER BY next_attempt_at, id LIMIT ${MAX_PER_ROUND}`)).rows as Array<Record<string, unknown>>);
    let done = 0;
    let held = 0;
    for (const row of jobs) {
      await checkpoint?.();
      const outcome = await this.run(scope, {
        id: String(row.id), requestId: textOrNull(row.request_id), messageIds: texts(row.message_ids), customerId: textOrNull(row.customer_id), partyIds: texts(row.party_ids), memoryPending: row.memory_pending === true,
        fileIds: texts(row.file_ids), attempts: Number(row.attempts), response: textOrNull(row.response), legalBasis: textOrNull(row.legal_basis), createdBy: String(row.created_by),
      });
      if (outcome === 'done') done += 1;
      if (outcome === 'held') held += 1;
    }
    return { done, failed: jobs.length - done - held, ...(held > 0 ? { held } : {}) };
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

  /** Uma tentativa: cada etapa confirmada é gravada na hora; a falha de uma não impede as outras. O processo aberto para tudo, e quem for registrar um espera a etapa em curso. */
  private async run(scope: SubjectScope, job: Pending): Promise<'done' | 'failed' | 'held'> {
    let failure: string | null = null;
    let held = false;
    const attempt = async (code: string, work: () => Promise<void>): Promise<void> => {
      if (held) return;
      try {
        await this.database.withTenantScope(scope, async (tx) => {
          if (await this.mustWait(tx, scope, job)) held = true;
          else await work();
        });
      } catch (error) {
        failure ??= code;
        this.options.onError?.(eraseFailure(code, error));
      }
    };
    if (job.memoryPending) {
      await attempt('MEMORY_UNAVAILABLE', async () => {
        const confirmed = await this.ports.forgetMemory({ scope, messageIds: job.messageIds, ...(job.customerId === null ? {} : { customerId: job.customerId }) });
        if (!confirmed) throw new Error('PRIVACY_ERASE_MEMORY_OFF');
        // O cadastro fica na tarefa até o fim: é por ele que as próximas etapas conferem se há processo.
        await this.update(scope, job.id, sql`memory_pending = false, message_ids = '[]'::jsonb`);
      });
    }
    for (const assetId of job.fileIds) {
      await attempt('FILE_UNAVAILABLE', async () => {
        await this.ports.removeFile({ scope, assetId, actorId: job.createdBy, requestId: job.requestId ?? job.id });
        await this.update(scope, job.id, sql`file_ids = file_ids - ${assetId}::text`);
      });
    }
    if (failure === null) await attempt('COMPLETION_UNAVAILABLE', () => this.complete(scope, job));
    if (held) {
      await this.update(scope, job.id, sql`last_error_code = 'LEGAL_HOLD', next_attempt_at = pg_catalog.now() + pg_catalog.make_interval(secs => ${RETRY_BASE_SECONDS})`)
        .catch((error: unknown) => this.options.onError?.(eraseFailure('POSTPONE_UNAVAILABLE', error)));
      return 'held';
    }
    if (failure === null) return 'done';
    await this.postpone(scope, job, failure);
    return 'failed';
  }

  /** Tarefa concluída não guarda identificador; o pedido do titular fecha com o texto preparado, na mesma transação. */
  private async complete(scope: SubjectScope, job: Pending): Promise<void> {
    await this.database.withTenantScope(scope, async (tx) => {
      const closed = await tx.execute(sql`
        UPDATE public.privacy_erase_jobs SET status = 'concluido', completed_at = pg_catalog.now(), customer_id = NULL, party_ids = '[]'::jsonb, response = NULL, legal_basis = NULL, last_error_code = NULL, updated_at = pg_catalog.now()
         WHERE ${owned(scope)} AND id = ${job.id}::uuid AND status = 'incompleto' RETURNING id`);
      // Outra tentativa ao mesmo tempo já concluiu.
      if (closed.rows.length === 0) return;
      if (job.requestId !== null && job.response !== null) {
        await drizzlePrivacySubjectsStore(this.database).closeRequest(tx, scope, job.requestId, {
          status: 'concluido', response: job.response, ...(job.legalBasis === null ? {} : { legalBasis: job.legalBasis }), at: new Date(), actorId: job.createdBy,
        });
      }
      await this.options.audit?.({
        action: 'privacy.subject.erase_completed', resource: 'privacy_requests', recordId: job.requestId ?? job.id,
        summary: 'Apagamento concluído: a memória da Sofia e os arquivos das conversas foram apagados', after: { tentativas: job.attempts + 1 }, scope,
      }, tx);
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
