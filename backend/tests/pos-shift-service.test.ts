import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { ShiftService, inMemoryShiftBackend } from '../api/src/pos/shifts/index.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PosActorContext, ShiftCloseGuard, ShiftError, ShiftGuardReport } from '../api/src/pos/shifts/index.js';

/*
 * F5-D2 (ADR-0008 §2.2–§2.4, §2.9): serviço do turno com o repositório em memória (mesmas recusas do banco). As corridas
 * com duas conexões estão em f5-pdv-turno-concorrencia.integration.test.ts (Postgres real).
 */
const scope = { tenantId: 'tenant-d2', companyId: 'empresa-a', businessUnitIds: ['loja-1'] };

function setup(options: { guard?: ShiftCloseGuard } = {}) {
  const now = () => new Date('2026-12-13T12:00:00.000Z');
  const backend = inMemoryShiftBackend({ now });
  const audits: AuditEvent[] = [];
  const service = new ShiftService(backend, { now, ...(options.guard ? { guard: options.guard } : {}) });
  const ctx = (actorId: string, extra: Partial<PosActorContext> = {}): PosActorContext => ({
    scope, actorId, ownerOnly: false, foreignShift: 'not_found', audit: async (event) => { audits.push(event); }, ...extra,
  });
  const terminal = backend.memory.seedTerminal(scope, { businessUnitId: 'loja-1' });
  return { backend, memory: backend.memory, service, ctx, terminal, audits };
}

const key = (label = 'k') => `chave-${label}-${randomUUID()}`;

async function failure(promise: Promise<unknown>): Promise<ShiftError | Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('não falhou');
}

async function openShift(env: ReturnType<typeof setup>, actor = 'caixa-1', initialAmountCents = 10000) {
  return (await env.service.open(env.ctx(actor), { terminalId: env.terminal.id, initialAmountCents, operator: `Operador ${actor}` }, key('abrir'))).shift;
}

async function closeWith(env: ReturnType<typeof setup>, shiftId: string, informed: Array<{ method: 'dinheiro' | 'pix' | 'debito' | 'credito'; informedCents: number; justification?: string }>, actor = 'caixa-1') {
  const preview = await env.service.closingPreview(env.ctx(actor), shiftId);
  return env.service.close(env.ctx(actor), shiftId, { informed, previewHash: preview.previewHash, idempotencyKey: key('fechar') });
}

describe('F5-D2: abrir turno', () => {
  it('abre um turno por terminal: o segundo no mesmo terminal → 409; outro terminal da mesma unidade abre junto', async () => {
    const env = setup();
    const first = await openShift(env);
    expect(first).toMatchObject({ status: 'aberto', initialAmountCents: 10000, terminalId: env.terminal.id, ownerId: 'caixa-1', closingSeq: 0, version: 1 });
    expect(await failure(env.service.open(env.ctx('caixa-2'), { terminalId: env.terminal.id, initialAmountCents: 0, operator: 'Outra' }, key()))).toMatchObject({ code: 'POS_SHIFT_ALREADY_OPEN', statusCode: 409 });
    const second = env.memory.seedTerminal(scope, { businessUnitId: 'loja-1' });
    await expect(env.service.open(env.ctx('caixa-2'), { terminalId: second.id, initialAmountCents: 0, operator: 'Outra' }, key())).resolves.toMatchObject({ replayed: false });
    expect(env.memory.rawEvents().filter((event) => event.eventType === 'aberto')).toHaveLength(2);
    expect(env.audits.map((event) => event.action)).toEqual(['pos.shift.opened', 'pos.shift.opened']);
  });

  it('terminal desconhecido → 404; terminal desativado → 409; mesma chave e mesmo pedido → o mesmo turno (replayed)', async () => {
    const env = setup();
    expect(await failure(env.service.open(env.ctx('caixa-1'), { terminalId: randomUUID(), initialAmountCents: 0, operator: 'X' }, key()))).toMatchObject({ code: 'POS_TERMINAL_NOT_FOUND', statusCode: 404 });
    const inactive = env.memory.seedTerminal(scope, { active: false });
    expect(await failure(env.service.open(env.ctx('caixa-1'), { terminalId: inactive.id, initialAmountCents: 0, operator: 'X' }, key()))).toMatchObject({ code: 'POS_TERMINAL_INACTIVE', statusCode: 409 });
    const same = key('mesma');
    const one = await env.service.open(env.ctx('caixa-1'), { terminalId: env.terminal.id, initialAmountCents: 500, operator: 'Caixa' }, same);
    const two = await env.service.open(env.ctx('caixa-1'), { terminalId: env.terminal.id, initialAmountCents: 500, operator: 'Caixa' }, same);
    expect(two).toEqual({ shift: one.shift, replayed: true });
    expect(await failure(env.service.open(env.ctx('caixa-1'), { terminalId: env.terminal.id, initialAmountCents: 600, operator: 'Caixa' }, same))).toMatchObject({ code: 'POS_SHIFT_IDEMPOTENCY_CONFLICT', statusCode: 409 });
  });
});

describe('F5-D2: sangria e suprimento', () => {
  it('sangria acima do dinheiro em caixa → 409 POS_CASH_INSUFFICIENT com o disponível; suprimento soma ao disponível', async () => {
    const env = setup();
    const shift = await openShift(env, 'caixa-1', 10000);
    const error = await failure(env.service.cashMovement(env.ctx('caixa-1'), shift.id, { type: 'sangria', amountCents: 10001, reason: 'Cofre' }, key()));
    expect(error).toMatchObject({ code: 'POS_CASH_INSUFFICIENT', statusCode: 409, details: { availableCents: 10000, requestedCents: 10001 } });
    expect(error.message).toContain('R$ 100,00');
    await env.service.cashMovement(env.ctx('caixa-1'), shift.id, { type: 'suprimento', amountCents: 1, reason: 'Troco' }, key());
    await expect(env.service.cashMovement(env.ctx('caixa-1'), shift.id, { type: 'sangria', amountCents: 10001, reason: 'Cofre' }, key())).resolves.toMatchObject({ replayed: false });
    expect(env.memory.rawShift(shift.id)!.version).toBe(3);
  });

  it('sangria repetida com a mesma chave lança uma vez; mesma chave com outro valor → 409 POS_SHIFT_IDEMPOTENCY_CONFLICT', async () => {
    const env = setup();
    const shift = await openShift(env);
    const same = key('sangria');
    const [a, b] = await Promise.all([0, 1].map(() => env.service.cashMovement(env.ctx('caixa-1'), shift.id, { type: 'sangria', amountCents: 2000, reason: 'Cofre' }, same)));
    expect(a!.movement.id).toBe(b!.movement.id);
    expect([a!.replayed, b!.replayed].sort()).toEqual([false, true]);
    expect(env.memory.rawMovements()).toHaveLength(1);
    expect(await failure(env.service.cashMovement(env.ctx('caixa-1'), shift.id, { type: 'sangria', amountCents: 2001, reason: 'Cofre' }, same))).toMatchObject({ code: 'POS_SHIFT_IDEMPOTENCY_CONFLICT' });
    expect(env.audits.filter((event) => event.action === 'pos.cash.sangria')).toHaveLength(1);
  });

  it('em fechamento recusa sangria e suprimento (409 POS_SHIFT_CLOSING); fechado → 409 POS_SHIFT_CLOSED', async () => {
    const env = setup();
    const shift = await openShift(env);
    await env.service.startClosing(env.ctx('caixa-1'), shift.id, key());
    for (const type of ['sangria', 'suprimento'] as const) {
      expect(await failure(env.service.cashMovement(env.ctx('caixa-1'), shift.id, { type, amountCents: 1, reason: 'Teste' }, key()))).toMatchObject({ code: 'POS_SHIFT_CLOSING', statusCode: 409 });
    }
    await closeWith(env, shift.id, [{ method: 'dinheiro', informedCents: 10000 }]);
    expect(await failure(env.service.cashMovement(env.ctx('caixa-1'), shift.id, { type: 'suprimento', amountCents: 1, reason: 'Teste' }, key()))).toMatchObject({ code: 'POS_SHIFT_CLOSED' });
  });
});

describe('F5-D2: fechar por forma', () => {
  it('fechamento por forma: dinheiro, Pix, débito e crédito com esperado em centavos', async () => {
    const env = setup();
    const shift = await openShift(env, 'caixa-1', 10000);
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'dinheiro', amountCents: 3000 }], changeCents: 450 });
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'pix', amountCents: 1000 }] });
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'debito', amountCents: 2000 }, { method: 'credito', amountCents: 3000 }] });
    await env.service.cashMovement(env.ctx('caixa-1'), shift.id, { type: 'sangria', amountCents: 5000, reason: 'Cofre' }, key());
    const preview = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    expect(preview.lines).toEqual([
      { method: 'dinheiro', expectedCents: 7550 }, { method: 'pix', expectedCents: 1000 }, { method: 'debito', expectedCents: 2000 }, { method: 'credito', expectedCents: 3000 },
    ]);
    const closed = await env.service.close(env.ctx('caixa-1'), shift.id, {
      informed: [{ method: 'dinheiro', informedCents: 7550 }, { method: 'pix', informedCents: 1000 }, { method: 'debito', informedCents: 2000 }, { method: 'credito', informedCents: 3000 }],
      previewHash: preview.previewHash, idempotencyKey: key(),
    });
    expect(closed.shift).toMatchObject({ status: 'fechado', expectedAmountCents: 7550, informedAmountCents: 7550, differenceCents: 0, closingSeq: 1, closedAt: '2026-12-13T12:00:00.000Z' });
    expect(closed.closing.lines.map((line) => [line.method, line.differenceCents])).toEqual([['dinheiro', 0], ['pix', 0], ['debito', 0], ['credito', 0]]);
    expect(env.audits.at(-1)).toMatchObject({ action: 'pos.shift.closed', recordId: shift.id });
  });

  it('venda cancelada no próprio turno se anula (dinheiro pelo movimento de cancelamento, Pix pelo estorno)', async () => {
    const env = setup();
    const shift = await openShift(env, 'caixa-1', 0);
    const cash = env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'dinheiro', amountCents: 1500 }] });
    const pix = env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'pix', amountCents: 900 }] });
    env.memory.cancelSale(scope, cash, shift.id);
    env.memory.cancelSale(scope, pix, shift.id);
    expect((await env.service.closingPreview(env.ctx('caixa-1'), shift.id)).lines).toEqual([{ method: 'dinheiro', expectedCents: 0 }]);
  });

  it('diferença sem justificativa → 422 e nada gravado; com justificativa → divergente com a diferença por forma', async () => {
    const env = setup();
    const shift = await openShift(env);
    const preview = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    const error = await failure(env.service.close(env.ctx('caixa-1'), shift.id, { informed: [{ method: 'dinheiro', informedCents: 9900 }], previewHash: preview.previewHash, idempotencyKey: key() }));
    expect(error).toMatchObject({ code: 'POS_CLOSING_JUSTIFICATION_REQUIRED', statusCode: 422 });
    expect(env.memory.rawLines()).toEqual([]);
    expect(env.memory.rawShift(shift.id)!.status).toBe('aberto');
    const closed = await env.service.close(env.ctx('caixa-1'), shift.id, {
      informed: [{ method: 'dinheiro', informedCents: 9900, justification: 'Nota de um real rasgada' }], previewHash: preview.previewHash, idempotencyKey: key(),
    });
    expect(closed.shift).toMatchObject({ status: 'divergente', differenceCents: -100 });
    expect(env.audits.at(-1)?.action).toBe('pos.shift.divergent');
  });

  it('preview velho no fechamento → 409 POS_SHIFT_PREVIEW_STALE (depois de sangria e depois de venda nova)', async () => {
    const env = setup();
    const shift = await openShift(env);
    const old = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    await env.service.cashMovement(env.ctx('caixa-1'), shift.id, { type: 'suprimento', amountCents: 100, reason: 'Troco' }, key());
    expect(await failure(env.service.close(env.ctx('caixa-1'), shift.id, { informed: [{ method: 'dinheiro', informedCents: 10100 }], previewHash: old.previewHash, idempotencyKey: key() }))).toMatchObject({ code: 'POS_SHIFT_PREVIEW_STALE', statusCode: 409 });
    const fresh = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'pix', amountCents: 0 + 1 }] });
    expect(await failure(env.service.close(env.ctx('caixa-1'), shift.id, { informed: [{ method: 'dinheiro', informedCents: 10100 }], previewHash: fresh.previewHash, idempotencyKey: key() }))).toMatchObject({ code: 'POS_SHIFT_PREVIEW_STALE' });
  });

  it('mesma chave de fechamento → o mesmo fechamento (replayed); outra chave depois de fechado → 409 POS_SHIFT_CLOSED', async () => {
    const env = setup();
    const shift = await openShift(env);
    const preview = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    const same = key('fechar');
    const input = { informed: [{ method: 'dinheiro' as const, informedCents: 10000 }], previewHash: preview.previewHash, idempotencyKey: same };
    const first = await env.service.close(env.ctx('caixa-1'), shift.id, input);
    const again = await env.service.close(env.ctx('caixa-1'), shift.id, input);
    expect(again).toEqual({ ...first, replayed: true });
    expect(await failure(env.service.close(env.ctx('caixa-1'), shift.id, { ...input, idempotencyKey: key() }))).toMatchObject({ code: 'POS_SHIFT_CLOSED' });
    expect(env.memory.rawLines()).toHaveLength(1);
  });
});

describe('F5-D2: iniciar/cancelar fechamento e fechamento cego', () => {
  it('cancelar fechamento volta a aberto; cancelar sem iniciar → 409 POS_SHIFT_NOT_CLOSING; iniciar duas vezes → 409 POS_SHIFT_CLOSING', async () => {
    const env = setup();
    const shift = await openShift(env);
    expect(await failure(env.service.cancelClosing(env.ctx('caixa-1'), shift.id, key()))).toMatchObject({ code: 'POS_SHIFT_NOT_CLOSING' });
    await expect(env.service.startClosing(env.ctx('caixa-1'), shift.id, key())).resolves.toMatchObject({ shift: { status: 'fechando', version: 2 } });
    expect(await failure(env.service.startClosing(env.ctx('caixa-1'), shift.id, key()))).toMatchObject({ code: 'POS_SHIFT_CLOSING' });
    await expect(env.service.cancelClosing(env.ctx('caixa-1'), shift.id, key())).resolves.toMatchObject({ shift: { status: 'aberto', version: 3 } });
    expect(env.memory.rawEvents().map((event) => event.eventType)).toEqual(['aberto', 'fechamento_iniciado', 'fechamento_cancelado']);
    expect(env.audits.map((event) => event.action)).toEqual(['pos.shift.opened', 'pos.shift.closing_started', 'pos.shift.closing_canceled']);
  });

  it('fechamento cego não mostra o esperado antes do informado; exige iniciar o fechamento; depois de gravar, o esperado aparece', async () => {
    const env = setup();
    env.memory.setBlindClosing(scope, true);
    const shift = await openShift(env, 'caixa-1', 4000);
    const blind = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    expect(blind).toMatchObject({ blind: true, lines: [{ method: 'dinheiro', expectedCents: null }] });
    expect(await failure(env.service.close(env.ctx('caixa-1'), shift.id, { informed: [{ method: 'dinheiro', informedCents: 4000 }], previewHash: blind.previewHash, idempotencyKey: key() })))
      .toMatchObject({ code: 'POS_SHIFT_NOT_CLOSING', statusCode: 409 });
    await env.service.startClosing(env.ctx('caixa-1'), shift.id, key());
    const preview = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    expect(preview.lines).toEqual([{ method: 'dinheiro', expectedCents: null }]);
    const closed = await env.service.close(env.ctx('caixa-1'), shift.id, { informed: [{ method: 'dinheiro', informedCents: 4000 }], previewHash: preview.previewHash, idempotencyKey: key() });
    expect(closed.closing.lines).toEqual([{ method: 'dinheiro', expectedCents: 4000, informedCents: 4000, differenceCents: 0, justification: null }]);
  });
});

describe('F5-D2: reabrir e aceitar divergência (pos.approve)', () => {
  it('reabrir mantém o fechamento anterior no histórico (closing_seq 1 e 2, evento com motivo e aprovador)', async () => {
    const env = setup();
    const shift = await openShift(env);
    await closeWith(env, shift.id, [{ method: 'dinheiro', informedCents: 10000 }]);
    const detail = await env.service.get(env.ctx('gerente-1'), shift.id);
    expect(detail.closing?.closingSeq).toBe(1);
    const reopened = await env.service.reopen(env.ctx('gerente-1'), shift.id, { reason: 'Recontagem pedida pela gerente', previewHash: detail.reopenPreviewHash!, idempotencyKey: key() });
    expect(reopened.shift).toMatchObject({ status: 'aberto', expectedAmountCents: null, informedAmountCents: null, differenceCents: null, closedAt: null, closingSeq: 1 });
    await closeWith(env, shift.id, [{ method: 'dinheiro', informedCents: 10050, justification: 'Sobra encontrada na recontagem' }]);
    const history = await env.service.history(env.ctx('gerente-1'), shift.id);
    expect(history.closings.map((closing) => [closing.closingSeq, closing.lines[0]!.informedCents])).toEqual([[1, 10000], [2, 10050]]);
    expect(history.events.map((event) => event.eventType)).toEqual(['aberto', 'fechamento', 'reabertura', 'fechamento']);
    expect(history.events[2]).toMatchObject({ closingSeq: 1, reason: 'Recontagem pedida pela gerente', approvedBy: 'gerente-1', payload: { fechamentoQueDeixaDeValer: 1 } });
    expect(env.audits.map((event) => event.action)).toContain('pos.shift.reopened');
  });

  it('reabrir turno que não é o último do terminal → 409 POS_SHIFT_REOPEN_NOT_LATEST; turno aberto → 409 POS_SHIFT_NOT_CLOSED; hash velho → 409', async () => {
    const env = setup();
    const first = await openShift(env);
    await closeWith(env, first.id, [{ method: 'dinheiro', informedCents: 10000 }]);
    const firstDetail = await env.service.get(env.ctx('gerente-1'), first.id);
    const second = await openShift(env, 'caixa-2', 0);
    expect(await failure(env.service.reopen(env.ctx('gerente-1'), first.id, { reason: 'Quero corrigir o primeiro', previewHash: firstDetail.reopenPreviewHash!, idempotencyKey: key() })))
      .toMatchObject({ code: 'POS_SHIFT_REOPEN_NOT_LATEST', statusCode: 409 });
    const secondDetail = await env.service.get(env.ctx('gerente-1'), second.id);
    expect(secondDetail.reopenPreviewHash).toBeNull();
    expect(await failure(env.service.reopen(env.ctx('gerente-1'), second.id, { reason: 'Turno ainda aberto aqui', previewHash: 'x'.repeat(64), idempotencyKey: key() })))
      .toMatchObject({ code: 'POS_SHIFT_NOT_CLOSED', statusCode: 409 });
    await closeWith(env, second.id, [{ method: 'dinheiro', informedCents: 0 }], 'caixa-2');
    expect(await failure(env.service.reopen(env.ctx('gerente-1'), second.id, { reason: 'Hash da prévia antiga', previewHash: secondDetail.reopenPreviewHash ?? 'x', idempotencyKey: key() })))
      .toMatchObject({ code: 'POS_SHIFT_PREVIEW_STALE' });
    expect(await failure(env.service.reopen(env.ctx('gerente-1'), second.id, { reason: 'curto', previewHash: 'x', idempotencyKey: key() }))).toMatchObject({ code: 'POS_SHIFT_REASON_REQUIRED', statusCode: 422 });
  });

  it('aceitar divergência grava o evento e não muda os números nem o estado; aceitar de novo → 409; turno sem divergência → 409', async () => {
    const env = setup();
    const shift = await openShift(env);
    await closeWith(env, shift.id, [{ method: 'dinheiro', informedCents: 9000, justification: 'Faltou dinheiro na gaveta' }]);
    const before = env.memory.rawShift(shift.id)!;
    const detail = await env.service.get(env.ctx('gerente-1'), shift.id);
    await env.service.acceptDivergence(env.ctx('gerente-1'), shift.id, { reason: 'Diferença conferida com o operador', previewHash: detail.acceptDivergencePreviewHash!, idempotencyKey: key() });
    expect(env.memory.rawShift(shift.id)).toEqual(before);
    expect(env.memory.rawEvents().at(-1)).toMatchObject({ eventType: 'divergencia_aceita', closingSeq: 1, approvedBy: 'gerente-1' });
    expect((await env.service.get(env.ctx('gerente-1'), shift.id)).divergenceAccepted).toBe(true);
    expect(await failure(env.service.acceptDivergence(env.ctx('gerente-1'), shift.id, { reason: 'Aceitando de novo, por engano', previewHash: detail.acceptDivergencePreviewHash!, idempotencyKey: key() })))
      .toMatchObject({ code: 'POS_SHIFT_DIVERGENCE_ALREADY_ACCEPTED' });
    const other = setup();
    const balanced = await openShift(other);
    await closeWith(other, balanced.id, [{ method: 'dinheiro', informedCents: 10000 }]);
    expect(await failure(other.service.acceptDivergence(other.ctx('gerente-1'), balanced.id, { reason: 'Não há divergência aqui', previewHash: 'x', idempotencyKey: key() })))
      .toMatchObject({ code: 'POS_SHIFT_NOT_DIVERGENT' });
  });
});

describe('F5-D2: "só os seus" sob a trava', () => {
  it('operador só fecha o próprio turno: o de outro → 404 (API nova) ou 403 ACCESS_OWN_ONLY (rotas antigas); nada gravado', async () => {
    const env = setup();
    const shift = await openShift(env, 'caixa-1');
    const preview = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    const input = { informed: [{ method: 'dinheiro' as const, informedCents: 10000 }], previewHash: preview.previewHash, idempotencyKey: key() };
    expect(await failure(env.service.close(env.ctx('caixa-2', { ownerOnly: true }), shift.id, input))).toMatchObject({ code: 'POS_SHIFT_NOT_FOUND', statusCode: 404 });
    expect(await failure(env.service.close(env.ctx('caixa-2', { ownerOnly: true, foreignShift: 'forbidden' }), shift.id, input))).toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await env.service.current(env.ctx('caixa-2', { ownerOnly: true }), env.terminal.id)).toBeNull();
    expect(env.memory.rawLines()).toEqual([]);
    await expect(env.service.close(env.ctx('caixa-1', { ownerOnly: true }), shift.id, input)).resolves.toMatchObject({ shift: { status: 'fechado' } });
  });
});

describe('F5-D2: guarda de pendência offline (porta da D6)', () => {
  it('a guarda é chamada antes de gravar o fechamento; recusando → 409 POS_SHIFT_HAS_PENDING_SYNC e nada gravado; forçar com pos.approve e prévia fecha e registra os aparelhos', async () => {
    const report: ShiftGuardReport = { allowed: false, devices: [{ deviceId: 'tablet-1', pendingCount: 3, lastHeartbeatAt: '2026-12-13T11:50:00.000Z', oldestSoldAt: '2026-12-13T11:00:00.000Z' }] };
    const check = vi.fn(async () => report);
    const env = setup({ guard: { check } });
    const shift = await openShift(env);
    const preview = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    expect(preview.guard).toEqual(report);
    check.mockClear();
    const error = await failure(env.service.close(env.ctx('caixa-1'), shift.id, { informed: [{ method: 'dinheiro', informedCents: 10000 }], previewHash: preview.previewHash, idempotencyKey: key() }));
    expect(error).toMatchObject({ code: 'POS_SHIFT_HAS_PENDING_SYNC', statusCode: 409, details: { devices: report.devices } });
    expect(check).toHaveBeenCalledTimes(1);
    expect(env.memory.rawLines()).toEqual([]);
    expect(await failure(env.service.forceClose(env.ctx('gerente-1'), shift.id, { reason: 'Tablet quebrado, vendas lançadas à mão', previewHash: preview.previewHash, idempotencyKey: key(), informed: [{ method: 'dinheiro', informedCents: 10000 }] })))
      .toMatchObject({ code: 'POS_SHIFT_PREVIEW_STALE' });
    const forced = await env.service.forceClose(env.ctx('gerente-1'), shift.id, {
      reason: 'Tablet quebrado, vendas lançadas à mão', previewHash: preview.forceClosePreviewHash, idempotencyKey: key(), informed: [{ method: 'dinheiro', informedCents: 10000 }],
    });
    expect(forced.shift.status).toBe('fechado');
    expect(env.memory.rawEvents().at(-1)).toMatchObject({ eventType: 'fechamento_forcado', approvedBy: 'gerente-1', closingSeq: 1, payload: { aparelhos: report.devices } });
    expect(env.audits.at(-1)?.action).toBe('pos.shift.force_closed');
  });
});

describe('F5-D2: devolução em dinheiro ao cancelar venda (turno ATUAL do terminal, ADR-0008 §2.2/§2.3)', () => {
  it('sem turno aberto → 409 POS_SHIFT_REQUIRED; em fechamento → 409 POS_SHIFT_CLOSING; acima do disponível → 409; com turno aberto, o estorno vai para ele e o fechamento antigo não muda', async () => {
    const env = setup();
    const original = await openShift(env, 'caixa-1', 1000);
    const sale = env.memory.addSale(scope, { shiftId: original.id, payments: [{ method: 'dinheiro', amountCents: 2000 }] });
    await closeWith(env, original.id, [{ method: 'dinheiro', informedCents: 3000 }]);
    const linesBefore = env.memory.rawLines();
    const refund = (amountCents: number) => env.service.refundCashForCancellationIn(undefined, env.ctx('dono-1'), { originalShiftId: original.id, saleId: sale, amountCents, reason: 'Cliente desistiu', operator: 'Gerente' });
    expect(await failure(refund(2000))).toMatchObject({ code: 'POS_SHIFT_REQUIRED', statusCode: 409 });
    const current = await openShift(env, 'caixa-2', 1500);
    await env.service.startClosing(env.ctx('caixa-2'), current.id, key());
    expect(await failure(refund(2000))).toMatchObject({ code: 'POS_SHIFT_CLOSING' });
    await env.service.cancelClosing(env.ctx('caixa-2'), current.id, key());
    expect(await failure(refund(2000))).toMatchObject({ code: 'POS_CASH_INSUFFICIENT', details: { availableCents: 1500 } });
    const done = await refund(1500);
    expect(done.shiftId).toBe(current.id);
    expect(env.memory.rawMovements().filter((movement) => (movement.type as string) === 'cancelamento')).toEqual([expect.objectContaining({ shiftId: current.id, amountCents: 1500 })]);
    expect(env.memory.rawLines()).toEqual(linesBefore);
    expect(env.memory.rawShift(original.id)).toMatchObject({ status: 'fechado', expectedAmountCents: 3000 });
    // R-F5-10: UM evento estorno_venda no turno atual, com a venda, o valor, quem cancelou e a chave; repetir não duplica.
    const refundEvents = () => env.memory.rawEvents().filter((event) => event.eventType === 'estorno_venda');
    expect(refundEvents()).toEqual([expect.objectContaining({
      registerId: current.id, amountCents: 1500, cashMovementId: done.movement.id, createdBy: 'dono-1', idempotencyKey: `pos-estorno-venda:${sale}`,
      payload: expect.objectContaining({ saleId: sale, turnoOriginal: original.id }),
    })]);
    const again = await refund(1500);
    expect(again.movement.id).toBe(done.movement.id);
    expect(refundEvents()).toHaveLength(1);
    expect(env.memory.rawMovements().filter((movement) => (movement.type as string) === 'cancelamento')).toHaveLength(1);
    expect(await failure(refund(1400))).toMatchObject({ code: 'POS_SHIFT_IDEMPOTENCY_CONFLICT' });
  });

  it('junção O4 (conferência do relato da D3): venda mista do turno A cancelada no turno B — B só conta o DINHEIRO devolvido; o cartão não entra em nenhuma forma de B; A fechado não é recalculado', async () => {
    const env = setup();
    const original = await openShift(env, 'caixa-1', 1000);
    const sale = env.memory.addSale(scope, { shiftId: original.id, payments: [{ method: 'dinheiro', amountCents: 2000 }, { method: 'credito', amountCents: 3000 }] });
    await closeWith(env, original.id, [{ method: 'dinheiro', informedCents: 3000 }, { method: 'credito', informedCents: 3000 }]);
    const linesBefore = env.memory.rawLines();
    const current = await openShift(env, 'caixa-2', 5000);
    env.memory.cancelSale(scope, sale, current.id);
    // B: dinheiro = 5000 − 2000 (o dinheiro devolvido); nenhuma linha de crédito (o estorno do cartão não passa pela gaveta).
    const preview = await env.service.closingPreview(env.ctx('caixa-2'), current.id);
    expect(preview.lines).toEqual([{ method: 'dinheiro', expectedCents: 3000 }]);
    // A: o fechamento gravado não muda e o turno não é recalculado enquanto houver um turno depois dele no terminal.
    expect(env.memory.rawLines()).toEqual(linesBefore);
    expect(await failure(env.service.closingPreview(env.ctx('caixa-1'), original.id))).toMatchObject({ code: 'POS_SHIFT_CLOSED' });
    const closingSeq = 1;
    const shiftA = env.memory.rawShift(original.id)!;
    const { approvalPreviewHash } = await import('../api/src/pos/shifts/closing.js');
    const reopenHash = approvalPreviewHash('reabrir', { shiftId: original.id, version: shiftA.version, status: shiftA.status, closingSeq });
    expect(await failure(env.service.reopen(env.ctx('dono-1'), original.id, { reason: 'Conferir de novo o turno', previewHash: reopenHash, idempotencyKey: key('reabrir') })))
      .toMatchObject({ code: 'POS_SHIFT_REOPEN_NOT_LATEST' });
  });
});

describe('F5-D2: caminho antigo (rotas /api/pos/registers*)', () => {
  it('fechamento antigo conta só o dinheiro, lista as formas não conferidas e grava a justificativa do sistema quando não há observação', async () => {
    const env = setup();
    const shift = await env.service.legacyOpen(env.ctx('caixa-1', { foreignShift: 'forbidden' }), { businessUnitId: 'loja-1', operator: 'Caixa', initialAmountCents: 1000 });
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'pix', amountCents: 700 }] });
    const closed = await env.service.legacyClose(env.ctx('caixa-1', { foreignShift: 'forbidden' }), shift.id, { informedCashCents: 900 });
    expect(closed).toMatchObject({ status: 'divergente', expectedAmountCents: 1000, informedAmountCents: 900, differenceCents: -100, closingSeq: 1 });
    expect(env.memory.rawLines().map((line) => [line.method, line.justification])).toEqual([['dinheiro', 'Caixa antigo: diferença registrada sem justificativa informada.']]);
    expect(env.memory.rawEvents().at(-1)!.payload).toMatchObject({ origem: 'caminho_antigo', formasNaoConferidas: [{ forma: 'pix', esperado: 700 }] });
    // Reabrir pelo caminho antigo guarda o fechamento e usa o motivo do sistema.
    const reopened = await env.service.legacyReopen(env.ctx('gerente-1', { foreignShift: 'forbidden' }), shift.id);
    expect(reopened).toMatchObject({ status: 'aberto', expectedAmountCents: null });
    expect(env.memory.rawLines()).toHaveLength(1);
    expect(env.memory.rawEvents().at(-1)).toMatchObject({ eventType: 'reabertura', approvedBy: 'gerente-1', closingSeq: 1 });
  });
});

describe('Correção O8 (P-D7-a): resumo de vendas do turno vindo do servidor', () => {
  it('soma só as não canceladas, conta as canceladas à parte, centavos inteiros e ticket médio com meio para o par', async () => {
    const env = setup();
    const shift = await openShift(env);
    // 1000,50 → par (1000); a cancelada (5000) fica fora do total e do ticket médio.
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'dinheiro', amountCents: 1000 }], totalCents: 1000 });
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'pix', amountCents: 1001 }], totalCents: 1001 });
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'credito', amountCents: 5000 }], totalCents: 5000, status: 'cancelada' });
    const detail = await env.service.get(env.ctx('caixa-1'), shift.id);
    expect(detail.shift.summary).toEqual({ salesCount: 2, canceledCount: 1, totalSoldCents: 2001, averageTicketCents: 1000 });
    const current = await env.service.current(env.ctx('caixa-1'), env.terminal.id);
    expect(current?.summary).toEqual({ salesCount: 2, canceledCount: 1, totalSoldCents: 2001, averageTicketCents: 1000 });
    for (const value of Object.values(detail.shift.summary!)) expect(Number.isSafeInteger(value)).toBe(true);
    // 1001,50 → par (1002).
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'pix', amountCents: 1004 }], totalCents: 1004 });
    expect((await env.service.get(env.ctx('caixa-1'), shift.id)).shift.summary).toEqual({ salesCount: 3, canceledCount: 1, totalSoldCents: 3005, averageTicketCents: 1002 });
  });

  it('turno sem venda → zeros; o total usa o valor da venda (troco não entra)', async () => {
    const env = setup();
    const shift = await openShift(env);
    expect((await env.service.get(env.ctx('caixa-1'), shift.id)).shift.summary).toEqual({ salesCount: 0, canceledCount: 0, totalSoldCents: 0, averageTicketCents: 0 });
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'dinheiro', amountCents: 2000 }], changeCents: 500, totalCents: 1500 });
    expect((await env.service.get(env.ctx('caixa-1'), shift.id)).shift.summary).toEqual({ salesCount: 1, canceledCount: 0, totalSoldCents: 1500, averageTicketCents: 1500 });
  });

  it('"só os seus": turno de outro operador → 404 (sem resumo); o turno atual de outro volta nenhum; outro turno não entra na soma', async () => {
    const env = setup();
    const shift = await openShift(env);
    env.memory.addSale(scope, { shiftId: shift.id, payments: [{ method: 'pix', amountCents: 700 }], totalCents: 700 });
    const other = env.memory.seedTerminal(scope, { businessUnitId: 'loja-1' });
    const second = (await env.service.open(env.ctx('caixa-2'), { terminalId: other.id, initialAmountCents: 0, operator: 'Outra' }, key())).shift;
    env.memory.addSale(scope, { shiftId: second.id, payments: [{ method: 'pix', amountCents: 9900 }], totalCents: 9900 });
    expect(await failure(env.service.get(env.ctx('caixa-2', { ownerOnly: true }), shift.id))).toMatchObject({ code: 'POS_SHIFT_NOT_FOUND', statusCode: 404 });
    expect(await env.service.current(env.ctx('caixa-2', { ownerOnly: true }), env.terminal.id)).toBeNull();
    expect((await env.service.get(env.ctx('caixa-1', { ownerOnly: true }), shift.id)).shift.summary).toEqual({ salesCount: 1, canceledCount: 0, totalSoldCents: 700, averageTicketCents: 700 });
  });
});
