/**
 * F5-E1: aceite do cliente (decisão 15 do plano; assinatura eletrônica avançada é da F10, DEC-62, PEND-85).
 *
 * `preview`: o resumo (conteúdo canônico) e o SHA-256 que a tela mostra e manda de volta.
 * `accept` (service_orders: editar): só em aguardando_aceite; o servidor recalcula o hash DENTRO da transação (OS travada,
 * T1) e compara com o enviado — mudou → 409 SERVICE_ORDER_CONTENT_CHANGED; grava o traço (PNG até 512 KiB) como anexo
 * `assinatura` (ou o aceite por nome digitado, sem imagem), o aceite (só-inserção, um por OS) e conclui a OS. Mesmo
 * aceite repetido (hash, nome, documento E traço iguais) = replay; qualquer diferença → 409 SERVICE_ORDER_ALREADY_ACCEPTED
 * (FIX-F5-O1). Com chave de repetição, a chave manda: mesma chave e outro aceite → 409 SERVICE_ORDER_IDEMPOTENCY_CONFLICT.
 * Documento de quem assina: CPF ou CNPJ com dígito verificador (`normalizePersonDocument`).
 * `anonymizeCustomer`: LGPD do titular — troca nome e documento do aceite pelo rótulo e apaga o documento, sem apagar a
 * OS e sem mudar o hash (o hash não cobre quem assina). Porta para o anonimizador de pessoas (junção da F2-H3/F3-H1).
 * Nome e documento de quem assina NUNCA vão para a trilha nem para o log.
 */
import { createHash, randomUUID } from 'node:crypto';

import { normalizePersonDocument } from '../../../../shared/src/person-document.js';
import { ANONYMIZED_SIGNER_NAME } from '../service-order.types.js';
import { ServiceOrderError } from '../service-order.errors.js';
import { assertServiceOrderTransition } from '../orders/order-state.js';
import { fingerprintText } from '../orders/order.service.js';
import { assertSignaturePng } from '../attachments/image-content.js';
import { serviceOrderObjectKey } from '../attachments/attachment.service.js';
import { serviceOrderAttachmentId } from '../attachments/attachment-id.js';
import { canonicalServiceOrderJson, serviceOrderContentSha256 } from './content-hash.js';

import type { AcceptanceRow, OrderRow } from '../orders/order.repository.js';
import type { ServiceOrderCore, ServiceOrderService } from '../orders/order.service.js';
import type { ServiceOrderAttachmentService } from '../attachments/attachment.service.js';
import type { AcceptanceInput, AcceptancePreview, ServiceOrderContext, ServiceOrderResult } from '../service-order.types.js';

const SHA256 = /^[0-9a-f]{64}$/u;
const DOCUMENT = /^(?:\d{11}|[0-9A-Z]{12}\d{2})$/u;

export class ServiceOrderAcceptanceService<Tx> {
  constructor(
    private readonly core: ServiceOrderCore<Tx>,
    private readonly orders: ServiceOrderService<Tx>,
    private readonly attachments: ServiceOrderAttachmentService<Tx>,
  ) {}

  private get repository() {
    return this.core.repository;
  }

  async preview(ctx: ServiceOrderContext, orderId: string): Promise<AcceptancePreview> {
    return this.core.transaction(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, false);
      const content = await this.core.content(tx, ctx, row);
      return { orderId: row.id, version: row.version, content, contentSha256: serviceOrderContentSha256(content) };
    });
  }

  async accept(ctx: ServiceOrderContext, orderId: string, input: AcceptanceInput): Promise<ServiceOrderResult> {
    const signerName = typeof input?.signerName === 'string' ? input.signerName.trim() : '';
    if (signerName.length < 2 || signerName.length > 200) throw new ServiceOrderError('SERVICE_ORDER_SIGNER_INVALID');
    const signerDocument = input.signerDocument === undefined || input.signerDocument === null || input.signerDocument === '' ? null : String(input.signerDocument).trim();
    // FIX-F5-O1: CPF ou CNPJ (também o alfanumérico) com dígito verificador, pelo validador compartilhado; sem máscara.
    if (signerDocument !== null && (!DOCUMENT.test(signerDocument) || normalizePersonDocument(signerDocument)?.value !== signerDocument)) {
      throw new ServiceOrderError('SERVICE_ORDER_SIGNER_INVALID');
    }
    if (typeof input.contentSha256 !== 'string' || !SHA256.test(input.contentSha256)) throw new ServiceOrderError('SERVICE_ORDER_CONTENT_HASH_INVALID');
    const signature = input.signaturePng === undefined ? null : assertSignaturePng(input.signaturePng);
    const signatureSha256 = signature ? createHash('sha256').update(signature).digest('hex') : null;
    const keyHash = input.idempotencyKey === undefined ? null : this.core.keyHash(input.idempotencyKey);
    // O aceite inteiro (o que a pessoa decidiu): replay só se TUDO for igual — hash, nome, documento e traço.
    const fingerprint = fingerprintText(canonicalServiceOrderJson({ contentSha256: input.contentSha256, signerName, signerDocument, signatureSha256 }));

    /** Confere (fora e de novo dentro): replay, estado e hash. `null` = pode aceitar. */
    const check = async (tx: Tx, lock: boolean): Promise<{ row: OrderRow; replay: ServiceOrderResult | null }> => {
      const row = await this.core.loadVisible(tx, ctx, orderId, lock);
      if (keyHash !== null) {
        const request = await this.repository.findRequest(tx, ctx, keyHash);
        if (request && this.core.matchesRequest(request, { operation: 'accept', orderId: row.id, actorId: ctx.actorId, fingerprint })) {
          return { row, replay: { order: await this.core.toOrder(tx, ctx, row), replayed: true } };
        }
      }
      const [existing] = await this.repository.listAcceptances(tx, ctx, [row.id]);
      if (existing) {
        if (await this.sameAcceptance(tx, ctx, existing, { contentSha256: input.contentSha256, signerName, signerDocument, signatureSha256 })) {
          return { row, replay: { order: await this.core.toOrder(tx, ctx, row), replayed: true } };
        }
        throw new ServiceOrderError('SERVICE_ORDER_ALREADY_ACCEPTED');
      }
      if (row.status !== 'aguardando_aceite') assertServiceOrderTransition(row.status, 'concluida');
      const current = serviceOrderContentSha256(await this.core.content(tx, ctx, row));
      if (current !== input.contentSha256) throw new ServiceOrderError('SERVICE_ORDER_CONTENT_CHANGED', { currentContentSha256: current });
      return { row, replay: null };
    };

    const first = await this.core.transaction(ctx, (tx) => check(tx, false));
    if (first.replay) return first.replay;

    // F5-B3: id ordenado pelo tempo (no nome do objeto): a rotina `limpeza-fotos-os` sabe a idade de um traço sem anexo.
    const attachmentId = signature ? serviceOrderAttachmentId(this.core.now()) : null;
    const sha256 = signatureSha256;
    const objectKey = signature && attachmentId && sha256 ? serviceOrderObjectKey(ctx, first.row.id, attachmentId, sha256, 'image/png') : null;
    if (signature && objectKey) await this.attachments.storeObject(objectKey, signature, 'image/png');
    try {
      const result = await this.core.transaction(ctx, async (tx) => {
        const { row, replay } = await check(tx, true);
        if (replay) return replay;
        if (signature && attachmentId && sha256 && objectKey) {
          await this.attachments.insertInTransaction(tx, ctx, row, { id: attachmentId, kind: 'assinatura', mimeType: 'image/png', sha256, sizeBytes: signature.byteLength, objectKey });
        }
        const acceptance: AcceptanceRow = {
          id: randomUUID(), orderId: row.id, kind: signature ? 'assinatura' : 'nome_digitado', signerName, signerDocument, signedAt: this.core.now(),
          contentSha256: input.contentSha256, signatureAttachmentId: attachmentId, anonymizedAt: null, createdBy: ctx.actorId,
        };
        await this.repository.insertAcceptance(tx, ctx, acceptance);
        const updated = await this.orders.transitionInTransaction(tx, ctx, row, 'concluida', {
          hasAcceptance: true, auditAfter: { acceptanceId: acceptance.id, kind: acceptance.kind, contentSha256: acceptance.contentSha256 },
        });
        if (keyHash !== null) {
          await this.repository.insertRequest(tx, ctx, { keyHash, operation: 'accept', fingerprint, orderId: row.id, actorId: ctx.actorId, createdAt: acceptance.signedAt });
        }
        return { order: await this.core.toOrder(tx, ctx, updated), replayed: false };
      });
      if (result.replayed && objectKey) await this.core.discardObject(objectKey, { orderId: first.row.id, attachmentId: attachmentId ?? '' });
      return result;
    } catch (error) {
      if (objectKey) await this.core.discardObject(objectKey, { orderId: first.row.id, attachmentId: attachmentId ?? '' });
      // A mesma chave chegou duas vezes ao mesmo tempo: a outra gravou; esta confere de novo e cai no replay (ou no 409).
      if (this.core.isRequestConflict(error)) {
        return this.core.transaction(ctx, async (tx) => {
          const { replay } = await check(tx, false);
          if (replay) return replay;
          throw new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE');
        });
      }
      throw error;
    }
  }

  /** O aceite gravado é o MESMO pedido: hash, nome, documento e traço (o traço pelo SHA-256 do anexo). */
  private async sameAcceptance(tx: Tx, ctx: ServiceOrderContext, existing: AcceptanceRow, wanted: { contentSha256: string; signerName: string; signerDocument: string | null; signatureSha256: string | null }): Promise<boolean> {
    if (existing.contentSha256 !== wanted.contentSha256 || existing.signerName !== wanted.signerName || existing.signerDocument !== wanted.signerDocument) return false;
    if (existing.signatureAttachmentId === null) return wanted.signatureSha256 === null;
    if (wanted.signatureSha256 === null) return false;
    const stored = await this.repository.findAttachment(tx, ctx, existing.orderId, existing.signatureAttachmentId);
    return stored !== null && stored.kind === 'assinatura' && stored.sha256 === wanted.signatureSha256;
  }

  /** LGPD do titular (cliente da OS): anonimiza nome e documento de todos os aceites dele, sem apagar a OS. */
  async anonymizeCustomer(ctx: ServiceOrderContext, partyId: string): Promise<{ anonymized: number }> {
    return this.core.transaction(ctx, (tx) => this.anonymizeCustomerInTransaction(tx, ctx, partyId));
  }

  /**
   * Junção F5 onda 1: a mesma anonimização DENTRO da transação de quem chama (o pedido do titular da F2-H3/F3-H1 anonimiza
   * a pessoa e os aceites dela num só COMMIT, sem segunda conexão). Trava as OS do cliente (T1) e grava evento e trilha.
   */
  async anonymizeCustomerInTransaction(tx: Tx, ctx: ServiceOrderContext, partyId: string): Promise<{ anonymized: number }> {
    const orderIds = await this.repository.lockOrdersWithLiveAcceptance(tx, ctx, partyId);
    if (orderIds.length === 0) return { anonymized: 0 };
    const at = this.core.now();
    const anonymized = await this.repository.anonymizeAcceptances(tx, ctx, orderIds, ANONYMIZED_SIGNER_NAME, at);
    // FIX-PEND-88 (decisão da dona de 22/12/2026; CDC art. 27; LGPD art. 7º, VI e art. 16): aqui só nome e documento. O traço da
    // assinatura e as fotos destas OS ficam guardados por 5 anos depois do fechamento da OS e quem os apaga, no fim do prazo, é a rotina
    // `expurgo-midia-os` (objeto e referência); até lá a exportação do titular os lista.
    for (const orderId of orderIds) await this.core.recordEvent(tx, ctx, orderId, ctx.actorId, { kind: 'aceite_anonimizado', at });
    await ctx.audit({
      action: 'service_orders.acceptance_anonymized', resource: 'service_orders', recordId: partyId,
      summary: 'Aceites de ordem de serviço do titular anonimizados (LGPD).', after: { orderIds, anonymized },
    }, tx);
    return { anonymized };
  }
}
