/**
 * FIX-PEND-88 (decisão da dona de 22/12/2026, PEND-85 e PEND-88; CDC art. 27; LGPD art. 7º, VI e art. 16): rotina `expurgo-midia-os`
 * do worker de operações (`worker:operacoes`), uma vez por dia de negócio da empresa a partir das 04:00 LOCAIS (depois da
 * `limpeza-fotos-os`, das 03:00).
 *
 * O traço da assinatura e as fotos da OS ficam guardados por 5 anos depois do FECHAMENTO da OS — mesmo depois de anonimizados o nome e
 * o documento de quem aceitou — e são apagados DE VERDADE no fim do prazo: o objeto no armazenamento e a referência no banco
 * (`object_key` → nulo, `purged_at`/`purged_by`; a linha do anexo fica com id, tipo, tamanho e SHA-256, prova do que existiu).
 * QUAIS vencem é do banco (migração 20261222000200: `dz23_private.f6_service_order_media_due`): fechamento = a última passagem para
 * concluída, faturada ou cancelada; prazo = a data desse instante NO FUSO DA EMPRESA + o prazo da classe 19 na matriz de guarda (5 anos;
 * lido da tabela desde a 20261222000600, que também fixa o autor em `purged_by`); processo registrado para o cliente
 * (privacy_legal_holds em aberto) segura o prazo. O "hoje" é o da empresa (`ctx.today`); o banco recusa "hoje" além do hoje real dela.
 *
 * Por anexo vencido:
 *   1. trilha de INTENÇÃO (`service_orders.media.retention_purge_started`), fora da transação: se o processo cair depois, ela diz o
 *      que ia sumir; sem ela, nada é apagado;
 *   2. NUMA transação: a função do banco confere de novo o prazo e apaga a referência (trava a linha) → apaga o objeto no armazenamento
 *      → trilha de feito (`service_orders.media.retention_purged`) na MESMA transação. Armazenamento falhou → a transação é desfeita
 *      (a referência volta; a próxima rodada tenta de novo). O banco disse que não venceu mais (trava aberta no meio) → o objeto NÃO é
 *      apagado (`service_orders.media.retention_purge_skipped`). Caiu depois de apagar o objeto e antes do COMMIT → na próxima rodada a
 *      referência continua vencida e o apagar do objeto (que já não existe) não falha.
 * Caminho fora do prefixo da empresa da rodada nunca é apagado. Erro de um anexo não para os outros; erro ou mais vencidos que o teto
 * → `FinanceJobDegradedError` (saúde degrada, sem laço apertado). Nada de caminho do arquivo, nome ou conteúdo na trilha ou no log.
 *
 * Registro: `scheduler/operations-jobs.ts` (lista `OPERATIONS_JOBS`, junção aplicada na JUNCAO-W3; `operations-worker.test.ts`).
 */
import { sql } from 'drizzle-orm';

import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { retentionTermOf } from '../../privacy/retention/retention-policy.js';
import { keepLegalHolds, lockLegalHolds } from '../../privacy/subject-requests/legal-hold-reach.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { workerAuditRequest } from '../../scheduler/operations-worker.runtime.js';
import { StorageService } from '../../storage/index.js';
import { serviceOrderPrefix } from './orphan-photos.job.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction, WhileLocked } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ServiceOrderAttachmentKind, ServiceOrderScope } from '../service-order.types.js';

export const MEDIA_RETENTION_JOB = 'expurgo-midia-os';
export const MEDIA_RETENTION_EVERY_MS = 24 * 60 * 60_000;
export const MEDIA_RETENTION_NOT_BEFORE_HOUR = 4;
/**
 * Anos de guarda depois do fechamento da OS: o prazo vigente da classe 19 (`ordem_servico`) do catálogo, o mesmo que o banco lê de
 * `privacy_retention_policies` para decidir o vencimento (FIX-GUARDA-19). Aqui só para o texto e a trilha.
 */
export const MEDIA_RETENTION_YEARS = retentionTermOf('ordem_servico', 'meses') / 12;
/** Teto de anexos por empresa e rodada (o resto fica para a próxima rodada). */
export const MEDIA_RETENTION_MAX_PER_ROUND = 500;
/** O banco só aceita este autor (20261222000600): mudar aqui exige migração. */
export const MEDIA_RETENTION_SYSTEM_ACTOR = 'sistema:expurgo-midia-os';

/** Um anexo vencido, como o banco devolve. */
export interface DueMedia {
  attachmentId: string;
  orderId: string;
  kind: ServiceOrderAttachmentKind;
  objectKey: string;
  closedAt: string;
  dueOn: string;
}

export interface MediaRetentionRuntime<Tx = unknown> {
  /** Os vencidos até `today` (data de negócio da empresa, `AAAA-MM-DD`), até `limit`, em ordem de prazo e id. */
  due(scope: ServiceOrderScope, today: string, limit: number): Promise<DueMedia[]>;
  storage: { deleteObject(key: string): Promise<unknown> };
  /**
   * Confere que o anexo continua vencido e só então age, FORA da transação. Até a ação acabar, quem registrar processo na empresa espera.
   * `null` = não venceu mais, e nada foi feito.
   */
  whileDue<T>(scope: ServiceOrderScope, today: string, attachmentId: string, actor: string, act: (whileLocked: WhileLocked) => Promise<T>): Promise<T | null>;
  transaction<T>(scope: ServiceOrderScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Confere de novo o prazo e apaga a referência (na transação). `false` = não venceu mais; nada mudou. */
  markPurged(tx: Tx, scope: ServiceOrderScope, today: string, attachmentId: string, actor: string): Promise<boolean>;
  /** Trilha como sistema; com `tx`, na transação de quem chama. */
  audit(scope: ServiceOrderScope, event: AuditEvent, tx?: Tx): Promise<void>;
}

export type MediaRetentionReport = {
  today: string;
  listed: number;
  purged: number;
  /** O banco disse que não venceu mais (trava aberta entre a lista e o apagar). */
  skipped: number;
  failed: number;
  truncated: boolean;
  codes: string[];
};

function errorCodeOf(error: unknown, fallback: string): string {
  let current = error as { code?: unknown; cause?: unknown } | null;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (typeof current.code === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/u.test(current.code)) return current.code;
    const message = (current as { message?: unknown }).message;
    const known = typeof message === 'string' ? /SERVICE_ORDER_MEDIA_PURGE_[A-Z_]+/u.exec(message) : null;
    if (known) return known[0];
    current = current.cause as typeof current;
  }
  return fallback;
}

function mediaLabel(kind: ServiceOrderAttachmentKind): string {
  return kind === 'assinatura' ? 'traço da assinatura' : 'foto';
}

function eventOf(action: string, item: DueMedia, summary: string): AuditEvent {
  return {
    action, resource: 'service_orders', recordId: item.orderId, summary,
    after: { attachmentId: item.attachmentId, kind: item.kind, closedAt: item.closedAt, dueOn: item.dueOn, retentionYears: MEDIA_RETENTION_YEARS },
  };
}

class SkippedNotDue extends Error {}

/** Uma rodada numa empresa. `today` é a data de negócio dela (`ctx.today`). */
export async function purgeExpiredMedia<Tx>(runtime: MediaRetentionRuntime<Tx>, scope: ServiceOrderScope, today: string,
  options: { maxPerRound?: number; checkpoint?: () => Promise<void> } = {}): Promise<MediaRetentionReport> {
  const maxPerRound = options.maxPerRound ?? MEDIA_RETENTION_MAX_PER_ROUND;
  const report: MediaRetentionReport = { today, listed: 0, purged: 0, skipped: 0, failed: 0, truncated: false, codes: [] };
  const due = await runtime.due(scope, today, maxPerRound + 1);
  report.truncated = due.length > maxPerRound;
  const inScope = (item: DueMedia): boolean => {
    try {
      return item.objectKey.startsWith(serviceOrderPrefix(scope, item.orderId));
    } catch {
      return false;
    }
  };
  for (const item of due.slice(0, maxPerRound)) {
    report.listed += 1;
    if (options.checkpoint && report.listed % 50 === 0) await options.checkpoint();
    // Defesa em profundidade: só o prefixo da empresa da rodada (e da própria OS).
    if (!inScope(item)) {
      report.failed += 1;
      report.codes.push('SERVICE_ORDER_MEDIA_PURGE_KEY_SCOPE');
      continue;
    }
    const label = mediaLabel(item.kind);
    try {
      await runtime.audit(scope, eventOf('service_orders.media.retention_purge_started', item,
        `Arquivo da ordem de serviço (${label}) vai ser apagado: fim da guarda de ${MEDIA_RETENTION_YEARS} anos depois do fechamento da OS.`));
    } catch (error) {
      report.failed += 1;
      report.codes.push(errorCodeOf(error, 'SERVICE_ORDER_MEDIA_PURGE_AUDIT_FAILED'));
      continue;
    }
    try {
      const purged = await runtime.whileDue(scope, today, item.attachmentId, MEDIA_RETENTION_SYSTEM_ACTOR, async (whileLocked) => {
        // O objeto antes da referência: se o armazenamento falhar, o anexo continua vencido e a próxima rodada tenta.
        await whileLocked(() => runtime.storage.deleteObject(item.objectKey));
        await runtime.transaction(scope, async (tx) => {
          if (!(await runtime.markPurged(tx, scope, today, item.attachmentId, MEDIA_RETENTION_SYSTEM_ACTOR))) throw Object.assign(new Error('SERVICE_ORDER_MEDIA_PURGE_CHANGED'), { code: 'SERVICE_ORDER_MEDIA_PURGE_CHANGED' });
          await runtime.audit(scope, eventOf('service_orders.media.retention_purged', item,
            `Arquivo da ordem de serviço (${label}) apagado do armazenamento e a referência apagada: fim da guarda de ${MEDIA_RETENTION_YEARS} anos depois do fechamento da OS.`), tx);
        });
        return true;
      });
      if (purged === null) throw new SkippedNotDue();
      report.purged += 1;
    } catch (error) {
      if (error instanceof SkippedNotDue) {
        report.skipped += 1;
        try {
          await runtime.audit(scope, eventOf('service_orders.media.retention_purge_skipped', item,
            `Arquivo da ordem de serviço (${label}) não foi apagado: a guarda deixou de vencer (trava aberta ou OS reaberta).`));
        } catch (auditError) {
          report.failed += 1;
          report.codes.push(errorCodeOf(auditError, 'SERVICE_ORDER_MEDIA_PURGE_AUDIT_FAILED'));
        }
        continue;
      }
      report.failed += 1;
      report.codes.push(errorCodeOf(error, 'SERVICE_ORDER_MEDIA_PURGE_FAILED'));
    }
  }
  return report;
}

export function createMediaRetentionJob<Tx>(build: (ctx: FinanceJobContext) => MediaRetentionRuntime<Tx> | null, options: { maxPerRound?: number } = {}): FinanceJob {
  return {
    name: MEDIA_RETENTION_JOB,
    everyMs: MEDIA_RETENTION_EVERY_MS,
    notBeforeHour: MEDIA_RETENTION_NOT_BEFORE_HOUR,
    oncePerBusinessDay: true,
    async run(ctx) {
      const runtime = build(ctx);
      if (!runtime) return { processed: 0, failed: 0 };
      const maxPerRound = options.maxPerRound ?? MEDIA_RETENTION_MAX_PER_ROUND;
      const report = await purgeExpiredMedia(runtime, { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId }, ctx.today,
        { maxPerRound, checkpoint: ctx.checkpoint });
      if (report.listed > 0 || report.truncated) {
        ctx.logger.info({ job: MEDIA_RETENTION_JOB, companyId: ctx.scope.companyId, today: report.today, listed: report.listed, purged: report.purged,
          skipped: report.skipped, failed: report.failed, truncated: report.truncated, codes: [...new Set(report.codes)] },
        'expurgo do traço e das fotos das ordens de serviço ao fim da guarda');
      }
      if (report.failed > 0 || report.truncated) {
        const parts = [
          ...(report.truncated ? [`mais de ${maxPerRound} arquivos de ordem de serviço venceram nesta empresa: os que ficaram de fora entram na próxima rodada`] : []),
          ...(report.failed > 0 ? [`${report.failed} arquivo(s) de ordem de serviço vencido(s) não foram apagados nesta rodada; a próxima tenta de novo`] : []),
        ];
        const message = parts.join('; ');
        throw new FinanceJobDegradedError('SERVICE_ORDER_MEDIA_PURGE_PARTIAL', `${message.charAt(0).toUpperCase()}${message.slice(1)}.`);
      }
      return { processed: report.purged, failed: 0 };
    },
  };
}

type DueRow = { id: unknown; service_order_id: unknown; kind: unknown; object_key: unknown; closed_at: unknown; due_on: unknown };

const isoOf = (value: unknown): string => (value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString());

class Rehearsed extends Error {}

async function purge(tx: Pick<DatabaseTransaction, 'execute'>, scope: ServiceOrderScope, today: string, attachmentId: string, actor: string): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT dz23_private.f6_service_order_media_purge(${scope.tenantId}, ${scope.companyId}, ${attachmentId}::uuid, ${today}::date, ${actor}) AS purged
  `);
  return (result.rows[0] as { purged: unknown } | undefined)?.purged === true;
}

/** Postgres (papel dz23_app, RLS da empresa) + as funções da 20261222000200; armazenamento e trilha vêm de fora. */
export function postgresMediaRetentionRuntime(database: DatabaseService, deps: {
  storage: MediaRetentionRuntime['storage'];
  audit: (scope: ServiceOrderScope, event: AuditEvent, tx?: DatabaseTransaction) => Promise<void>;
}): MediaRetentionRuntime<DatabaseTransaction> {
  return {
    async due(scope, today, limit) {
      return database.withTenantScope(scope, async (tx) => {
        const result = await tx.execute(sql`
          SELECT attachment_id::text AS id, service_order_id::text AS service_order_id, kind, object_key, closed_at, due_on::text AS due_on
            FROM dz23_private.f6_service_order_media_due(${scope.tenantId}, ${scope.companyId}, ${today}::date, ${limit})
           ORDER BY due_on, id
        `);
        return (result.rows as DueRow[]).map((row) => ({
          attachmentId: String(row.id), orderId: String(row.service_order_id), kind: String(row.kind) as ServiceOrderAttachmentKind,
          objectKey: String(row.object_key), closedAt: isoOf(row.closed_at), dueOn: String(row.due_on),
        }));
      });
    },
    storage: deps.storage,
    transaction: (scope, work) => database.withTenantScope(scope, work),
    whileDue: (scope, today, attachmentId, actor, act) => database.withTenantScopeThen(scope, async (tx, hold) => {
      // Processo registrado agora espera o arquivo sair ou já é visto pela função.
      await lockLegalHolds(tx, scope);
      // A regra do vencimento é a da própria função: pergunta a ela e desfaz.
      let due = false;
      await tx.transaction(async (rehearsal) => {
        due = await purge(rehearsal, scope, today, attachmentId, actor);
        throw new Rehearsed();
      }).catch((error: unknown) => { if (!(error instanceof Rehearsed)) throw error; });
      if (due) await keepLegalHolds(hold, scope);
      return due;
    }, async (due, whileLocked) => (due ? act(whileLocked) : null)),
    // A trava do processo já está com `whileDue`: pedir de novo, de outra conexão, entraria na fila atrás de quem a espera.
    markPurged: purge,
    audit: deps.audit,
  };
}

/** Postgres + o armazenamento do DZ23 (S3/MinIO da F0) + trilha como sistema (`sistema:expurgo-midia-os`). */
export function defaultMediaRetentionRuntime(ctx: FinanceJobContext): MediaRetentionRuntime<DatabaseTransaction> {
  const config = ConfigService.fromEnv();
  const storage = new StorageService(config);
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = workerAuditRequest(`worker:${MEDIA_RETENTION_JOB}`);
  return postgresMediaRetentionRuntime(ctx.database, {
    storage: { deleteObject: (key) => storage.deleteObject(key) },
    audit: (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope, actorKind: 'system', actorId: MEDIA_RETENTION_SYSTEM_ACTOR }, tx),
  });
}

export const mediaRetentionOperationsJob: FinanceJob = createMediaRetentionJob(defaultMediaRetentionRuntime);
