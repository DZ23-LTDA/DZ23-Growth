import { describe, expect, it } from 'vitest';

import { approvalDecision } from '../api/src/purchases/approvals/approval.service.js';
import { purchaseOrderPreviewHash } from '../api/src/purchases/orders/order.service.js';
import { PurchaseError } from '../api/src/purchases/purchases.errors.js';
import { APPROVER, BUYER, BUYER_APPROVER, newKey, planOrderInput, purchaseFixture } from './helpers/purchase-fixtures.js';

import type { ApprovalRule } from '../api/src/purchases/purchases.types.js';

/*
 * F5-C1: alçada de aprovação (decisão 17; PEND-84) e confirmação vinculada ao previewHash (regra 6, REQ-F5-112).
 * Sem alçada, quem tem purchases.approve aprova (inclusive o próprio pedido). Com alçada, a partir do valor, quem criou
 * não aprova. Toda aprovação é de uma pessoa, com a prévia: enviar nunca aprova sozinho.
 */
async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof PurchaseError) return error.code;
    const code = (error as { code?: unknown } | undefined)?.code;
    return typeof code === 'string' ? code : `inesperado:${String(error)}`;
  }
}

const rule = (over: Partial<ApprovalRule> = {}): ApprovalRule => ({ id: 'r', minTotalCents: 5000, requireDifferentApprover: true, active: true, version: 1,
  updatedAt: '2027-03-10T12:00:00.000Z', updatedBy: 'dona', ...over });

describe('F5-C1: decisão da alçada', () => {
  it('sem regra ou regra inativa: o criador pode aprovar; com regra, a partir do valor (inclusive) exige outra pessoa', () => {
    expect(approvalDecision(null, { totalCents: 1_000_000, createdBy: 'a' }, 'a')).toEqual({ differentApproverRequired: false, allowed: true });
    expect(approvalDecision(rule({ active: false }), { totalCents: 1_000_000, createdBy: 'a' }, 'a')).toEqual({ differentApproverRequired: false, allowed: true });
    expect(approvalDecision(rule(), { totalCents: 4999, createdBy: 'a' }, 'a')).toEqual({ differentApproverRequired: false, allowed: true });
    expect(approvalDecision(rule(), { totalCents: 5000, createdBy: 'a' }, 'a')).toEqual({ differentApproverRequired: true, allowed: false });
    expect(approvalDecision(rule(), { totalCents: 5000, createdBy: 'a' }, 'b')).toEqual({ differentApproverRequired: true, allowed: true });
    expect(approvalDecision(rule({ requireDifferentApprover: false }), { totalCents: 5000, createdBy: 'a' }, 'a')).toEqual({ differentApproverRequired: false, allowed: true });
  });
});

describe('F5-C1: aprovação do pedido', () => {
  it('comprador cria e envia; acima da alçada fica aguardando aprovação', async () => {
    const fx = purchaseFixture();
    await fx.rules.save(fx.ctx('dona'), { minTotalCents: 5000, requireDifferentApprover: true, active: true, expectedVersion: 0 });
    const buyer = fx.ctx('comprador-1', BUYER);
    const { order } = await fx.orders.create(buyer, planOrderInput(), newKey());
    const sent = await fx.orders.submit(buyer, order.id);
    expect(sent).toMatchObject({ status: 'aguardando_aprovacao', approvalRequired: true, differentApproverRequired: true, submittedBy: 'comprador-1', version: 2 });
    // Abaixo da alçada também espera a aprovação (regra 6: nenhuma aprovação automática), sem exigir outra pessoa.
    const small = await fx.orders.create(buyer, planOrderInput({ freightCents: 0, lines: [{ productId: planOrderInput().lines[0]!.productId, qtyMilli: 1000, unitPriceCents: 100 }] }), newKey());
    expect(await fx.orders.submit(buyer, small.order.id)).toMatchObject({ status: 'aguardando_aprovacao', approvalRequired: true, differentApproverRequired: false });
    expect((await fx.orders.timeline(buyer, order.id)).map((event) => event.kind)).toEqual(['criado', 'enviado']);
    expect(await codeOf(fx.orders.submit(buyer, order.id))).toBe('PURCHASE_ORDER_STATUS_INVALID');
  });

  it('criador não aprova o próprio pedido acima da alçada → 403', async () => {
    const fx = purchaseFixture();
    await fx.rules.save(fx.ctx('dona'), { minTotalCents: 5000, requireDifferentApprover: true, active: true, expectedVersion: 0 });
    const manager = fx.ctx('gerente-1', BUYER_APPROVER);
    const { order } = await fx.orders.create(manager, planOrderInput(), newKey());
    await fx.orders.submit(manager, order.id);
    const preview = await fx.orders.preview(manager, order.id);
    expect(preview).toMatchObject({ differentApproverRequired: true, canApprove: false, approvalRule: { minTotalCents: 5000 } });
    expect(await codeOf(fx.orders.approve(manager, order.id, { previewHash: preview.previewHash, idempotencyKey: newKey('aprovacao') })))
      .toBe('PURCHASE_SELF_APPROVAL_FORBIDDEN');
    const other = fx.ctx('aprovador-1', APPROVER);
    expect((await fx.orders.preview(other, order.id)).canApprove).toBe(true);
    const approved = await fx.orders.approve(other, order.id, { previewHash: preview.previewHash, idempotencyKey: newKey('aprovacao') });
    expect(approved.order).toMatchObject({ status: 'aprovado', approvedBy: 'aprovador-1', version: 3 });
    expect(approved.order.approvedAt).toBe('2027-03-10T12:00:00.000Z');
  });

  it('sem alçada, quem tem approve aprova direto', async () => {
    const fx = purchaseFixture();
    const manager = fx.ctx('gerente-1', BUYER_APPROVER);
    const { order } = await fx.orders.create(manager, planOrderInput(), newKey());
    const sent = await fx.orders.submit(manager, order.id);
    expect(sent.differentApproverRequired).toBe(false);
    const preview = await fx.orders.preview(manager, order.id);
    expect([preview.approvalRule, preview.canApprove]).toEqual([null, true]);
    const approved = await fx.orders.approve(manager, order.id, { previewHash: preview.previewHash, idempotencyKey: newKey('aprovacao') });
    expect(approved.order).toMatchObject({ status: 'aprovado', approvedBy: 'gerente-1' });
    expect((await fx.orders.timeline(manager, order.id)).map((event) => event.kind)).toEqual(['criado', 'enviado', 'aprovado']);
    expect(fx.events.filter((event) => event.action === 'purchases.order.approve')).toHaveLength(1);
  });

  it('preview velho → 409 PURCHASE_ORDER_PREVIEW_STALE', async () => {
    const fx = purchaseFixture();
    const manager = fx.ctx('gerente-1', BUYER_APPROVER);
    const { order } = await fx.orders.create(manager, planOrderInput(), newKey());
    await fx.orders.submit(manager, order.id);
    const stale = await fx.orders.preview(manager, order.id);
    // Recusa, corrige o frete e reenvia: a versão e o total mudaram depois da prévia.
    await fx.orders.reject(manager, order.id, 'Frete errado');
    await fx.orders.update(manager, order.id, { freightCents: 1500 }, 3);
    await fx.orders.submit(manager, order.id);
    expect(await codeOf(fx.orders.approve(manager, order.id, { previewHash: stale.previewHash, idempotencyKey: newKey('aprovacao') }))).toBe('PURCHASE_ORDER_PREVIEW_STALE');
    const fresh = await fx.orders.preview(manager, order.id);
    expect(fresh.previewHash).not.toBe(stale.previewHash);
    expect(fresh.previewHash).toBe(purchaseOrderPreviewHash(fresh.order));
    expect((await fx.orders.approve(manager, order.id, { previewHash: fresh.previewHash, idempotencyKey: newKey('aprovacao') })).order.status).toBe('aprovado');
  });

  it('aprovar de novo com a mesma chave devolve o mesmo resultado (um evento só); outra chave → 409; outro hash na mesma chave → 409', async () => {
    const fx = purchaseFixture();
    const manager = fx.ctx('gerente-1', BUYER_APPROVER);
    const { order } = await fx.orders.create(manager, planOrderInput(), newKey());
    await fx.orders.submit(manager, order.id);
    const preview = await fx.orders.preview(manager, order.id);
    const key = newKey('aprovacao');
    const first = await fx.orders.approve(manager, order.id, { previewHash: preview.previewHash, idempotencyKey: key });
    const again = await fx.orders.approve(manager, order.id, { previewHash: preview.previewHash, idempotencyKey: key });
    expect([again.replayed, again.order.version]).toEqual([true, first.order.version]);
    expect(await codeOf(fx.orders.approve(manager, order.id, { previewHash: preview.previewHash, idempotencyKey: newKey('aprovacao') }))).toBe('PURCHASE_ORDER_STATUS_INVALID');
    expect(await codeOf(fx.orders.approve(manager, order.id, { previewHash: 'f'.repeat(64), idempotencyKey: key }))).toBe('PURCHASE_ORDER_IDEMPOTENCY_CONFLICT');
    expect((await fx.orders.timeline(manager, order.id)).filter((event) => event.kind === 'aprovado')).toHaveLength(1);
  });

  it('dois approve simultâneos → um evento aprovado', async () => {
    const fx = purchaseFixture();
    const manager = fx.ctx('gerente-1', BUYER_APPROVER);
    const { order } = await fx.orders.create(manager, planOrderInput(), newKey());
    await fx.orders.submit(manager, order.id);
    const preview = await fx.orders.preview(manager, order.id);
    const results = await Promise.allSettled([
      fx.orders.approve(manager, order.id, { previewHash: preview.previewHash, idempotencyKey: newKey('aprovacao-a') }),
      fx.orders.approve(fx.ctx('aprovador-1', APPROVER), order.id, { previewHash: preview.previewHash, idempotencyKey: newKey('aprovacao-b') }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await fx.orders.timeline(manager, order.id)).filter((event) => event.kind === 'aprovado')).toHaveLength(1);
  });

  it('aprovar pedido em rascunho → 409; recusar exige approve e volta para rascunho', async () => {
    const fx = purchaseFixture();
    const buyer = fx.ctx('comprador-1', BUYER);
    const { order } = await fx.orders.create(buyer, planOrderInput(), newKey());
    const preview = await fx.orders.preview(buyer, order.id);
    expect(await codeOf(fx.orders.approve(fx.ctx('aprovador-1', APPROVER), order.id, { previewHash: preview.previewHash, idempotencyKey: newKey('aprovacao') })))
      .toBe('PURCHASE_ORDER_STATUS_INVALID');
    await fx.orders.submit(buyer, order.id);
    expect(await codeOf(fx.orders.reject(buyer, order.id, 'Não'))).toBe('ACCESS_ACTION_DENIED');
    expect((await fx.orders.reject(fx.ctx('aprovador-1', APPROVER), order.id, 'Revise as quantidades')).status).toBe('rascunho');
  });

  it('alçada: versão velha → 409; valor negativo → 422; trilha da mudança', async () => {
    const fx = purchaseFixture();
    const saved = await fx.rules.save(fx.ctx('dona'), { minTotalCents: 100_000, requireDifferentApprover: true, active: true, expectedVersion: 0 });
    expect(saved).toMatchObject({ minTotalCents: 100_000, version: 1, updatedBy: 'dona' });
    expect(await codeOf(fx.rules.save(fx.ctx('dona'), { minTotalCents: 1, requireDifferentApprover: true, active: true, expectedVersion: 0 })))
      .toBe('PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE');
    expect((await fx.rules.save(fx.ctx('dona'), { minTotalCents: 50_000, requireDifferentApprover: false, active: true, expectedVersion: 1 })).version).toBe(2);
    expect(await codeOf(fx.rules.save(fx.ctx('dona'), { minTotalCents: 1, requireDifferentApprover: true, active: true, expectedVersion: 1 })))
      .toBe('PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE');
    expect(await codeOf(fx.rules.save(fx.ctx('dona'), { minTotalCents: -1, requireDifferentApprover: true, active: true, expectedVersion: 2 })))
      .toBe('PURCHASE_APPROVAL_RULE_INVALID');
    expect((await fx.rules.get(fx.ctx('dona')))?.minTotalCents).toBe(50_000);
    expect(fx.events.filter((event) => event.action === 'purchases.approval_rule.update')).toHaveLength(2);
  });
});
