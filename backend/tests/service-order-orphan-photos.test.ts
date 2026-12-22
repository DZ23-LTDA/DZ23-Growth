import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createServiceOrderModule, inMemoryServiceOrderBackend } from '../api/src/service-orders/index.js';
import { attachmentIdTimestamp, serviceOrderAttachmentId } from '../api/src/service-orders/attachments/attachment-id.js';
import {
  ORPHAN_PHOTOS_JOB, ORPHAN_PHOTOS_LIST_LIMIT, cleanupOrphanPhotos, createOrphanPhotosJob, orphanPhotosStartAfter, serviceOrderPrefix,
} from '../api/src/service-orders/attachments/orphan-photos.job.js';
import { FinanceJobDegradedError } from '../api/src/scheduler/finance-job-degraded.js';
import { validEnv } from './helpers/env.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticJpeg, syntheticPng } from './helpers/service-order-sintetico.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';
import type { OrphanPhotoRuntime, OrphanPhotoSource } from '../api/src/service-orders/attachments/orphan-photos.job.js';
import type { CapturedAudit } from './helpers/service-order-sintetico.js';

/*
 * F5-B3 (ligação que ficou de fora do FIX-F5-O1): limpeza das fotos da OS que sobram no armazenamento quando o processo cai
 * entre gravar o objeto e gravar o anexo. Sem migração: o id do anexo é ordenado pelo tempo (UUID v7, no nome do objeto) e a
 * rotina `limpeza-fotos-os` apaga só objeto com mais de 24 h e SEM linha em service_order_attachments, com trilha. Nunca
 * apaga objeto com anexo (vivo, removido ou sob guarda), objeto novo, nem objeto de idade desconhecida (id antigo).
 */
const SCOPE = { tenantId: 'tenant-b3', companyId: 'company-a' };
const CUSTOMER = '11111111-1111-4111-8111-1111111111b3';
const NOW = new Date('2026-12-14T12:00:00.000Z');
const HOUR = 3_600_000;
const database = new DatabaseService(ConfigService.fromEnv(validEnv()));

function fixture() {
  const clock = { at: new Date('2026-12-13T08:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const backend = inMemoryServiceOrderBackend();
  backend.repository.addParty(SCOPE, CUSTOMER);
  for (const member of ['dono-1', 'tecnico-1']) backend.repository.addMember(SCOPE, member);
  const storage = new MemoryServiceOrderStorage();
  const module = createServiceOrderModule({ backend, storage, clock });
  const audits: CapturedAudit[] = [];
  const ctx = () => serviceOrderContext(SCOPE, 'dono-1', { audits });
  const open = async (key: string) => (await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Não liga SINTETICO', technicianMemberId: 'tecnico-1' }, key)).order;
  return { clock, storage, module, ctx, open };
}

/** O que sobra de um envio que caiu: o objeto com o id do instante do envio, sem linha de anexo. */
function orphanKey(orderId: string, at: Date, id = serviceOrderAttachmentId(at.toISOString())): string {
  return `${serviceOrderPrefix(SCOPE, orderId)}${id}-0123456789abcdef.jpg`;
}

function runtimeOf(storage: MemoryServiceOrderStorage, source: OrphanPhotoSource, events: AuditEvent[]): OrphanPhotoRuntime {
  return {
    source,
    storage: {
      listObjects: async ({ prefix }) => [...storage.objects.keys()].filter((key) => key.startsWith(prefix)).sort(),
      deleteObject: (key) => storage.deleteObject(key),
    },
    audit: async (_scope, event) => { events.push(event); },
  };
}

describe('F5-B3: id do anexo ordenado pelo tempo (no nome do objeto)', () => {
  it('serviceOrderAttachmentId é UUID v7 com o instante; ids distintos no mesmo instante; id antigo (v4) tem idade desconhecida', () => {
    const at = '2026-12-13T08:00:00.000Z';
    const first = serviceOrderAttachmentId(at);
    const second = serviceOrderAttachmentId(at);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(first).not.toBe(second);
    expect(attachmentIdTimestamp(first)).toBe(Date.parse(at));
    expect(attachmentIdTimestamp(randomUUID())).toBeNull();
    expect(() => serviceOrderAttachmentId('relogio-quebrado')).toThrow(/SERVICE_ORDER_ATTACHMENT_CLOCK_INVALID/u);
  });

  it('a foto incluída na OS e o traço do aceite ganham id v7 com o instante do relógio da OS', async () => {
    const { module, ctx, open, storage, clock } = fixture();
    const order = await open('chave-foto-b3-0001-sintetico');
    const { photo } = await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body: syntheticJpeg('b3') });
    expect(attachmentIdTimestamp(photo.id)).toBe(clock.at.getTime());
    expect([...storage.objects.keys()]).toEqual([expect.stringContaining(`/${order.id}/${photo.id}-`)]);
    clock.at = new Date('2026-12-13T09:30:00.000Z');
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    const preview = await module.acceptance.preview(ctx(), order.id);
    await module.acceptance.accept(ctx(), order.id, { signerName: 'Cliente SINTETICO', signaturePng: syntheticPng('traco-b3'), contentSha256: preview.contentSha256 });
    const signatureKey = [...storage.objects.keys()].find((key) => key.endsWith('.png'))!;
    const signatureId = /\/([0-9a-f-]{36})-[0-9a-f]{16}\.png$/u.exec(signatureKey)![1]!;
    expect(attachmentIdTimestamp(signatureId)).toBe(clock.at.getTime());
  });
});

describe('F5-B3: rotina limpeza-fotos-os', () => {
  it('apaga só o objeto sem anexo com mais de 24 h; mantém o novo, o com anexo e o de idade desconhecida; trilha sem nome de arquivo', async () => {
    const { module, ctx, open, storage } = fixture();
    const order = await open('chave-foto-b3-0002-sintetico');
    await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body: syntheticJpeg('com-anexo') });
    const attached = new Set(storage.objects.keys());
    const old = orphanKey(order.id, new Date(NOW.getTime() - 25 * HOUR));
    const young = orphanKey(order.id, new Date(NOW.getTime() - 23 * HOUR));
    const unknownAge = orphanKey(order.id, NOW, randomUUID());
    const notOurs = `${serviceOrderPrefix(SCOPE, order.id)}fora-do-formato.jpg`;
    for (const key of [old, young, unknownAge, notOurs]) await storage.putObject({ key, body: Buffer.from('x'), contentType: 'image/jpeg' });
    // A OS do anexo é antiga (envio de ontem): o anexo vivo nunca é apagado, mesmo com mais de 24 h.
    const events: AuditEvent[] = [];
    const source: OrphanPhotoSource = {
      candidateOrders: async () => [order.id],
      attachedObjectKeys: async (_scope, keys) => new Set(keys.filter((key) => attached.has(key))),
    };
    const report = await cleanupOrphanPhotos(runtimeOf(storage, source, events), SCOPE, NOW);
    expect(report).toMatchObject({ orders: 1, listed: 5, young: 1, unknownAge: 2, attached: 1, deleted: 1, failed: 0, truncated: false });
    expect(storage.deleted).toEqual([old]);
    expect([...storage.objects.keys()].sort()).toEqual([...attached, young, unknownAge, notOurs].sort());
    // FIX-F5-O3 (B6): a trilha de intenção vem ANTES de apagar; a de apagado, depois.
    expect(events).toEqual([
      expect.objectContaining({ action: 'service_orders.photo.orphan_removal_started', resource: 'service_orders', recordId: order.id }),
      expect.objectContaining({ action: 'service_orders.photo.orphan_removed', resource: 'service_orders', recordId: order.id }),
    ]);
    expect(JSON.stringify(events)).not.toContain('.jpg');
    expect(events[0]!.after).toMatchObject({ uploadedAt: new Date(NOW.getTime() - 25 * HOUR).toISOString() });
    // Segunda rodada: nada mais a apagar.
    expect((await cleanupOrphanPhotos(runtimeOf(storage, source, events), SCOPE, NOW)).deleted).toBe(0);
  });

  it('só olha o prefixo da própria OS e da própria empresa (objeto de outra empresa nunca entra)', async () => {
    const storage = new MemoryServiceOrderStorage();
    const orderId = randomUUID();
    const otherCompany = `service-orders/${SCOPE.tenantId}/outra-empresa/${orderId}/${serviceOrderAttachmentId('2026-12-01T00:00:00.000Z')}-0123456789abcdef.jpg`;
    await storage.putObject({ key: otherCompany, body: Buffer.from('x'), contentType: 'image/jpeg' });
    const events: AuditEvent[] = [];
    const report = await cleanupOrphanPhotos(runtimeOf(storage, { candidateOrders: async () => [orderId], attachedObjectKeys: async () => new Set() }, events), SCOPE, NOW);
    expect(report).toMatchObject({ listed: 0, deleted: 0 });
    expect(storage.objects.has(otherCompany)).toBe(true);
    expect(() => serviceOrderPrefix({ tenantId: 'a/b', companyId: 'c' }, orderId)).toThrow();
  });

  it('erro ao listar uma OS, ao ler os anexos ou ao apagar um objeto não para os outros; a rotina termina degradada', async () => {
    const storage = new MemoryServiceOrderStorage();
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
    const at = new Date(NOW.getTime() - 48 * HOUR);
    const keys = [orphanKey(first, at), orphanKey(second, at), orphanKey(third, at), orphanKey(third, at)];
    for (const key of keys) await storage.putObject({ key, body: Buffer.from('x'), contentType: 'image/jpeg' });
    const events: AuditEvent[] = [];
    const runtime = runtimeOf(storage, { candidateOrders: async () => [first, second, third], attachedObjectKeys: async () => new Set() }, events);
    const listObjects = runtime.storage.listObjects;
    runtime.storage.listObjects = async (input) => {
      if (input.prefix.includes(first)) throw Object.assign(new Error('lista SINTETICA caiu'), { code: 'STORAGE_UNAVAILABLE' });
      return listObjects(input);
    };
    const deleteObject = runtime.storage.deleteObject;
    runtime.storage.deleteObject = async (key) => {
      if (key === keys[2]) throw new Error('apagar SINTETICO caiu');
      return deleteObject(key);
    };
    const report = await cleanupOrphanPhotos(runtime, SCOPE, NOW);
    expect(report).toMatchObject({ orders: 3, deleted: 2, failed: 2 });
    expect(report.codes.sort()).toEqual(['SERVICE_ORDER_PHOTO_CLEANUP_DELETE_FAILED', 'STORAGE_UNAVAILABLE']);
    expect(storage.objects.has(keys[1]!)).toBe(false);
    expect(storage.objects.has(keys[0]!)).toBe(true);
    const job = createOrphanPhotosJob(() => runtime);
    await expect(job.run(context())).rejects.toBeInstanceOf(FinanceJobDegradedError);
    await expect(job.run(context())).rejects.toMatchObject({ code: 'SERVICE_ORDER_PHOTO_CLEANUP_PARTIAL' });
  });

  it('mais OS que o teto: confere até o teto e termina degradada; sem nada a fazer termina sem erro', async () => {
    const storage = new MemoryServiceOrderStorage();
    const events: AuditEvent[] = [];
    const orders = [randomUUID(), randomUUID(), randomUUID()];
    const runtime = runtimeOf(storage, { candidateOrders: async (_scope, input) => orders.slice(0, input.limit), attachedObjectKeys: async () => new Set() }, events);
    await expect(createOrphanPhotosJob(() => runtime, { maxOrders: 2 }).run(context())).rejects.toMatchObject({ code: 'SERVICE_ORDER_PHOTO_CLEANUP_PARTIAL' });
    expect(await createOrphanPhotosJob(() => runtime).run(context())).toEqual({ processed: 0, failed: 0 });
    expect(createOrphanPhotosJob(() => null).name).toBe(ORPHAN_PHOTOS_JOB);
  });

  it('FIX-F5-O3 (B6): cursor entre rodadas — cada dia começa de outro ponto da lista e dá a volta; não são sempre as mesmas OS', async () => {
    const storage = new MemoryServiceOrderStorage();
    const ids = Array.from({ length: 6 }, (_, index) => `0000000${index}-0000-4000-8000-000000000000`);
    const calls: Array<{ afterId?: string | null; upToId?: string | null; limit: number }> = [];
    const source: OrphanPhotoSource = {
      candidateOrders: async (_scope, input) => {
        calls.push({ afterId: input.afterId ?? null, upToId: input.upToId ?? null, limit: input.limit });
        return ids.filter((id) => (!input.afterId || id > input.afterId) && (!input.upToId || id <= input.upToId)).slice(0, input.limit);
      },
      attachedObjectKeys: async () => new Set(),
    };
    const seen = new Set<string>();
    const listed: string[][] = [];
    const runtime = runtimeOf(storage, source, []);
    runtime.storage.listObjects = async ({ prefix }) => {
      listed.at(-1)!.push(prefix.split('/').at(-2)!);
      return [];
    };
    for (const startAfter of [ids[2]!, ids[4]!, ids[0]!]) {
      listed.push([]);
      const report = await cleanupOrphanPhotos(runtime, SCOPE, NOW, { maxOrders: 2, startAfter });
      expect(report).toMatchObject({ orders: 2, truncated: true, startAfter });
      for (const id of listed.at(-1)!) seen.add(id);
    }
    // Começa DEPOIS do ponto e dá a volta: [3,4], [5,0], [1,2].
    expect(listed).toEqual([[ids[3], ids[4]], [ids[5], ids[0]], [ids[1], ids[2]]]);
    expect([...seen].sort()).toEqual(ids);
    expect(calls[0]).toEqual({ afterId: ids[2], upToId: null, limit: 3 });
    // O ponto do dia é determinístico e muda de um dia para o outro.
    expect(orphanPhotosStartAfter(SCOPE, NOW)).toBe(orphanPhotosStartAfter(SCOPE, new Date(NOW.getTime() + HOUR)));
    expect(orphanPhotosStartAfter(SCOPE, NOW)).not.toBe(orphanPhotosStartAfter(SCOPE, new Date(NOW.getTime() + 24 * HOUR)));
    // A mensagem de teto diz a verdade (as demais entram nas PRÓXIMAS rodadas, que começam de outro ponto).
    const job = createOrphanPhotosJob(() => runtime, { maxOrders: 2 });
    await expect(job.run(context())).rejects.toMatchObject({ code: 'SERVICE_ORDER_PHOTO_CLEANUP_PARTIAL', message: expect.stringMatching(/próximas rodadas/u) });
  });

  it('FIX-F5-O3 (B6): sem a trilha de intenção o arquivo NÃO é apagado (a próxima rodada tenta de novo)', async () => {
    const storage = new MemoryServiceOrderStorage();
    const orderId = randomUUID();
    const key = orphanKey(orderId, new Date(NOW.getTime() - 30 * HOUR));
    await storage.putObject({ key, body: Buffer.from('x'), contentType: 'image/jpeg' });
    const runtime = runtimeOf(storage, { candidateOrders: async () => [orderId], attachedObjectKeys: async () => new Set() }, []);
    runtime.audit = async (_scope, event) => {
      if (event.action === 'service_orders.photo.orphan_removal_started') throw Object.assign(new Error('trilha SINTETICA caiu'), { code: 'AUDIT_WRITE_FAILED' });
    };
    const report = await cleanupOrphanPhotos(runtime, SCOPE, NOW);
    expect(report).toMatchObject({ deleted: 0, failed: 1 });
    expect(report.codes).toEqual(['AUDIT_WRITE_FAILED']);
    expect(storage.objects.has(key)).toBe(true);
  });

  it('FIX-F5-O3 (B6): listagem de 1.000 arquivos de uma OS conta como truncada — confere os que vieram e degrada', async () => {
    const storage = new MemoryServiceOrderStorage();
    const orderId = randomUUID();
    const runtime = runtimeOf(storage, { candidateOrders: async () => [orderId], attachedObjectKeys: async () => new Set() }, []);
    const prefix = serviceOrderPrefix(SCOPE, orderId);
    runtime.storage.listObjects = async () => Array.from({ length: ORPHAN_PHOTOS_LIST_LIMIT }, (_, index) => `${prefix}fora-do-formato-${index}.jpg`);
    const report = await cleanupOrphanPhotos(runtime, SCOPE, NOW);
    expect(report).toMatchObject({ orders: 1, listTruncated: 1, listed: ORPHAN_PHOTOS_LIST_LIMIT, unknownAge: ORPHAN_PHOTOS_LIST_LIMIT });
    await expect(createOrphanPhotosJob(() => runtime).run(context())).rejects.toMatchObject({
      code: 'SERVICE_ORDER_PHOTO_CLEANUP_PARTIAL', message: expect.stringMatching(/1000 arquivos ou mais/u),
    });
  });
});

function context(): FinanceJobContext {
  return {
    now: NOW, scope: SCOPE, timeZone: 'America/Sao_Paulo', today: '2026-12-14',
    database,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined }, checkpoint: async () => undefined,
  };
}
