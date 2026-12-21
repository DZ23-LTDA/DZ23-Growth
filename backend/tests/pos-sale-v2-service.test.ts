import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InventoryLedgerError } from '../api/src/inventory/ledger/index.js';
import { SaleV2Service, cancelPreviewHash } from '../api/src/pos/sales-v2/index.js';
import { CLIENTE, KIT, PARTE, PRODUTO, SERVICO, TEF, companyId, fakeSaleV2Backend as fakeBackend, locationId, shiftId, tenantId, terminalId } from './helpers/pos-sale-v2-fake.js';

import type { PosSaleV2Input, SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { Log } from './helpers/pos-sale-v2-fake.js';
/*
 * F5-D3: serviço da venda v2 com um backend de teste que REGISTRA a ordem das chamadas (as travas de verdade estão provadas no
 * Postgres em f5-pdv-venda.integration.test.ts). Prova a ordem da ADR-0008 §2.3 / ADR-0007 T1…T7: reivindicação → cobrança do
 * cartão → razão → turno FOR SHARE por ÚLTIMO → inserções; e no cancelamento: venda FOR UPDATE → espelho/nota → cobranças →
 * estorno pelo valor exato → turno atual (dinheiro) → inserções.
 */
// FIX-F5-O4 (B2): a decisão da trilha é obrigatória — aqui `null` (os testes da trilha passam a função).
const ctx = (extra: Partial<SaleV2ActorContext> = {}): SaleV2ActorContext => ({
  scope: { tenantId, companyId, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found', audit: null, ...extra,
});

const sale = (extra: Partial<PosSaleV2Input> = {}): PosSaleV2Input => ({
  deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId, shiftId,
  items: [{ productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0 }], discountCents: 0,
  payments: [{ method: 'dinheiro', amountCents: 6000 }], changeCents: 1000, ...extra,
});

async function failure(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number }> {
  return promise.then(() => { throw new Error('esperava erro'); }, (error: { code?: string; statusCode?: number }) => error);
}

const indexOf = (log: Log, prefix: string) => log.findIndex((entry) => entry.startsWith(prefix));

describe('FIX-O13C (H-01): o cliente da venda v2 é o id de uma pessoa da empresa', () => {
  it('nome, UUID de fora da empresa ou texto livre → 422 POS_SALE_INVALID em pt-BR, nada gravado; o id da empresa (em maiúsculas) grava minúsculo', async () => {
    const { backend, log, sales } = fakeBackend();
    const service = new SaleV2Service(backend);
    for (const clientId of ['Maria SINTETICO da Silva', randomUUID(), '529.982.247-25']) {
      const error = await failure(service.finalize(ctx(), sale({ clientId })));
      expect(error).toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422, details: { field: 'clientId' } });
      expect(String((error as { message?: string }).message)).toMatch(/^Cliente não encontrado nesta empresa/u);
    }
    expect(log).not.toContain('claim');
    expect(sales.size).toBe(0);
    const ok = await service.finalize(ctx(), sale({ clientId: ` ${CLIENTE.toUpperCase()} ` }));
    expect(sales.get(ok.id)!.clientId).toBe(CLIENTE);
  });
});

describe('F5-D3: venda v2 — ordem de travas (ADR-0008 §2.3) e idempotência', () => {
  it('ordem: reivindicação (T1) → cobrança do cartão → razão (T2–T5) → turno FOR SHARE por ÚLTIMO (T6) → inserções (T7)', async () => {
    const { backend, log } = fakeBackend();
    const service = new SaleV2Service(backend, { tefRequired: true });
    const result = await service.finalize(ctx(), sale({
      items: [{ productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0 }],
      payments: [{ method: 'debito', amountCents: 2000, tefTransactionId: TEF }, { method: 'dinheiro', amountCents: 4000 }], changeCents: 1000,
    }));
    expect(result).toMatchObject({ totalCents: 5000, changeCents: 1000, replayed: false, fiscal: { canIssue: true } });
    const write = log.slice(indexOf(log, 'claim'));
    const order = ['claim', 'lockApprovedTef', 'postStock:pos_sale', 'shift:share', 'insertSale', 'insertCashSale', 'finance:', 'linkTef', 'outbox:inventory,finance', 'salesSync:espelhar', 'finishClaim'];
    const positions = order.map((step) => indexOf(write, step));
    expect(positions.every((position) => position >= 0), JSON.stringify(write)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // Nenhuma trava do turno ANTES do razão dentro da transação de gravação.
    expect(write.slice(0, indexOf(write, 'postStock')).some((entry) => entry === 'shift:share')).toBe(false);
    // Financeiro recebe o líquido: o troco (10,00) sai do dinheiro (40,00 → 30,00).
    expect(log).toContain('finance:debito=20,dinheiro=30');
  });

  it('mesma chave e mesmo corpo devolve a venda sem baixar de novo; mesma chave e outro corpo → 409 POS_IDEMPOTENCY_CONFLICT', async () => {
    const { backend, log } = fakeBackend();
    const service = new SaleV2Service(backend);
    const input = sale();
    const first = await service.finalize(ctx(), input);
    const again = await service.finalize(ctx(), input);
    expect(again).toMatchObject({ id: first.id, replayed: true });
    // Junção O4 (revisão dos testes da D3): a repetição devolve a MESMA venda, campo a campo (antes só o id).
    expect({ ...again, replayed: false }).toEqual(first);
    expect(log.filter((entry) => entry.startsWith('postStock'))).toHaveLength(1);
    expect(await failure(service.finalize(ctx(), { ...input, payments: [{ method: 'dinheiro', amountCents: 5000 }], changeCents: 0 })))
      .toMatchObject({ code: 'POS_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(log.filter((entry) => entry.startsWith('postStock'))).toHaveLength(1);
  });

  it('turno fechado ou em fechamento SOB a trava → 409 POS_SHIFT_CLOSED / POS_SHIFT_CLOSING e nada é inserido', async () => {
    for (const [status, code] of [['fechado', 'POS_SHIFT_CLOSED'], ['divergente', 'POS_SHIFT_CLOSED'], ['fechando', 'POS_SHIFT_CLOSING']] as const) {
      const { backend, log } = fakeBackend({ shiftUnderLock: { status } });
      expect(await failure(new SaleV2Service(backend).finalize(ctx(), sale())), status).toMatchObject({ code, statusCode: 409 });
      expect(log).not.toContain('insertSale');
      expect(indexOf(log, 'postStock')).toBeLessThan(indexOf(log, 'shift:share'));
      // Junção O4: a transação de gravação termina desfeita (nada do razão fica).
      expect(log.at(-1)).toBe('rollback');
    }
  });

  it('cartão sem transação TEF aprovada → 422 POS_TEF_TRANSACTION_REQUIRED (com maquininha ligada); cobrança recusada pela D4 → 422 e nada inserido', async () => {
    const { backend, log } = fakeBackend();
    expect(await failure(new SaleV2Service(backend, { tefRequired: true }).finalize(ctx(), sale({ payments: [{ method: 'credito', amountCents: 5000 }], changeCents: 0 }))))
      .toMatchObject({ code: 'POS_TEF_TRANSACTION_REQUIRED', statusCode: 422 });
    expect(log).not.toContain('claim');
    // Sem maquininha ligada ("pronto, aguardando credencial"): o cartão é só registrado.
    await expect(new SaleV2Service(backend, { tefRequired: false }).finalize(ctx(), sale({ payments: [{ method: 'credito', amountCents: 5000 }], changeCents: 0 }))).resolves.toMatchObject({ totalCents: 5000 });
    const failing = fakeBackend({ tefFails: true });
    expect(await failure(new SaleV2Service(failing.backend, { tefRequired: true }).finalize(ctx(), sale({ payments: [{ method: 'credito', amountCents: 5000, tefTransactionId: TEF }], changeCents: 0 }))))
      .toMatchObject({ code: 'POS_TEF_TRANSACTION_REQUIRED', statusCode: 422 });
    expect(failing.log).not.toContain('postStock:pos_sale');
    expect(failing.log).not.toContain('insertSale');
  });

  it('baixa pelo razão no depósito padrão do terminal; kit vira componentes (NBR 5891) e o componente que zera vai para a trilha; serviço não baixa', async () => {
    const { backend, requests } = fakeBackend();
    await new SaleV2Service(backend).finalize(ctx(), sale({
      items: [{ productId: KIT, qtyMilli: 1000, unitPriceCents: 10000, discountCents: 0 }, { productId: SERVICO, qtyMilli: 1000, unitPriceCents: 500, discountCents: 0 },
        { productId: PRODUTO, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0 }],
      payments: [{ method: 'pix', amountCents: 13833 }], changeCents: 0,
    }));
    expect(requests[0]!.map((request) => [request.kind, request.productId, request.locationId, request.qtyMilli])).toEqual([
      ['pos_sale', PARTE, locationId, 2000],
      ['pos_sale', PRODUTO, locationId, 1000],
    ]);
    expect(requests[0]!.every((request) => request.valueCents === undefined)).toBe(true);
  });

  it('sem saldo: venda online recusada inteira (409 INVENTORY_INSUFFICIENT_STOCK); a rota antiga mantém POS_INSUFFICIENT_STOCK', async () => {
    const error = new InventoryLedgerError('INVENTORY_INSUFFICIENT_STOCK', undefined, { availableQtyMilli: 0 });
    const v2 = fakeBackend({ stockError: error });
    expect(await failure(new SaleV2Service(v2.backend).finalize(ctx(), sale()))).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409 });
    expect(v2.log).not.toContain('insertSale');
    const legacy = fakeBackend({ stockError: error });
    expect(await failure(new SaleV2Service(legacy.backend).finalize(ctx({ foreignShift: 'forbidden' }), sale(), { idempotencyKey: `chave-antiga-${randomUUID()}`, fingerprint: 'a'.repeat(64), legacy: true })))
      .toMatchObject({ code: 'POS_INSUFFICIENT_STOCK', statusCode: 409 });
    // Junção O4: a rota antiga também não grava nada.
    expect(legacy.log).not.toContain('insertSale');
    expect(legacy.log.at(-1)).toBe('rollback');
  });

  it('preço diferente do catálogo: online → 409 POS_PRODUCT_PRICE_MISMATCH; offline (D6) → vale o cobrado e a divergência fica gravada', async () => {
    const { backend } = fakeBackend();
    const service = new SaleV2Service(backend);
    const cheap = { items: [{ productId: PRODUTO, qtyMilli: 1000, unitPriceCents: 3000, discountCents: 0 }], payments: [{ method: 'dinheiro' as const, amountCents: 3000 }], changeCents: 0 };
    expect(await failure(service.finalize(ctx(), sale(cheap)))).toMatchObject({ code: 'POS_PRODUCT_PRICE_MISMATCH', statusCode: 409 });
    const offline = await service.finalize(ctx(), { ...sale(cheap), offline: { soldAt: '2026-12-14T10:00:00-03:00' } });
    expect(offline.items[0]).toMatchObject({ unitPriceCents: 3000, priceDivergenceCents: 333 });
    // Rota antiga (F2-F1): vale o preço cobrado no caixa, sem marca de divergência (ela é da venda offline).
    const legacy = await service.finalize(ctx({ foreignShift: 'forbidden' }), sale(cheap), { idempotencyKey: `chave-antiga-${randomUUID()}`, fingerprint: 'b'.repeat(64), legacy: true });
    expect(legacy.items[0]).toMatchObject({ unitPriceCents: 3000, priceDivergenceCents: null });
  });

  it('operador "só os seus" no turno de outra pessoa → 404 POS_SHIFT_NOT_FOUND (rota nova) / 403 ACCESS_OWN_ONLY (rota antiga)', async () => {
    const { backend, log } = fakeBackend();
    expect(await failure(new SaleV2Service(backend).finalize(ctx({ actorId: 'caixa-2', ownerOnly: true }), sale()))).toMatchObject({ code: 'POS_SHIFT_NOT_FOUND', statusCode: 404 });
    expect(await failure(new SaleV2Service(backend).finalize(ctx({ actorId: 'caixa-2', ownerOnly: true, foreignShift: 'forbidden' }), sale()))).toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(log).not.toContain('claim');
  });
});

describe('F5-D3: cancelamento v2 — ordem, prévia e repetição', () => {
  async function sold() {
    const env = fakeBackend();
    const service = new SaleV2Service(env.backend);
    const created = await service.finalize(ctx(), sale());
    env.log.length = 0;
    return { ...env, service, created };
  }

  it('ordem: venda FOR UPDATE (T1) → espelho/nota → cobranças → estorno pelo valor exato (T3–T5) → turno ATUAL (T6) → inserções', async () => {
    const { service, created, log, requests, posted } = await sold();
    const preview = await service.cancelPreview(ctx(), created.id);
    expect(preview.refundCashCents).toBe(5000);
    log.length = 0;
    const result = await service.cancel(ctx(), created.id, { reason: 'Cliente desistiu da compra', previewHash: preview.previewHash, idempotencyKey: `cancelar-${randomUUID()}` });
    expect(result).toMatchObject({ replayed: false, sale: { status: 'cancelada', fiscal: { canIssue: false } } });
    const order = ['sale:update', 'fiscalLock', 'lockSaleTef', 'saleMovements', 'postStock:pos_reversal', 'refundCash:5000', 'markCanceled', 'reverseFinance', 'outbox:inventory_reversal,finance_reversal', 'salesSync:cancelar'];
    const positions = order.map((step) => indexOf(log, step));
    expect(positions.every((position) => position >= 0), JSON.stringify(log)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // O estorno aponta a saída original (valor exato calculado pelo razão), no mesmo depósito e lote, sem valueCents.
    const reversal = requests[requests.length - 1]!;
    expect(reversal).toHaveLength(1);
    expect(reversal[0]).toMatchObject({ kind: 'pos_reversal', locationId, lotId: null, qtyMilli: 1500 });
    // Junção O4 (revisão dos testes da D3): o estorno aponta EXATAMENTE a saída que a venda gravou (antes: qualquer UUID).
    expect(reversal[0]!.reversesMovementId).toBe(posted.find((movement) => movement.kind === 'pos_sale')!.id);
    expect(reversal[0]!.valueCents).toBeUndefined();
  });

  it('prévia velha → 409 POS_SALE_PREVIEW_STALE e nada muda; cancelar de novo devolve a venda cancelada (um estorno só)', async () => {
    const { service, created, log } = await sold();
    expect(await failure(service.cancel(ctx(), created.id, { reason: 'Cliente desistiu da compra', previewHash: 'f'.repeat(64), idempotencyKey: `cancelar-${randomUUID()}` })))
      .toMatchObject({ code: 'POS_SALE_PREVIEW_STALE', statusCode: 409 });
    expect(log).not.toContain('markCanceled');
    const preview = await service.cancelPreview(ctx(), created.id);
    await service.cancel(ctx(), created.id, { reason: 'Cliente desistiu da compra', previewHash: preview.previewHash, idempotencyKey: `cancelar-${randomUUID()}` });
    const again = await service.cancel(ctx(), created.id, { reason: 'Cliente desistiu da compra', previewHash: preview.previewHash, idempotencyKey: `cancelar-${randomUUID()}` });
    expect(again.replayed).toBe(true);
    expect(log.filter((entry) => entry.startsWith('postStock:pos_reversal'))).toHaveLength(1);
    expect(log.filter((entry) => entry.startsWith('refundCash'))).toHaveLength(1);
  });

  it('o previewHash é o da função pura (estado, valores, dinheiro devolvido, cobranças)', async () => {
    const { service, created } = await sold();
    const preview = await service.cancelPreview(ctx(), created.id);
    expect(preview.previewHash).toBe(cancelPreviewHash({
      saleId: created.id, status: 'concluida', totalCents: 5000, changeCents: 1000, refundCashCents: 5000, payments: [{ method: 'dinheiro', amountCents: 6000 }], cardTransactionIds: [],
    }));
  });

  it('venda de outro operador para "só os seus" → 404 na API nova (igual ao inexistente) e motivo curto → 422', async () => {
    const { service, created } = await sold();
    expect(await failure(service.cancelPreview(ctx({ actorId: 'caixa-2', ownerOnly: true }), created.id))).toMatchObject({ code: 'POS_SALE_NOT_FOUND', statusCode: 404 });
    expect(await failure(service.get(ctx({ actorId: 'caixa-2', ownerOnly: true }), created.id))).toMatchObject({ code: 'POS_SALE_NOT_FOUND', statusCode: 404 });
    expect(await failure(service.cancel(ctx(), created.id, { reason: 'curto', previewHash: 'a'.repeat(64), idempotencyKey: `cancelar-${randomUUID()}` })))
      .toMatchObject({ code: 'POS_SALE_CANCEL_REASON_REQUIRED', statusCode: 422 });
  });

  it('correção O8 (P-D7-e): turno da venda em fechamento → prévia e cancelamento 409 POS_SHIFT_CLOSING e nada muda', async () => {
    const { service, created, log, setShiftStatus, sales } = await sold();
    const preview = await service.cancelPreview(ctx(), created.id);
    setShiftStatus('fechando');
    const previewError = await failure(service.cancelPreview(ctx(), created.id));
    expect(previewError).toMatchObject({ code: 'POS_SHIFT_CLOSING', statusCode: 409 });
    expect((previewError as { message?: string }).message).toMatch(/Cancele o fechamento antes de estornar a venda/u);
    log.length = 0;
    const error = await failure(service.cancel(ctx(), created.id, { reason: 'Cliente desistiu da compra', previewHash: preview.previewHash, idempotencyKey: `cancelar-${randomUUID()}` }));
    expect(error).toMatchObject({ code: 'POS_SHIFT_CLOSING', statusCode: 409 });
    expect((error as { message?: string }).message).toMatch(/Cancele o fechamento antes de estornar a venda/u);
    // Nada muda: sem devolução de dinheiro, sem marcar cancelada, sem financeiro; a transação termina desfeita.
    for (const step of ['refundCash', 'markCanceled', 'reverseFinance', 'outbox', 'salesSync', 'markTef']) {
      expect(log.some((entry) => entry.startsWith(step)), step).toBe(false);
    }
    expect(log.at(-1)).toBe('rollback');
    expect(sales.get(created.id)!.status).toBe('concluida');
    // O turno da venda é travado DEPOIS do estorno de estoque (T3–T5) — o turno é sempre a última trava (T6).
    expect(indexOf(log, 'postStock:pos_reversal')).toBeLessThan(indexOf(log, 'shift:'));
  });

  it('correção O8 (P-D7-e): turno da venda aberto, fechado ou divergente → cancela como antes', async () => {
    for (const status of ['aberto', 'fechado', 'divergente'] as const) {
      const { service, created, log, setShiftStatus } = await sold();
      setShiftStatus(status);
      const preview = await service.cancelPreview(ctx(), created.id);
      log.length = 0;
      const result = await service.cancel(ctx(), created.id, { reason: 'Cliente desistiu da compra', previewHash: preview.previewHash, idempotencyKey: `cancelar-${randomUUID()}` });
      expect(result.sale.status, status).toBe('cancelada');
      // Turno da venda travado (T6) antes do dinheiro devolvido no turno atual, depois do estorno de estoque.
      const order = ['postStock:pos_reversal', 'shift:', 'refundCash:5000', 'markCanceled'];
      const positions = order.map((step) => indexOf(log, step));
      expect(positions.every((position) => position >= 0), `${status} ${JSON.stringify(log)}`).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    }
  });

  it('lista: "só os seus" filtra pelo dono do turno; cursor fora do formato → 422', async () => {
    const { service, log, created } = await sold();
    const mine = await service.list(ctx({ ownerOnly: true }), {});
    const all = await service.list(ctx(), {});
    const foreign = await service.list(ctx({ actorId: 'caixa-2', ownerOnly: true }), {});
    // Junção O4: a ordem e o filtro exatos de cada leitura (antes: só que as duas aparecem em algum lugar).
    expect(log.filter((entry) => entry.startsWith('list:'))).toEqual(['list:caixa-1', 'list:todos', 'list:caixa-2']);
    // FIX-F5-O4 (B6): e o RESULTADO de cada uma (antes ignorado): a de outro operador "só os seus" vem vazia.
    expect(mine.items.map((item) => item.id)).toEqual([created.id]);
    expect(all.items.map((item) => item.id)).toEqual([created.id]);
    expect(foreign).toEqual({ items: [], nextCursor: null });
    expect(await failure(service.list(ctx(), { cursor: 'lixo' }))).toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422 });
  });
});
