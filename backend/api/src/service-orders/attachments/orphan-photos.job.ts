/**
 * F5-B3 (ligação que ficou de fora do FIX-F5-O1): rotina `limpeza-fotos-os` do worker de operações (`worker:operacoes`),
 * uma vez por dia de negócio da empresa a partir das 03:00 LOCAIS.
 *
 * Problema: a foto (ou o traço do aceite) é gravada no armazenamento ANTES da transação que grava o anexo; se o processo cai
 * entre os dois, o objeto sobra sem linha em `service_order_attachments` (a limpeza do `discardObject` só roda quando o
 * processo continua vivo). Não havia marca de intenção no banco.
 *
 * Desenho (sem migração): o id do anexo é ordenado pelo tempo (UUID v7, `attachment-id.ts`) e está no nome do objeto, então a
 * idade do objeto sai do próprio nome. Por empresa:
 *   1. (leitura) as OS que podem ter sobra: em edição ou aguardando aceite (onde foto e traço são enviados) OU alteradas nos
 *      últimos 3 dias (a que acabou de sair desses estados) — no máximo `maxOrders` por rodada, em ordem de id;
 *   2. lista o prefixo de cada OS no armazenamento (`service-orders/<inquilino>/<empresa>/<OS>/`);
 *   3. objeto com id v7 MAIS ANTIGO que a janela (24 h) e SEM linha nenhuma em `service_order_attachments` (nem viva, nem
 *      removida, nem sob guarda) → apaga e grava a trilha `service_orders.photo.orphan_removed` (ator do sistema).
 * NUNCA apaga: objeto com linha de anexo (vivo, removido ou sob guarda — a guarda vale para a linha), objeto mais novo que a
 * janela (um envio pode estar em andamento), objeto com id que não é v7 (idade desconhecida: anterior a esta mudança) e nome
 * fora do formato. A janela de 24 h torna impossível apagar um envio em andamento (a linha é gravada segundos depois do
 * objeto, na mesma requisição).
 * Erro de uma OS ou de um objeto não para os outros; terminou com erro ou com mais OS que o teto → `FinanceJobDegradedError`
 * (saúde degrada, sem laço apertado). Nada de nome de arquivo, cliente ou conteúdo na trilha ou no log.
 *
 * FIX-F5-O3 (B6):
 *   - cursor entre rodadas sem tabela nova: cada rodada começa num ponto da lista de OS (ordem de id) que muda a cada dia de
 *     negócio (`orphanPhotosStartAfter`, derivado da empresa e do dia) e dá a volta; com mais OS que o teto, as que ficaram de
 *     fora entram nas rodadas seguintes (antes eram sempre as mesmas 1.000 primeiras);
 *   - trilha de INTENÇÃO antes de apagar (`service_orders.photo.orphan_removal_started`): se o processo cair entre a trilha e
 *     o apagar, a trilha diz o que ia sumir; sem a trilha de intenção, o objeto não é apagado;
 *   - a listagem de 1.000 objetos de uma OS (o teto do armazenamento) conta como truncada: a rotina termina degradada.
 */
import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { workerAuditRequest } from '../../scheduler/operations-worker.runtime.js';
import { StorageService } from '../../storage/index.js';
import { attachmentIdTimestamp } from './attachment-id.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ServiceOrderScope } from '../service-order.types.js';

export const ORPHAN_PHOTOS_JOB = 'limpeza-fotos-os';
export const ORPHAN_PHOTOS_EVERY_MS = 24 * 60 * 60_000;
export const ORPHAN_PHOTOS_NOT_BEFORE_HOUR = 3;
/** Idade mínima do objeto sem anexo para ser apagado. */
export const ORPHAN_PHOTOS_WINDOW_MS = 24 * 60 * 60_000;
/** OS alteradas nesta janela também são olhadas (a que acabou de sair da edição ou do aceite). */
export const ORPHAN_PHOTOS_RECENT_MS = 3 * 24 * 60 * 60_000;
export const ORPHAN_PHOTOS_MAX_ORDERS = 1_000;
/** Estados em que foto (edição) e traço do aceite (aguardando aceite) são enviados. */
export const ORPHAN_PHOTOS_UPLOAD_STATUSES = ['aberta', 'agendada', 'em_execucao', 'aguardando_aceite'] as const;
export const ORPHAN_PHOTOS_SYSTEM_ACTOR = 'sistema:limpeza-fotos-os';
/** Teto de objetos por listagem de uma OS (o mesmo do armazenamento); chegar nele = listagem truncada. */
export const ORPHAN_PHOTOS_LIST_LIMIT = 1_000;

/** O que a rotina lê do banco (Postgres: `postgresOrphanPhotoSource`; testes: memória). */
export interface OrphanPhotoSource {
  /**
   * Ids das OS candidatas (ordem de id), até `limit`. FIX-F5-O3 (B6): `afterId` = só ids MAIORES que ele; `upToId` = só ids
   * MENORES OU IGUAIS a ele (a volta do cursor).
   */
  candidateOrders(scope: ServiceOrderScope, input: { updatedSince: string; limit: number; afterId?: string | null; upToId?: string | null }): Promise<string[]>;
  /** Dos nomes informados, os que TÊM linha em `service_order_attachments` (qualquer estado). */
  attachedObjectKeys(scope: ServiceOrderScope, objectKeys: readonly string[]): Promise<Set<string>>;
}

/** O pedaço do armazenamento que a rotina usa (o `StorageService` da F0 cumpre). */
export interface OrphanPhotoStorage {
  listObjects(input: { prefix: string; limit?: number }): Promise<string[]>;
  deleteObject(key: string): Promise<unknown>;
}

export interface OrphanPhotoRuntime {
  source: OrphanPhotoSource;
  storage: OrphanPhotoStorage;
  /** Trilha do sistema (transação própria da trilha). */
  audit(scope: ServiceOrderScope, event: AuditEvent): Promise<void>;
}

export type OrphanPhotoReport = {
  /** Ponto de partida desta rodada (cursor do dia). */
  startAfter: string;
  orders: number;
  /** OS cuja listagem chegou ao teto do armazenamento (pode haver mais objetos). */
  listTruncated: number;
  listed: number;
  young: number;
  unknownAge: number;
  attached: number;
  deleted: number;
  failed: number;
  truncated: boolean;
  codes: string[];
};

const SEGMENT = /^[A-Za-z0-9_-]{1,80}$/u;
const OBJECT_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-[0-9a-f]{16}\.(?:jpg|png|webp)$/u;

function errorCodeOf(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : fallback;
}

/** Prefixo das fotos de uma OS no armazenamento (o mesmo de `serviceOrderObjectKey`). */
export function serviceOrderPrefix(scope: ServiceOrderScope, orderId: string): string {
  if (!SEGMENT.test(scope.tenantId) || !SEGMENT.test(scope.companyId) || !SEGMENT.test(orderId)) throw Object.assign(new Error('escopo fora do formato'), { code: 'SERVICE_ORDER_PHOTO_CLEANUP_SCOPE' });
  return `service-orders/${scope.tenantId}/${scope.companyId}/${orderId}/`;
}

/**
 * FIX-F5-O3 (B6): o ponto de partida da rodada — um id (forma de UUID) derivado da empresa e do dia de negócio (UTC do `now`).
 * Cada dia começa de outro ponto da lista; a lista dá a volta. Determinístico (o mesmo dia repete o mesmo ponto).
 */
export function orphanPhotosStartAfter(scope: ServiceOrderScope, now: Date): string {
  const hex = createHash('sha256').update(`dz23:limpeza-fotos-os:v1|${scope.tenantId}|${scope.companyId}|${now.toISOString().slice(0, 10)}`, 'utf8').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** As OS da rodada: depois do ponto de partida e, dando a volta, do começo até ele; sem repetir; até o teto + 1. */
async function roundOrders(runtime: OrphanPhotoRuntime, scope: ServiceOrderScope, updatedSince: string, startAfter: string, maxOrders: number): Promise<string[]> {
  const seen = new Set<string>();
  const add = (ids: readonly string[]) => { for (const id of ids) if (seen.size <= maxOrders) seen.add(id); };
  add(await runtime.source.candidateOrders(scope, { updatedSince, limit: maxOrders + 1, afterId: startAfter }));
  if (seen.size <= maxOrders) add(await runtime.source.candidateOrders(scope, { updatedSince, limit: maxOrders + 1 - seen.size, upToId: startAfter }));
  return [...seen];
}

/** Uma rodada numa empresa. `now` é o relógio injetado do worker. */
export async function cleanupOrphanPhotos(runtime: OrphanPhotoRuntime, scope: ServiceOrderScope, now: Date,
  options: { windowMs?: number; recentMs?: number; maxOrders?: number; checkpoint?: () => Promise<void>; startAfter?: string } = {}): Promise<OrphanPhotoReport> {
  const windowMs = options.windowMs ?? ORPHAN_PHOTOS_WINDOW_MS;
  const maxOrders = options.maxOrders ?? ORPHAN_PHOTOS_MAX_ORDERS;
  const startAfter = options.startAfter ?? orphanPhotosStartAfter(scope, now);
  const report: OrphanPhotoReport = {
    startAfter, orders: 0, listTruncated: 0, listed: 0, young: 0, unknownAge: 0, attached: 0, deleted: 0, failed: 0, truncated: false, codes: [],
  };
  const orders = await roundOrders(runtime, scope, new Date(now.getTime() - (options.recentMs ?? ORPHAN_PHOTOS_RECENT_MS)).toISOString(), startAfter, maxOrders);
  report.truncated = orders.length > maxOrders;
  for (const orderId of orders.slice(0, maxOrders)) {
    report.orders += 1;
    if (options.checkpoint && report.orders % 50 === 0) await options.checkpoint();
    let keys: string[];
    try {
      const prefix = serviceOrderPrefix(scope, orderId);
      const listed = await runtime.storage.listObjects({ prefix, limit: ORPHAN_PHOTOS_LIST_LIMIT });
      // Chegou ao teto: pode haver mais objetos que a listagem não trouxe (a rodada confere os que vieram e degrada).
      if (listed.length >= ORPHAN_PHOTOS_LIST_LIMIT) {
        report.listTruncated += 1;
        report.codes.push('SERVICE_ORDER_PHOTO_CLEANUP_LIST_TRUNCATED');
      }
      keys = listed.filter((key) => key.startsWith(prefix));
    } catch (error) {
      report.failed += 1;
      report.codes.push(errorCodeOf(error, 'SERVICE_ORDER_PHOTO_CLEANUP_LIST_FAILED'));
      continue;
    }
    report.listed += keys.length;
    const old: Array<{ key: string; attachmentId: string; uploadedAt: string }> = [];
    for (const key of keys) {
      const name = OBJECT_NAME.exec(key.slice(key.lastIndexOf('/') + 1));
      const at = name ? attachmentIdTimestamp(name[1]!) : null;
      if (!name || at === null) {
        report.unknownAge += 1;
        continue;
      }
      if (now.getTime() - at < windowMs) {
        report.young += 1;
        continue;
      }
      old.push({ key, attachmentId: name[1]!, uploadedAt: new Date(at).toISOString() });
    }
    if (old.length === 0) continue;
    let attached: Set<string>;
    try {
      attached = await runtime.source.attachedObjectKeys(scope, old.map((item) => item.key));
    } catch (error) {
      report.failed += 1;
      report.codes.push(errorCodeOf(error, 'SERVICE_ORDER_PHOTO_CLEANUP_READ_FAILED'));
      continue;
    }
    for (const item of old) {
      if (attached.has(item.key)) {
        report.attached += 1;
        continue;
      }
      // FIX-F5-O3 (B6): a trilha de INTENÇÃO vem antes de apagar; sem ela, o objeto fica (a próxima rodada tenta de novo).
      try {
        await runtime.audit(scope, {
          action: 'service_orders.photo.orphan_removal_started', resource: 'service_orders', recordId: orderId,
          summary: 'Arquivo de foto sem anexo vai ser apagado do armazenamento (envio interrompido há mais de 24 horas).',
          after: { attachmentId: item.attachmentId, uploadedAt: item.uploadedAt },
        });
      } catch (error) {
        report.failed += 1;
        report.codes.push(errorCodeOf(error, 'SERVICE_ORDER_PHOTO_CLEANUP_AUDIT_FAILED'));
        continue;
      }
      try {
        await runtime.storage.deleteObject(item.key);
        report.deleted += 1;
        await runtime.audit(scope, {
          action: 'service_orders.photo.orphan_removed', resource: 'service_orders', recordId: orderId,
          summary: 'Arquivo de foto sem anexo apagado do armazenamento (envio interrompido há mais de 24 horas).',
          after: { attachmentId: item.attachmentId, uploadedAt: item.uploadedAt },
        });
      } catch (error) {
        report.failed += 1;
        report.codes.push(errorCodeOf(error, 'SERVICE_ORDER_PHOTO_CLEANUP_DELETE_FAILED'));
      }
    }
  }
  return report;
}

export function createOrphanPhotosJob(build: (ctx: FinanceJobContext) => OrphanPhotoRuntime | null, options: { maxOrders?: number } = {}): FinanceJob {
  return {
    name: ORPHAN_PHOTOS_JOB,
    everyMs: ORPHAN_PHOTOS_EVERY_MS,
    notBeforeHour: ORPHAN_PHOTOS_NOT_BEFORE_HOUR,
    oncePerBusinessDay: true,
    async run(ctx) {
      const runtime = build(ctx);
      if (!runtime) return { processed: 0, failed: 0 };
      const report = await cleanupOrphanPhotos(runtime, { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId }, ctx.now,
        { ...(options.maxOrders === undefined ? {} : { maxOrders: options.maxOrders }), checkpoint: ctx.checkpoint });
      if (report.deleted > 0 || report.failed > 0 || report.truncated || report.listTruncated > 0) {
        ctx.logger.info({ job: ORPHAN_PHOTOS_JOB, companyId: ctx.scope.companyId, orders: report.orders, deleted: report.deleted, failed: report.failed,
          truncated: report.truncated, listTruncated: report.listTruncated, codes: [...new Set(report.codes)] }, 'limpeza de fotos sem anexo das ordens de serviço');
      }
      if (report.failed > 0 || report.truncated || report.listTruncated > 0) {
        const parts = [
          ...(report.truncated ? [`mais de ${options.maxOrders ?? ORPHAN_PHOTOS_MAX_ORDERS} ordens de serviço a conferir nesta empresa: as que ficaram de fora entram nas próximas rodadas (cada dia a conferência começa de outro ponto da lista)`] : []),
          ...(report.listTruncated > 0 ? [`${report.listTruncated} ordem(ns) de serviço com ${ORPHAN_PHOTOS_LIST_LIMIT} arquivos ou mais: só os ${ORPHAN_PHOTOS_LIST_LIMIT} primeiros foram conferidos`] : []),
          ...(report.failed > 0 ? [`${report.failed} arquivo(s) ou ordem(ns) de serviço ficaram sem conferência nesta rodada; a próxima tenta de novo`] : []),
        ];
        const message = parts.join('; ');
        throw new FinanceJobDegradedError('SERVICE_ORDER_PHOTO_CLEANUP_PARTIAL', `${message.charAt(0).toUpperCase()}${message.slice(1)}.`);
      }
      return { processed: report.deleted, failed: 0 };
    },
  };
}

/** Postgres (papel dz23_app, RLS da empresa): leituras curtas, cada uma na sua transação de leitura. */
export function postgresOrphanPhotoSource(database: DatabaseService): OrphanPhotoSource {
  return {
    async candidateOrders(scope, input) {
      const after = input.afterId ? sql`AND id > ${input.afterId}::uuid` : sql``;
      const upTo = input.upToId ? sql`AND id <= ${input.upToId}::uuid` : sql``;
      return database.withTenantScope(scope, async (db) => {
        const result = await db.execute(sql`
          SELECT id::text AS id FROM public.service_orders
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
             AND (status IN (${sql.join(ORPHAN_PHOTOS_UPLOAD_STATUSES.map((status) => sql`${status}`), sql`, `)}) OR updated_at >= ${input.updatedSince}::timestamptz)
             ${after} ${upTo}
           ORDER BY id
           LIMIT ${input.limit}
        `);
        return (result.rows as Array<{ id: unknown }>).map((row) => String(row.id));
      });
    },
    async attachedObjectKeys(scope, objectKeys) {
      if (objectKeys.length === 0) return new Set();
      return database.withTenantScope(scope, async (db) => {
        const result = await db.execute(sql`
          SELECT object_key FROM public.service_order_attachments
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
             AND object_key IN (${sql.join(objectKeys.map((key) => sql`${key}`), sql`, `)})
           ORDER BY object_key
        `);
        return new Set((result.rows as Array<{ object_key: unknown }>).map((row) => String(row.object_key)));
      });
    },
  };
}

/** Postgres + o armazenamento do DZ23 (S3/MinIO da F0) + trilha como sistema (`sistema:limpeza-fotos-os`). */
export function defaultOrphanPhotosRuntime(ctx: FinanceJobContext): OrphanPhotoRuntime {
  const config = ConfigService.fromEnv();
  const storage = new StorageService(config);
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = workerAuditRequest(`worker:${ORPHAN_PHOTOS_JOB}`);
  return {
    source: postgresOrphanPhotoSource(ctx.database),
    storage: { listObjects: (input) => storage.listObjects(input), deleteObject: (key) => storage.deleteObject(key) },
    audit: (scope, event) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope, actorKind: 'system', actorId: ORPHAN_PHOTOS_SYSTEM_ACTOR }),
  };
}

export const orphanPhotosOperationsJob: FinanceJob = createOrphanPhotosJob(defaultOrphanPhotosRuntime);
