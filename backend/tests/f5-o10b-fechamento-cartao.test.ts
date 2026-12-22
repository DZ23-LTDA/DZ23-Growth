import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createShiftCloseGuard, openCardCharges } from '../api/src/pos/offline-sync/index.js';
import { ShiftService, inMemoryShiftBackend } from '../api/src/pos/shifts/index.js';

import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { ShiftCardSummary } from '../api/src/pos/tef/tef.types.js';

/*
 * FIX-O10B (1B-B-02 da revisão complementar F5-J3): o fechamento do turno não fechava com cobrança de cartão APROVADA sem venda
 * (o cliente pagou e a venda não foi gravada), PENDENTE ou INCERTA — a tela só avisava. Agora o SERVIDOR recusa (409
 * POS_SHIFT_HAS_OPEN_CARD_CHARGES, com a contagem) e forçar exige pos.approve, motivo e a prévia que inclui as cobranças; o
 * evento fechamento_forcado grava a lista. `desfazendo` (cancelamento em curso) não segura. Dados SINTETICOS.
 */
const NOW = new Date('2026-12-20T13:00:00.000Z');
const scope = { tenantId: 'tenant-o10b', companyId: 'empresa-a', businessUnitIds: ['loja-1'] };

function summary(over: { approvedWithoutSale?: number; pendente?: number; incerta?: number; desfazendo?: number } = {}): ShiftCardSummary {
  const zero = { count: 0, amountCents: 0, feeCents: 0 };
  return {
    approved: { debito: zero, credito: zero } as ShiftCardSummary['approved'],
    open: { pendente: over.pendente ?? 0, incerta: over.incerta ?? 0, desfazendo: over.desfazendo ?? 0 },
    approvedWithoutSale: over.approvedWithoutSale ?? 0,
  };
}

function setup(cards: { current: ShiftCardSummary; ids?: string[] }) {
  const now = () => NOW;
  const backend = inMemoryShiftBackend({ now });
  const guard = createShiftCloseGuard<unknown>({ settings: async () => ({ offlineSalesEnabled: false }), devicesOfTerminal: async () => [] }, now,
    { shiftSummary: async () => cards.current, openChargeIds: async () => cards.ids ?? [] });
  const service = new ShiftService(backend, { now, guard });
  const ctx = (actorId: string): PosActorContext => ({ scope, actorId, ownerOnly: false, foreignShift: 'not_found' });
  const terminal = backend.memory.seedTerminal(scope, { businessUnitId: 'loja-1' });
  return { service, ctx, terminal, memory: backend.memory };
}

async function failure(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> }> {
  return promise.then(() => { throw new Error('esperava erro'); }, (error: { code?: string }) => error);
}

const informed = [{ method: 'dinheiro' as const, informedCents: 10000 }];

describe('FIX-O10B (1B-B-02): cobrança de cartão em aberto segura o fechamento do turno', () => {
  it('pura: aprovada sem venda, pendente ou incerta seguram; desfazendo e nada aberto liberam', () => {
    expect(openCardCharges(summary())).toBeNull();
    expect(openCardCharges(summary({ desfazendo: 2 }))).toBeNull();
    expect(openCardCharges(summary({ approvedWithoutSale: 1 }))).toEqual({ approvedWithoutSale: 1, pendente: 0, incerta: 0, ids: [] });
    expect(openCardCharges(summary({ pendente: 1, incerta: 2 }), ['c', 'a', 'b'])).toEqual({ approvedWithoutSale: 0, pendente: 1, incerta: 2, ids: ['a', 'b', 'c'] });
  });

  it('fechar turno com cobrança aprovada sem venda → 409 com a contagem e nada gravado; forçar exige a prévia com as cobranças e grava a lista', async () => {
    const cards = { current: summary({ approvedWithoutSale: 1 }) };
    const env = setup(cards);
    const shift = (await env.service.open(env.ctx('caixa-1'), { terminalId: env.terminal.id, initialAmountCents: 10000, operator: 'Caixa 1' }, `abrir-${randomUUID()}`)).shift;
    const preview = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    expect(preview.guard).toEqual({ allowed: false, devices: [], cards: { approvedWithoutSale: 1, pendente: 0, incerta: 0, ids: [] } });
    const refused = await failure(env.service.close(env.ctx('caixa-1'), shift.id, { informed, previewHash: preview.previewHash, idempotencyKey: `fechar-${randomUUID()}` }));
    expect(refused).toMatchObject({ code: 'POS_SHIFT_HAS_OPEN_CARD_CHARGES', statusCode: 409, details: { cards: { approvedWithoutSale: 1 } } });
    expect(refused.message).toMatch(/cobrança de cartão/u);
    expect(env.memory.rawEvents().some((event) => event.eventType === 'fechamento')).toBe(false);
    const forced = await env.service.forceClose(env.ctx('gerente-1'), shift.id, {
      reason: 'Cliente pagou no cartão e a venda caiu; estorno pedido na maquininha', previewHash: preview.forceClosePreviewHash, idempotencyKey: `forcar-${randomUUID()}`, informed,
    });
    expect(forced.shift.status).toBe('fechado');
    expect(env.memory.rawEvents().find((row) => row.eventType === 'fechamento_forcado')!.payload).toMatchObject({ cartoes: { approvedWithoutSale: 1 } });
  });

  it('cobrança incerta também recusa; resolvida (nada em aberto) o turno fecha normal', async () => {
    const cards = { current: summary({ incerta: 1 }) };
    const env = setup(cards);
    const shift = (await env.service.open(env.ctx('caixa-1'), { terminalId: env.terminal.id, initialAmountCents: 10000, operator: 'Caixa 1' }, `abrir-${randomUUID()}`)).shift;
    const preview = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    expect(await failure(env.service.close(env.ctx('caixa-1'), shift.id, { informed, previewHash: preview.previewHash, idempotencyKey: `fechar-${randomUUID()}` })))
      .toMatchObject({ code: 'POS_SHIFT_HAS_OPEN_CARD_CHARGES', details: { cards: { incerta: 1 } } });
    cards.current = summary({ desfazendo: 1 });
    const fresh = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    expect(fresh.guard).toEqual({ allowed: true, devices: [] });
    await expect(env.service.close(env.ctx('caixa-1'), shift.id, { informed, previewHash: fresh.previewHash, idempotencyKey: `fechar-${randomUUID()}` }))
      .resolves.toMatchObject({ shift: { status: 'fechado' } });
  });
});

/*
 * JUNCAO-O11 (triagem O10, T8 a): a prévia de forçar o fechamento inclui QUAIS cobranças estão em aberto (ids ordenados), não só
 * as contagens: uma resolvida e outra nova entre a prévia e a confirmação, com as mesmas contagens, deixa a prévia velha.
 */
describe('JUNCAO-O11 (T8 a): a prévia de forçar muda quando a cobrança em aberto é outra', () => {
  it('prévia → troca uma cobrança por outra de mesma contagem → confirmar → 409 POS_SHIFT_PREVIEW_STALE', async () => {
    const cards = { current: summary({ approvedWithoutSale: 1 }), ids: ['11111111-1111-4111-8111-111111111111'] };
    const env = setup(cards);
    const shift = (await env.service.open(env.ctx('caixa-1'), { terminalId: env.terminal.id, initialAmountCents: 10000, operator: 'Caixa 1' }, `abrir-${randomUUID()}`)).shift;
    const preview = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    cards.ids = ['22222222-2222-4222-8222-222222222222'];
    const refused = await failure(env.service.forceClose(env.ctx('gerente-1'), shift.id, {
      reason: 'Cliente pagou no cartão e a venda caiu; estorno pedido na maquininha', previewHash: preview.forceClosePreviewHash, idempotencyKey: `forcar-${randomUUID()}`, informed,
    }));
    expect(refused).toMatchObject({ code: 'POS_SHIFT_PREVIEW_STALE' });
    const fresh = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    expect(fresh.forceClosePreviewHash).not.toBe(preview.forceClosePreviewHash);
    const forced = await env.service.forceClose(env.ctx('gerente-1'), shift.id, {
      reason: 'Cliente pagou no cartão e a venda caiu; estorno pedido na maquininha', previewHash: fresh.forceClosePreviewHash, idempotencyKey: `forcar-${randomUUID()}`, informed,
    });
    expect(forced.shift.status).toBe('fechado');
  });
});
