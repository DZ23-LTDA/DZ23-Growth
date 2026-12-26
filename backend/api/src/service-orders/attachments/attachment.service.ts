/**
 * F5-E1: fotos da OS pelo armazenamento do DZ23 (o mesmo `StorageService` da F0 que guarda os documentos), em
 * `service-orders/<inquilino>/<empresa>/<OS>/<anexo>-<sha256[0..16]>.<ext>`, com SHA-256 e classe de guarda
 * `ordem_servico`. Até 10 MiB, JPEG/PNG/WebP conferido pelo conteúdo. Sem nome de arquivo guardado nem na trilha.
 *
 * Preparar fora, conferir dentro: confere o arquivo e a OS (leitura) → grava o objeto → na transação trava a OS (T1),
 * confere de novo e grava a linha, o evento e a trilha; se a transação falhar, o objeto é apagado. A mesma foto (mesmo
 * SHA-256) na mesma OS é a mesma (replay, sem objeto novo).
 *
 * Guarda: a foto está sob guarda quando a OS saiu da edição (aguardando aceite em diante) ou já tem aceite — apagar → 409
 * DOCUMENT_UNDER_LEGAL_RETENTION (o banco recusa também). Antes disso, apagar marca a remoção e apaga o objeto depois do
 * COMMIT (o objeto não faz parte de nenhum aceite).
 *
 * FIX-PEND-88: 5 anos depois do fechamento da OS a rotina `expurgo-midia-os` apaga o arquivo e o caminho (`objectKey` nulo); o link
 * de download desse anexo devolve 404, como o inexistente.
 */
import { createHash } from 'node:crypto';

import { buildContentDisposition } from '../../storage/index.js';
import { serviceOrderAttachmentId } from './attachment-id.js';
import { DEFAULT_DOWNLOAD_TTL_SECONDS, MAX_DOWNLOAD_TTL_SECONDS, MAX_PHOTOS_PER_ORDER } from '../service-order.types.js';
import { ServiceOrderError } from '../service-order.errors.js';
import { isEditableStatus } from '../orders/order-state.js';
import { photoView } from '../orders/order.service.js';
import { assertPhoto, extensionOf } from './image-content.js';

import type { AttachmentRow, OrderRow } from '../orders/order.repository.js';
import type { ServiceOrderCore } from '../orders/order.service.js';
import type { PhotoInput, ServiceOrderAttachmentKind, ServiceOrderContext, ServiceOrderPhoto, ServiceOrderPhotoMimeType, ServiceOrderScope } from '../service-order.types.js';

const SEGMENT = /^[A-Za-z0-9_-]{1,80}$/u;

export function serviceOrderObjectKey(scope: ServiceOrderScope, orderId: string, attachmentId: string, sha256: string, mimeType: ServiceOrderPhotoMimeType): string {
  if (!SEGMENT.test(scope.tenantId) || !SEGMENT.test(scope.companyId) || !SEGMENT.test(orderId) || !SEGMENT.test(attachmentId)) {
    throw new ServiceOrderError('SERVICE_ORDER_STORAGE_UNAVAILABLE', { reason: 'escopo' });
  }
  return `service-orders/${scope.tenantId}/${scope.companyId}/${orderId}/${attachmentId}-${sha256.slice(0, 16)}.${extensionOf(mimeType)}`;
}

export class ServiceOrderAttachmentService<Tx> {
  constructor(private readonly core: ServiceOrderCore<Tx>) {}

  private get repository() {
    return this.core.repository;
  }

  /** Grava o objeto (fora da transação); falha do armazenamento → 503 sem nada gravado. */
  async storeObject(objectKey: string, body: Uint8Array, contentType: string): Promise<void> {
    try {
      await this.core.deps.storage.putObject({ key: objectKey, body: Buffer.from(body), contentType });
    } catch {
      throw new ServiceOrderError('SERVICE_ORDER_STORAGE_UNAVAILABLE');
    }
  }

  /** Insere o anexo na transação de quem chama (a OS já travada). */
  async insertInTransaction(tx: Tx, ctx: ServiceOrderContext, order: OrderRow, attachment: { id: string; kind: ServiceOrderAttachmentKind; mimeType: ServiceOrderPhotoMimeType; sha256: string; sizeBytes: number; objectKey: string }): Promise<AttachmentRow> {
    const row: AttachmentRow = { ...attachment, orderId: order.id, createdBy: ctx.actorId, createdAt: this.core.now(), removedAt: null, removedBy: null };
    await this.repository.insertAttachment(tx, ctx, row);
    return row;
  }

  /** Inclui uma foto (service_orders: editar), só até a execução. */
  async addPhoto(ctx: ServiceOrderContext, orderId: string, input: PhotoInput): Promise<{ photo: ServiceOrderPhoto; replayed: boolean }> {
    const mimeType = assertPhoto(input);
    const sha256 = createHash('sha256').update(input.body).digest('hex');
    const check = async (tx: Tx, lock: boolean) => {
      const order = await this.core.loadVisible(tx, ctx, orderId, lock);
      if (!isEditableStatus(order.status)) throw new ServiceOrderError('SERVICE_ORDER_NOT_EDITABLE', { status: order.status });
      const existing = await this.repository.findLiveAttachmentBySha(tx, ctx, order.id, 'foto', sha256);
      if (!existing && (await this.repository.listLiveAttachments(tx, ctx, order.id, 'foto')).length >= MAX_PHOTOS_PER_ORDER) {
        throw new ServiceOrderError('SERVICE_ORDER_PHOTO_LIMIT', { max: MAX_PHOTOS_PER_ORDER });
      }
      return { order, existing };
    };
    const first = await this.core.transaction(ctx, (tx) => check(tx, false));
    if (first.existing) return { photo: photoView(first.existing), replayed: true };

    // F5-B3: id ordenado pelo tempo (no nome do objeto): a rotina `limpeza-fotos-os` sabe a idade de um objeto sem anexo.
    const attachmentId = serviceOrderAttachmentId(this.core.now());
    const objectKey = serviceOrderObjectKey(ctx, first.order.id, attachmentId, sha256, mimeType);
    await this.storeObject(objectKey, input.body, mimeType);
    let result: { photo: ServiceOrderPhoto; replayed: boolean };
    try {
      result = await this.core.transaction(ctx, async (tx) => {
        const { order, existing } = await check(tx, true);
        if (existing) return { photo: photoView(existing), replayed: true };
        const row = await this.insertInTransaction(tx, ctx, order, { id: attachmentId, kind: 'foto', mimeType, sha256, sizeBytes: input.body.byteLength, objectKey });
        const updated = await this.core.bumpVersion(tx, ctx, order);
        await this.core.recordEvent(tx, ctx, order.id, ctx.actorId, { kind: 'foto_incluida', at: row.createdAt });
        await this.core.audit(tx, ctx, 'service_orders.photo_added', order.id, `Foto incluída na ordem de serviço ${order.number}.`, {
          attachmentId: row.id, mimeType, sha256, sizeBytes: row.sizeBytes, version: updated.version,
        });
        return { photo: photoView(row), replayed: false };
      });
    } catch (error) {
      await this.core.discardObject(objectKey, { orderId: first.order.id, attachmentId });
      throw error;
    }
    if (result.replayed) await this.core.discardObject(objectKey, { orderId: first.order.id, attachmentId });
    return result;
  }

  /** Apaga uma foto que ainda não está sob guarda (service_orders: editar). */
  async removePhoto(ctx: ServiceOrderContext, orderId: string, attachmentId: string): Promise<ServiceOrderPhoto> {
    const outcome = await this.core.transaction(ctx, async (tx) => {
      const order = await this.core.loadVisible(tx, ctx, orderId, true);
      const attachment = await this.repository.findAttachment(tx, ctx, order.id, attachmentId);
      if (!attachment || attachment.kind !== 'foto') throw new ServiceOrderError('SERVICE_ORDER_ATTACHMENT_NOT_FOUND');
      if (attachment.removedAt !== null) return { photo: attachment, discard: null };
      const accepted = (await this.repository.listAcceptances(tx, ctx, [order.id])).length > 0;
      if (!isEditableStatus(order.status) || accepted) {
        throw new ServiceOrderError('DOCUMENT_UNDER_LEGAL_RETENTION', { retentionClass: 'ordem_servico', status: order.status });
      }
      await this.core.deps.backend.assertNoLegalHold?.(tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }, { partyIds: [order.customerPartyId] });
      const at = this.core.now();
      if (!(await this.repository.markAttachmentRemoved(tx, ctx, attachment.id, ctx.actorId, at))) throw new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE');
      const updated = await this.core.bumpVersion(tx, ctx, order);
      await this.core.recordEvent(tx, ctx, order.id, ctx.actorId, { kind: 'foto_removida', at });
      await this.core.audit(tx, ctx, 'service_orders.photo_removed', order.id, `Foto apagada da ordem de serviço ${order.number}.`, {
        attachmentId: attachment.id, sha256: attachment.sha256, version: updated.version,
      });
      return { photo: { ...attachment, removedAt: at, removedBy: ctx.actorId }, discard: attachment.objectKey };
    });
    if (outcome.discard !== null) await this.core.discardObject(outcome.discard, { orderId, attachmentId });
    return photoView(outcome.photo);
  }

  /** Link curto para baixar a foto ou o traço do aceite (service_orders: ver). */
  async downloadUrl(ctx: ServiceOrderContext, orderId: string, attachmentId: string, ttlSeconds = DEFAULT_DOWNLOAD_TTL_SECONDS): Promise<{ attachment: ServiceOrderPhoto; url: string; expiresInSeconds: number }> {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_DOWNLOAD_TTL_SECONDS) {
      throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'ttlSeconds' }, `Prazo do link fora das regras: use de 1 a ${MAX_DOWNLOAD_TTL_SECONDS} segundos.`);
    }
    const attachment = await this.core.transaction(ctx, async (tx) => {
      const order = await this.core.loadVisible(tx, ctx, orderId, false);
      const row = await this.repository.findAttachment(tx, ctx, order.id, attachmentId);
      // FIX-PEND-88: arquivo apagado ao fim da guarda (sem caminho) → 404, igual ao inexistente.
      if (!row || row.removedAt !== null || row.objectKey === null) throw new ServiceOrderError('SERVICE_ORDER_ATTACHMENT_NOT_FOUND');
      return { ...row, objectKey: row.objectKey };
    });
    let url: string;
    try {
      url = await this.core.deps.storage.createSignedDownloadUrl({
        key: attachment.objectKey, ttlSeconds, contentType: attachment.mimeType,
        contentDisposition: buildContentDisposition(`${attachment.kind}-${attachment.id}.${extensionOf(attachment.mimeType)}`, 'inline'),
      });
    } catch {
      throw new ServiceOrderError('SERVICE_ORDER_STORAGE_UNAVAILABLE');
    }
    return { attachment: photoView(attachment), url, expiresInSeconds: ttlSeconds };
  }
}
