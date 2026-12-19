import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { posShiftRouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-turno.js';
import { GUARD_STALE_MS, createShiftCloseGuard, decideShiftGuard, postgresShiftCloseGuard } from '../api/src/pos/offline-sync/index.js';
import { ShiftService, inMemoryShiftBackend, postgresShiftBackend } from '../api/src/pos/shifts/index.js';

import type { DatabaseService } from '../api/src/database/index.js';
import type { PosDeviceRow } from '../api/src/pos/offline-sync/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';

/*
 * F5-D6 (ADR-0008 §2.9): a guarda REAL do fechamento. Com a venda offline ligada, recusa o fechamento (409 POS_SHIFT_HAS_PENDING_SYNC)
 * se algum aparelho ativo do terminal do turno tiver pending_count > 0 no último heartbeat OU estiver sem notícia há mais de 5 minutos
 * (ou nunca mandou heartbeat); offline desligado → libera. Forçar: pos.approve, motivo e prévia com a lista (o hash inclui
 * pending_count e last_heartbeat_at); evento fechamento_forcado com os aparelhos.
 */
const NOW = new Date('2026-12-14T13:00:00.000Z');
const scope = { tenantId: 'tenant-d6', companyId: 'empresa-a', businessUnitIds: ['loja-1'] };

const device = (terminalId: string, extra: Partial<PosDeviceRow> = {}): PosDeviceRow => ({
  id: randomUUID(), deviceId: randomUUID(), terminalId, businessUnitId: null, active: true, lastHeartbeatAt: new Date(NOW.getTime() - 30_000).toISOString(),
  pendingCount: 0, oldestSoldAt: null, createdAt: NOW.toISOString(), createdBy: 'caixa-1', deactivatedAt: null, deactivatedBy: null, ...extra,
});

function setup(state: { enabled: boolean; devices: PosDeviceRow[] }) {
  const now = () => NOW;
  const backend = inMemoryShiftBackend({ now });
  const guard = createShiftCloseGuard<unknown>({
    settings: async () => ({ offlineSalesEnabled: state.enabled }),
    devicesOfTerminal: async (_tx, _scope, terminalId) => state.devices.filter((row) => row.terminalId === terminalId),
  }, now);
  const service = new ShiftService(backend, { now, guard });
  const ctx = (actorId: string, extra: Partial<PosActorContext> = {}): PosActorContext => ({ scope, actorId, ownerOnly: false, foreignShift: 'not_found', ...extra });
  const terminal = backend.memory.seedTerminal(scope, { businessUnitId: 'loja-1' });
  return { service, ctx, terminal, memory: backend.memory };
}

async function failure(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  return promise.then(() => { throw new Error('esperava erro'); }, (error: { code?: string; statusCode?: number }) => error);
}

async function openAndPreview(env: ReturnType<typeof setup>) {
  const shift = (await env.service.open(env.ctx('caixa-1'), { terminalId: env.terminal.id, initialAmountCents: 10000, operator: 'Caixa 1' }, `abrir-${randomUUID()}`)).shift;
  return { shift, preview: await env.service.closingPreview(env.ctx('caixa-1'), shift.id) };
}

describe('F5-D6: decisão da guarda (pura)', () => {
  it('offline desligado libera; sem aparelhos libera; aparelho inativo não conta', () => {
    const terminal = randomUUID();
    expect(decideShiftGuard({ offlineSalesEnabled: false, devices: [device(terminal, { pendingCount: 9 })], now: NOW })).toEqual({ allowed: true, devices: [] });
    expect(decideShiftGuard({ offlineSalesEnabled: true, devices: [], now: NOW })).toEqual({ allowed: true, devices: [] });
    expect(decideShiftGuard({ offlineSalesEnabled: true, devices: [device(terminal, { active: false, pendingCount: 4 })], now: NOW }).allowed).toBe(true);
  });

  it('pending_count > 0 bloqueia; heartbeat de exatamente 5 min libera e de mais de 5 min bloqueia; nunca mandou heartbeat bloqueia', () => {
    const terminal = randomUUID();
    const pending = device(terminal, { pendingCount: 3, oldestSoldAt: '2026-12-14T12:00:00.000Z' });
    expect(decideShiftGuard({ offlineSalesEnabled: true, devices: [pending], now: NOW })).toEqual({
      allowed: false, devices: [{ deviceId: pending.deviceId, pendingCount: 3, lastHeartbeatAt: pending.lastHeartbeatAt, oldestSoldAt: '2026-12-14T12:00:00.000Z' }],
    });
    const edge = device(terminal, { lastHeartbeatAt: new Date(NOW.getTime() - GUARD_STALE_MS).toISOString() });
    expect(decideShiftGuard({ offlineSalesEnabled: true, devices: [edge], now: NOW }).allowed).toBe(true);
    const stale = device(terminal, { lastHeartbeatAt: new Date(NOW.getTime() - GUARD_STALE_MS - 1000).toISOString() });
    expect(decideShiftGuard({ offlineSalesEnabled: true, devices: [edge, stale], now: NOW })).toMatchObject({ allowed: false, devices: [{ deviceId: stale.deviceId }] });
    const silent = device(terminal, { lastHeartbeatAt: null });
    expect(decideShiftGuard({ offlineSalesEnabled: true, devices: [silent], now: NOW })).toMatchObject({ allowed: false, devices: [{ deviceId: silent.deviceId, lastHeartbeatAt: null }] });
  });

  it('a lista vem em ordem estável (deviceId) para o previewHash não mudar à toa', () => {
    const terminal = randomUUID();
    const rows = [device(terminal, { pendingCount: 1 }), device(terminal, { pendingCount: 2 }), device(terminal, { pendingCount: 3 })];
    const one = decideShiftGuard({ offlineSalesEnabled: true, devices: rows, now: NOW });
    const two = decideShiftGuard({ offlineSalesEnabled: true, devices: [...rows].reverse(), now: NOW });
    expect(one).toEqual(two);
    expect(one.devices.map((row) => row.deviceId)).toEqual([...rows.map((row) => row.deviceId)].sort());
  });
});

describe('F5-D6: fechamento com a guarda real', () => {
  it('turno com pendência não fecha; forçar exige approve (aprovar empresa inteira), motivo e a prévia com a lista', async () => {
    const state = { enabled: true, devices: [] as PosDeviceRow[] };
    const env = setup(state);
    state.devices.push(device(env.terminal.id, { pendingCount: 2, oldestSoldAt: '2026-12-14T12:10:00.000Z' }));
    const { shift, preview } = await openAndPreview(env);
    expect(preview.guard.allowed).toBe(false);
    const refused = await failure(env.service.close(env.ctx('caixa-1'), shift.id, { informed: [{ method: 'dinheiro', informedCents: 10000 }], previewHash: preview.previewHash, idempotencyKey: `fechar-${randomUUID()}` }));
    expect(refused).toMatchObject({ code: 'POS_SHIFT_HAS_PENDING_SYNC', statusCode: 409, details: { devices: [expect.objectContaining({ pendingCount: 2 })] } });
    expect(env.memory.rawEvents().some((event) => event.eventType === 'fechamento')).toBe(false);
    // Forçar usa o hash que inclui o que a guarda acusou; o hash comum não serve.
    expect(await failure(env.service.forceClose(env.ctx('gerente-1'), shift.id, { reason: 'Tablet descarregado, vendas conferidas à mão', previewHash: preview.previewHash, idempotencyKey: `forcar-${randomUUID()}`, informed: [{ method: 'dinheiro', informedCents: 10000 }] })))
      .toMatchObject({ code: 'POS_SHIFT_PREVIEW_STALE' });
    const forced = await env.service.forceClose(env.ctx('gerente-1'), shift.id, {
      reason: 'Tablet descarregado, vendas conferidas à mão', previewHash: preview.forceClosePreviewHash, idempotencyKey: `forcar-${randomUUID()}`, informed: [{ method: 'dinheiro', informedCents: 10000 }],
    });
    expect(forced.shift.status).toBe('fechado');
    const event = env.memory.rawEvents().find((row) => row.eventType === 'fechamento_forcado')!;
    expect(event.payload).toMatchObject({ aparelhos: [expect.objectContaining({ pendingCount: 2 })] });
    // A rota de forçar exige caixa: aprovar (pos.approve).
    // A decisão inteira (recurso E ação), não só a palavra `approve` em algum campo.
    expect(posShiftRouteAccess.routes['POST /api/pos/v2/shifts/:id/force-close']).toMatchObject({ kind: 'profile', checks: [['pos', 'approve']], probe: 'deny' });
  });

  it('aparelho sem heartbeat há mais de 5 min bloqueia o fechamento; voltar a dar notícia sem pendência libera', async () => {
    const state = { enabled: true, devices: [] as PosDeviceRow[] };
    const env = setup(state);
    const tablet = device(env.terminal.id, { lastHeartbeatAt: '2026-12-14T12:50:00.000Z' });
    state.devices.push(tablet);
    const { shift, preview } = await openAndPreview(env);
    expect(await failure(env.service.close(env.ctx('caixa-1'), shift.id, { informed: [{ method: 'dinheiro', informedCents: 10000 }], previewHash: preview.previewHash, idempotencyKey: `fechar-${randomUUID()}` })))
      .toMatchObject({ code: 'POS_SHIFT_HAS_PENDING_SYNC' });
    tablet.lastHeartbeatAt = '2026-12-14T12:59:30.000Z';
    const fresh = await env.service.closingPreview(env.ctx('caixa-1'), shift.id);
    expect(fresh.guard).toEqual({ allowed: true, devices: [] });
    await expect(env.service.close(env.ctx('caixa-1'), shift.id, { informed: [{ method: 'dinheiro', informedCents: 10000 }], previewHash: fresh.previewHash, idempotencyKey: `fechar-${randomUUID()}` }))
      .resolves.toMatchObject({ shift: { status: 'fechado' } });
  });

  it('aparelho de OUTRO terminal não bloqueia; offline desligado libera mesmo com pendência', async () => {
    const state = { enabled: true, devices: [] as PosDeviceRow[] };
    const env = setup(state);
    state.devices.push(device(randomUUID(), { pendingCount: 5 }));
    const { preview } = await openAndPreview(env);
    expect(preview.guard.allowed).toBe(true);
    state.enabled = false;
    state.devices.push(device(env.terminal.id, { pendingCount: 5 }));
    expect((await env.service.closingPreview(env.ctx('caixa-1'), preview.shift.id)).guard.allowed).toBe(true);
  });

  it('a ligação: o backend Postgres do turno usa a guarda real (sem dependência de quem monta o serviço)', () => {
    const backend = postgresShiftBackend({} as DatabaseService);
    expect(backend.closeGuard).toBe(postgresShiftCloseGuard);
    // Em memória continua sem guarda (a D2 testa a porta com a implementação que libera).
    expect(inMemoryShiftBackend().closeGuard).toBeUndefined();
  });
});
