import { describe, expect, it } from 'vitest';

import { MAX_PHOTO_BYTES, createServiceOrderModule, inMemoryServiceOrderBackend, ServiceOrderError } from '../api/src/service-orders/index.js';
import {
  MemoryServiceOrderStorage,
  serviceOrderContext,
  sha256Hex,
  syntheticJpeg,
  syntheticPdf,
  syntheticPng,
  syntheticWebp,
} from './helpers/service-order-sintetico.js';

import type { CapturedAudit } from './helpers/service-order-sintetico.js';

/*
 * F5-E1: fotos da OS pelo armazenamento do DZ23 (objeto em `service-orders/<inquilino>/<empresa>/<OS>/…`), até 10 MiB,
 * `image/jpeg | image/png | image/webp` conferido pelo CONTEÚDO (assinatura de bytes), SHA-256, classe de guarda
 * `ordem_servico`. Foto sob guarda (a OS saiu da edição ou já tem aceite) não se apaga → 409 DOCUMENT_UNDER_LEGAL_RETENTION.
 * Nenhum nome de arquivo nem dado pessoal na trilha.
 */
const SCOPE = { tenantId: 'tenant-e1', companyId: 'company-a' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';

function fixture() {
  const clock = { at: new Date('2026-12-13T12:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const backend = inMemoryServiceOrderBackend();
  backend.repository.addParty(SCOPE, CUSTOMER);
  // FIX-F5-O1: técnico precisa ser membro ativo da empresa.
  backend.repository.addMember(SCOPE, 'tecnico-1');
  const storage = new MemoryServiceOrderStorage();
  const module = createServiceOrderModule({ backend, storage, clock });
  const audits: CapturedAudit[] = [];
  const ctx = (actor = 'dono-1', ownOnly = false) => serviceOrderContext(SCOPE, actor, { ownOnly, audits });
  const open = async (key: string) => (await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Tela quebrada SINTETICO', technicianMemberId: 'tecnico-1' }, key)).order;
  return { clock, storage, module, audits, ctx, open };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof ServiceOrderError ? error.code : `inesperado:${(error as Error).message}`;
  }
  return 'SEM_ERRO';
}

describe('F5-E1: fotos da OS', () => {
  it('guarda JPEG, PNG e WebP com SHA-256, classe ordem_servico e objeto da própria OS; sobe a versão', async () => {
    const { module, ctx, open, storage } = fixture();
    const order = await open('chave-foto-0001-sintetico');
    const jpeg = syntheticJpeg();
    const first = await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', filename: 'painel.jpg', body: jpeg });
    await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/png', filename: 'etiqueta.png', body: syntheticPng() });
    await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/webp', body: syntheticWebp() });
    expect(first.replayed).toBe(false);
    expect(first.photo).toMatchObject({ kind: 'foto', mimeType: 'image/jpeg', sha256: sha256Hex(jpeg), sizeBytes: jpeg.byteLength, retentionClass: 'ordem_servico' });
    expect(first.photo).not.toHaveProperty('objectKey');
    expect([...storage.objects.keys()].every((key) => key.startsWith(`service-orders/${SCOPE.tenantId}/${SCOPE.companyId}/${order.id}/`))).toBe(true);
    const detail = await module.orders.get(ctx(), order.id);
    expect(detail.photos).toHaveLength(3);
    expect(detail.version).toBe(4);
  });

  it('foto com extensão .jpg mas conteúdo de PDF é recusada', async () => {
    const { module, ctx, open, storage } = fixture();
    const order = await open('chave-foto-0002-sintetico');
    expect(await codeOf(module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', filename: 'foto.jpg', body: syntheticPdf() }))).toBe('SERVICE_ORDER_PHOTO_INVALID');
    // Tipo declarado diferente do conteúdo (PNG declarado como JPEG) e extensão que não bate também são recusados.
    expect(await codeOf(module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', filename: 'foto.jpg', body: syntheticPng() }))).toBe('SERVICE_ORDER_PHOTO_INVALID');
    expect(await codeOf(module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/png', filename: 'foto.jpg', body: syntheticPng() }))).toBe('SERVICE_ORDER_PHOTO_INVALID');
    expect(await codeOf(module.attachments.addPhoto(ctx(), order.id, { mimeType: 'application/pdf', body: syntheticPdf() }))).toBe('SERVICE_ORDER_PHOTO_INVALID');
    expect(storage.objects.size).toBe(0);
  });

  it('foto acima de 10 MiB → 422 SERVICE_ORDER_PHOTO_TOO_LARGE, antes de gravar', async () => {
    const { module, ctx, open, storage } = fixture();
    const order = await open('chave-foto-0003-sintetico');
    const huge = new Uint8Array(MAX_PHOTO_BYTES + 1);
    huge.set(syntheticJpeg());
    expect(MAX_PHOTO_BYTES).toBe(10 * 1024 * 1024);
    expect(await codeOf(module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body: huge }))).toBe('SERVICE_ORDER_PHOTO_TOO_LARGE');
    expect(storage.objects.size).toBe(0);
  });

  it('a mesma foto duas vezes na mesma OS é a mesma (replayed), sem novo objeto', async () => {
    const { module, ctx, open, storage } = fixture();
    const order = await open('chave-foto-0004-sintetico');
    const body = syntheticJpeg('mesma');
    const first = await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body });
    const again = await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body });
    expect(again).toMatchObject({ replayed: true, photo: { id: first.photo.id } });
    expect(storage.objects.size).toBe(1);
  });

  it('foto da OS em edição sem aceite pode ser apagada (objeto removido); a trilha não leva nome de arquivo', async () => {
    const { module, ctx, open, storage, audits } = fixture();
    const order = await open('chave-foto-0005-sintetico');
    const { photo } = await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', filename: 'cpf-do-cliente-SINTETICO.jpg', body: syntheticJpeg() });
    const removed = await module.attachments.removePhoto(ctx(), order.id, photo.id);
    expect(removed.removedAt).not.toBeNull();
    expect((await module.orders.get(ctx(), order.id)).photos).toEqual([]);
    expect(storage.objects.size).toBe(0);
    expect(storage.deleted).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain('cpf-do-cliente');
    expect(audits.map((entry) => entry.event.action)).toEqual(expect.arrayContaining(['service_orders.photo_added', 'service_orders.photo_removed']));
  });

  it('foto sob guarda não pode ser apagada', async () => {
    const { module, ctx, open, storage } = fixture();
    const order = await open('chave-foto-0006-sintetico');
    const { photo } = await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/png', body: syntheticPng('guarda') });
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    const failure = await module.attachments.removePhoto(ctx(), order.id, photo.id).catch((error: ServiceOrderError) => error);
    expect(failure).toMatchObject({ code: 'DOCUMENT_UNDER_LEGAL_RETENTION', statusCode: 409 });
    expect((failure as Error).message).toMatch(/guarda/u);
    expect(storage.objects.size).toBe(1);
    expect(storage.deleted).toEqual([]);
    // Nem a OS em aguardando_aceite recebe foto nova (o conteúdo do aceite está congelado).
    expect(await codeOf(module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body: syntheticJpeg('nova') }))).toBe('SERVICE_ORDER_NOT_EDITABLE');
  });

  it('download por URL assinada curta; foto de OS alheia ("só os seus") → 404', async () => {
    const { module, ctx, open } = fixture();
    const order = await open('chave-foto-0007-sintetico');
    const { photo } = await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body: syntheticJpeg() });
    const link = await module.attachments.downloadUrl(ctx('tecnico-1', true), order.id, photo.id);
    expect(link).toMatchObject({ expiresInSeconds: 300, attachment: { id: photo.id } });
    expect(link.url).toMatch(/^https:\/\/armazenamento\.sintetico\//u);
    expect(await codeOf(module.attachments.downloadUrl(ctx('tecnico-2', true), order.id, photo.id))).toBe('SERVICE_ORDER_NOT_FOUND');
    expect(await codeOf(module.attachments.addPhoto(ctx('tecnico-2', true), order.id, { mimeType: 'image/jpeg', body: syntheticJpeg('x') }))).toBe('SERVICE_ORDER_NOT_FOUND');
    expect(await codeOf(module.attachments.downloadUrl(ctx(), order.id, '44444444-4444-4444-8444-444444444444'))).toBe('SERVICE_ORDER_ATTACHMENT_NOT_FOUND');
  });

  it('armazenamento fora do ar → 503 SERVICE_ORDER_STORAGE_UNAVAILABLE e nada gravado', async () => {
    const { module, ctx, open, storage } = fixture();
    const order = await open('chave-foto-0008-sintetico');
    storage.failPut = true;
    expect(await codeOf(module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body: syntheticJpeg() }))).toBe('SERVICE_ORDER_STORAGE_UNAVAILABLE');
    expect((await module.orders.get(ctx(), order.id)).photos).toEqual([]);
  });
});
