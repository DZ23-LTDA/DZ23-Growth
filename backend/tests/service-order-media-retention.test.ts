import { describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService, withoutLock } from '../api/src/database/index.js';
import { FinanceJobDegradedError } from '../api/src/scheduler/finance-job-degraded.js';
import {
  MEDIA_RETENTION_JOB, MEDIA_RETENTION_MAX_PER_ROUND, MEDIA_RETENTION_SYSTEM_ACTOR, createMediaRetentionJob, purgeExpiredMedia,
} from '../api/src/service-orders/attachments/media-retention.job.js';
import { serviceOrderPrefix } from '../api/src/service-orders/attachments/orphan-photos.job.js';
import { validEnv } from './helpers/env.js';
import { MemoryServiceOrderStorage } from './helpers/service-order-sintetico.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';
import type { DueMedia, MediaRetentionRuntime } from '../api/src/service-orders/attachments/media-retention.job.js';

/*
 * FIX-PEND-88 (decisão da dona de 22/12/2026; CDC art. 27; LGPD art. 7º, VI e art. 16): rotina `expurgo-midia-os` do worker de
 * operações. O traço da assinatura e as fotos da OS ficam guardados 5 anos depois do fechamento da OS e são apagados DE VERDADE no fim
 * do prazo: o objeto no armazenamento e a referência no banco. QUAIS vencem é do banco (função f6_service_order_media_due, no fuso da
 * empresa; prova no Postgres real em f6-expurgo-midia-os.integration.test.ts); aqui, a ordem das coisas com um banco de mentira:
 *   - trilha de intenção ANTES; depois confere de novo → apaga o objeto, sem transação aberta → apaga a referência com a trilha de feito;
 *   - armazenamento falhou → a referência fica, a rodada degrada, os outros seguem;
 *   - o banco diz que não venceu mais (trava aberta no meio) → o objeto NÃO é apagado;
 *   - caminho de outra empresa → nunca apagado;
 *   - nada de caminho do arquivo, nome ou conteúdo na trilha ou no log.
 */
const SCOPE = { tenantId: 'tenant-p88', companyId: 'company-a' };
const OTHER = { tenantId: 'tenant-p88', companyId: 'company-b' };
const ORDER = '0190c0de-0000-7000-8000-0000000000a1';
const database = new DatabaseService(ConfigService.fromEnv(validEnv()));

function media(index: number, scope = SCOPE, kind: DueMedia['kind'] = 'foto'): DueMedia {
  const attachmentId = `0190c0de-0000-7000-8000-00000000000${index}`;
  return {
    attachmentId, orderId: ORDER, kind,
    objectKey: `${serviceOrderPrefix(scope, ORDER)}${attachmentId}-0123456789abcdef.${kind === 'assinatura' ? 'png' : 'jpg'}`,
    closedAt: '2020-03-10T15:00:00.000Z', dueOn: '2025-03-10',
  };
}

type FakeTx = { marks: string[] };

/** Banco de mentira: `due` devolve a lista; a transação só grava as marcas se o trabalho terminar sem erro. */
function fakeRuntime(storage: MemoryServiceOrderStorage, due: DueMedia[], options: { stillDue?: (id: string) => boolean } = {}) {
  const purged: string[] = [];
  const audits: Array<{ event: AuditEvent; inTransaction: boolean }> = [];
  const dueCalls: Array<{ today: string; limit: number }> = [];
  const runtime: MediaRetentionRuntime<FakeTx> = {
    due: async (_scope, today, limit) => {
      dueCalls.push({ today, limit });
      return due.filter((item) => !purged.includes(item.attachmentId)).slice(0, limit);
    },
    storage: { deleteObject: (key) => storage.deleteObject(key) },
    transaction: async (_scope, work) => {
      const tx: FakeTx = { marks: [] };
      const result = await work(tx);
      purged.push(...tx.marks);
      return result;
    },
    whileDue: async (_scope, _today, attachmentId, _actor, act) => (options.stillDue && !options.stillDue(attachmentId) ? null : act(withoutLock)),
    markPurged: async (tx, _scope, _today, attachmentId, actor) => {
      expect(actor).toBe(MEDIA_RETENTION_SYSTEM_ACTOR);
      if (options.stillDue && !options.stillDue(attachmentId)) return false;
      tx.marks.push(attachmentId);
      return true;
    },
    audit: async (_scope, event, tx) => { audits.push({ event, inTransaction: tx !== undefined }); },
  };
  return { runtime, purged, audits, dueCalls };
}

function seed(storage: MemoryServiceOrderStorage, items: DueMedia[]) {
  for (const item of items) storage.objects.set(item.objectKey, { body: Buffer.from('SINTETICO'), contentType: 'image/jpeg' });
}

function ctxOf(today = '2025-03-10', logs: Array<Record<string, unknown>> = []): FinanceJobContext {
  return {
    now: new Date(`${today}T07:00:00.000Z`), scope: { ...SCOPE, timeZone: 'America/Sao_Paulo' }, timeZone: 'America/Sao_Paulo', today, database,
    logger: { info: (payload) => logs.push(payload), warn: (payload) => logs.push(payload), error: (payload) => logs.push(payload) },
    checkpoint: async () => undefined,
  };
}

describe('FIX-PEND-88: rotina expurgo-midia-os (traço e fotos da OS ao fim da guarda de 5 anos)', () => {
  it('apaga o objeto e a referência dos vencidos, com trilha de intenção antes e a de feito na mesma transação', async () => {
    const storage = new MemoryServiceOrderStorage();
    const items = [media(1), media(2, SCOPE, 'assinatura')];
    seed(storage, items);
    const { runtime, purged, audits, dueCalls } = fakeRuntime(storage, items);
    const report = await purgeExpiredMedia(runtime, SCOPE, '2025-03-10');
    expect(report).toMatchObject({ listed: 2, purged: 2, skipped: 0, failed: 0, truncated: false });
    expect(dueCalls).toEqual([{ today: '2025-03-10', limit: MEDIA_RETENTION_MAX_PER_ROUND + 1 }]);
    expect(storage.objects.size).toBe(0);
    expect(storage.deleted).toEqual(items.map((item) => item.objectKey));
    expect(purged).toEqual(items.map((item) => item.attachmentId));
    expect(audits.map(({ event, inTransaction }) => `${event.action}:${inTransaction}`)).toEqual([
      'service_orders.media.retention_purge_started:false', 'service_orders.media.retention_purged:true',
      'service_orders.media.retention_purge_started:false', 'service_orders.media.retention_purged:true',
    ]);
    expect(audits[1]!.event).toMatchObject({ resource: 'service_orders', recordId: ORDER, after: { attachmentId: items[0]!.attachmentId, kind: 'foto', dueOn: '2025-03-10' } });
    expect(audits[3]!.event.summary).toMatch(/traço da assinatura/u);
    // Nada do caminho do arquivo na trilha.
    expect(JSON.stringify(audits)).not.toMatch(/service-orders\//u);
  });

  it('armazenamento falhou: a referência não é apagada, a rodada continua e termina degradada', async () => {
    const storage = new MemoryServiceOrderStorage();
    const items = [media(1), media(2)];
    seed(storage, items);
    const failing = Object.assign(Object.create(storage) as MemoryServiceOrderStorage, {
      deleteObject: async (key: string) => {
        if (key === items[0]!.objectKey) throw Object.assign(new Error('armazenamento SINTETICO fora do ar'), { code: 'STORAGE_UNAVAILABLE' });
        return storage.deleteObject(key);
      },
    });
    const { runtime, purged } = fakeRuntime(failing, items);
    const report = await purgeExpiredMedia(runtime, SCOPE, '2025-03-10');
    expect(report).toMatchObject({ purged: 1, failed: 1, codes: ['STORAGE_UNAVAILABLE'] });
    expect(purged).toEqual([items[1]!.attachmentId]);
    expect(storage.objects.has(items[0]!.objectKey)).toBe(true);

    const job = createMediaRetentionJob(() => fakeRuntime(failing, items).runtime);
    await expect(job.run(ctxOf())).rejects.toBeInstanceOf(FinanceJobDegradedError);
  });

  it('o banco diz que não venceu mais (trava aberta no meio): o objeto NÃO é apagado e conta como pulado', async () => {
    const storage = new MemoryServiceOrderStorage();
    const items = [media(1)];
    seed(storage, items);
    const { runtime, purged, audits } = fakeRuntime(storage, items, { stillDue: () => false });
    const report = await purgeExpiredMedia(runtime, SCOPE, '2025-03-10');
    expect(report).toMatchObject({ purged: 0, skipped: 1, failed: 0 });
    expect(storage.objects.has(items[0]!.objectKey)).toBe(true);
    expect(storage.deleted).toEqual([]);
    expect(purged).toEqual([]);
    expect(audits.map(({ event }) => event.action)).toEqual(['service_orders.media.retention_purge_started', 'service_orders.media.retention_purge_skipped']);
  });

  it('caminho fora do prefixo da empresa da rodada nunca é apagado (falha contada)', async () => {
    const storage = new MemoryServiceOrderStorage();
    const foreign = media(3, OTHER);
    seed(storage, [foreign]);
    const { runtime, purged } = fakeRuntime(storage, [foreign]);
    const report = await purgeExpiredMedia(runtime, SCOPE, '2025-03-10');
    expect(report).toMatchObject({ purged: 0, failed: 1, codes: ['SERVICE_ORDER_MEDIA_PURGE_KEY_SCOPE'] });
    expect(storage.objects.has(foreign.objectKey)).toBe(true);
    expect(purged).toEqual([]);
  });

  it('mais vencidos que o teto: processa o teto e degrada (o resto fica para a próxima rodada)', async () => {
    const storage = new MemoryServiceOrderStorage();
    const items = Array.from({ length: 4 }, (_, index) => media(index + 1));
    seed(storage, items);
    const { runtime, dueCalls } = fakeRuntime(storage, items);
    const report = await purgeExpiredMedia(runtime, SCOPE, '2025-03-10', { maxPerRound: 3 });
    expect(dueCalls).toEqual([{ today: '2025-03-10', limit: 4 }]);
    expect(report).toMatchObject({ purged: 3, truncated: true });
    expect(storage.objects.size).toBe(1);
    const job = createMediaRetentionJob(() => fakeRuntime(storage, items).runtime, { maxPerRound: 3 });
    await expect(job.run(ctxOf())).rejects.toThrow(/próxima rodada/u);
  });

  it('a rotina: uma vez por dia de negócio a partir das 04:00 locais, usa o "hoje" da empresa (ctx.today) e não põe caminho no log', async () => {
    const storage = new MemoryServiceOrderStorage();
    const items = [media(1)];
    seed(storage, items);
    const fake = fakeRuntime(storage, items);
    const logs: Array<Record<string, unknown>> = [];
    const job = createMediaRetentionJob(() => fake.runtime);
    expect(job).toMatchObject({ name: MEDIA_RETENTION_JOB, everyMs: 24 * 60 * 60_000, notBeforeHour: 4, oncePerBusinessDay: true });
    expect(MEDIA_RETENTION_JOB).toBe('expurgo-midia-os');
    expect(await job.run(ctxOf('2025-03-10', logs))).toEqual({ processed: 1, failed: 0 });
    expect(fake.dueCalls[0]!.today).toBe('2025-03-10');
    expect(JSON.stringify(logs)).not.toMatch(/service-orders\//u);
    // Sem runtime (sem armazenamento configurado): não faz nada.
    expect(await createMediaRetentionJob(() => null).run(ctxOf())).toEqual({ processed: 0, failed: 0 });
  });
});
