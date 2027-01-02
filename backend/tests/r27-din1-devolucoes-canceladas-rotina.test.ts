import { afterEach, describe, expect, it, vi } from 'vitest';

import { CANCELLED_RETURNS_BATCH, CancelledReturnsService } from '../api/src/fiscal/settlement/index.js';
import { reversalPosting } from '../api/src/finance/period-lock/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ReturnCancellationTotals } from '../api/src/finance/returns/return-cancellation.service.js';
import type { CancelledReturnNote, CancelledReturnsBackend } from '../api/src/fiscal/settlement/index.js';

/* R27 DIN-1: a rotina das devoluções já canceladas (prévia, confirmação, limite por vez) e as rotas dela. O Postgres real está em f6-vendas-devolucoes e r27-din1-devolucao-cancelada. */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const totals = (values: Partial<ReturnCancellationTotals> = {}): ReturnCancellationTotals => ({ reversedCents: 0, cancelledCreditCents: 0, usedCreditCents: 0, blockedCents: 0, ...values });
const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const note = (index: number): CancelledReturnNote => ({ fiscalDocumentId: uuid(index), originalDocumentId: uuid(900_000 + index), number: String(index), series: '1', documentCents: 10_001, cancelledOn: '2026-12-15' });

function fake(count: number, each = totals({ reversedCents: 7_001, usedCreditCents: 3_000 })) {
  const left = new Map(Array.from({ length: count }, (_unused, index) => [uuid(index + 1), each]));
  const calls: string[] = [];
  const backend: CancelledReturnsBackend = {
    notes: async (_tx, _scope, { after, limit }) => { const from = after === null ? 0 : Number(after.slice(-12)); return [...Array(count).keys()].map((index) => note(index + 1)).slice(from, from + limit); },
    transaction: (_scope, work) => work('tx'),
    auditTransaction: () => undefined,
    cancellations: {
      plan: async (_tx, _scope, id) => left.get(id) ?? totals(),
      lock: async (_tx, _scope, ids) => { calls.push(`trava:${ids.length}`); },
      undoReturn: async (_tx, _scope, input) => { calls.push(`desfaz:${input.fiscalDocumentId}:${input.happenedOn}:${input.cancelledBy}`); const done = left.get(input.fiscalDocumentId)!; left.delete(input.fiscalDocumentId); return done; },
    },
  };
  return { backend, left, calls };
}

describe('R27 DIN-1: rotina das notas de devolução já canceladas', () => {
  it('a prévia não grava, soma por tipo e só lista o que falta', async () => {
    const { backend, left, calls } = fake(3);
    left.delete(uuid(2));
    const preview = await new CancelledReturnsService(backend).preview(SCOPE);
    expect(preview.items.map((item) => item.fiscalDocumentId)).toEqual([uuid(1), uuid(3)]);
    expect(preview.totals).toEqual(totals({ reversedCents: 14_002, usedCreditCents: 6_000 }));
    expect(calls).toEqual([]);
  });

  it('confirma aquela prévia: trava tudo antes, usa o dia do cancelamento e registra uma vez; repetir ou mudar no meio → 409 sem gravar', async () => {
    const { backend, left, calls } = fake(2);
    const service = new CancelledReturnsService(backend);
    const events: AuditEvent[] = [];
    const context = { scope: SCOPE, actorId: 'gestora', audit: async (event: AuditEvent) => { events.push(event); } };
    const { previewHash } = await service.preview(SCOPE);
    left.set(uuid(2), totals({ usedCreditCents: 10_001 }));
    await expect(service.fix(context, previewHash)).rejects.toMatchObject({ code: 'FINANCE_CANCELLED_RETURNS_CHANGED', statusCode: 409 });
    expect(calls).toEqual([]);
    const fresh = await service.preview(SCOPE);
    expect(await service.fix(context, fresh.previewHash)).toEqual({ notes: 2, totals: totals({ reversedCents: 7_001, usedCreditCents: 13_001 }) });
    expect(calls).toEqual(['trava:2', `desfaz:${uuid(1)}:2026-12-15:gestora`, `desfaz:${uuid(2)}:2026-12-15:gestora`]);
    expect(events).toMatchObject([{ action: 'finance.cancelled_returns.fix', after: { notes: [uuid(1), uuid(2)], usedCreditCents: 13_001 } }]);
    await expect(service.fix(context, fresh.previewHash)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('mudou enquanto esperava a trava → 409 e nada é desfeito', async () => {
    const { backend, left, calls } = fake(1);
    const service = new CancelledReturnsService({ ...backend, cancellations: { ...backend.cancellations, lock: async () => { left.set(uuid(1), totals({ usedCreditCents: 10_001 })); } } });
    const { previewHash } = await service.preview(SCOPE);
    await expect(service.fix({ scope: SCOPE, actorId: 'gestora', audit: async () => undefined }, previewHash)).rejects.toMatchObject({ statusCode: 409 });
    expect(calls).toEqual([]);
  });

  it('no máximo 100 por vez, e avisa que há mais', async () => {
    const preview = await new CancelledReturnsService(fake(CANCELLED_RETURNS_BATCH + 1).backend).preview(SCOPE);
    expect([preview.items.length, preview.more]).toEqual([CANCELLED_RETURNS_BATCH, true]);
    expect((await new CancelledReturnsService(fake(CANCELLED_RETURNS_BATCH).backend).preview(SCOPE)).more).toBe(false);
  });
});

describe('R27 DIN-1: data do que desfaz um fato que chegou depois', () => {
  const base = { originalDate: '2025-12-20', today: '2026-02-03' };
  it.each([
    ['cancelada em janeiro aberto: o dia do cancelamento', { ...base, closedThrough: '2025-12-31', happenedOn: '2026-01-08' }, { date: '2026-01-08', factDate: null }],
    ['janeiro fechado: hoje, com o dia verdadeiro na pendência', { ...base, closedThrough: '2026-01-31', happenedOn: '2026-01-08' }, { date: '2026-02-03', factDate: '2026-01-08' }],
    ['dia do fato no futuro: hoje', { ...base, closedThrough: null, happenedOn: '2026-02-10' }, { date: '2026-02-03', factDate: null }],
    ['nunca antes do original', { ...base, originalDate: '2026-01-20', closedThrough: null, happenedOn: '2026-01-08' }, { date: '2026-01-20', factDate: null }],
    ['outra regra, mês da devolução aberto: o dia da devolução', { ...base, closedThrough: null, happenedOn: '2026-01-08', rule: 'data_original' as const }, { date: '2025-12-20', factDate: null }],
    ['outra regra, mês da devolução fechado: o dia do cancelamento', { ...base, closedThrough: '2025-12-31', happenedOn: '2026-01-08', rule: 'data_original' as const }, { date: '2026-01-08', factDate: null }],
  ])('%s', (_name, input, expected) => expect(reversalPosting(input)).toEqual(expected));
});

describe('R27 DIN-1: rotas /api/finance/cancelled-returns', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => { vi.restoreAllMocks(); while (closers.length) await closers.pop()!(); });

  it('quem aprova vê e confirma; corpo fora do contrato → 400; prévia velha → 409; perfil sem aprovar → 403', async () => {
    const { backend } = fake(1);
    const events: AuditEvent[] = [];
    const context = await buildTestApp({}, { ...accessTestMemberData(), financeCancelledReturns: { backend, audit: { record: async (_request, event) => { events.push(event); } } } });
    await context.app.ready();
    closers.push(() => context.close());
    const url = '/api/finance/cancelled-returns';
    const seen = await sendAs(context.app, 'dono-1', { method: 'GET', url });
    expect(seen.statusCode, seen.body).toBe(200);
    const { previewHash, items } = JSON.parse(seen.body).data;
    expect(items).toMatchObject([{ number: '1', cancelledOn: '2026-12-15', totals: { reversedCents: 7_001, usedCreditCents: 3_000 } }]);
    const fix = (payload: unknown, actor: 'dono-1' | 'leitura-1' = 'dono-1') => sendAs(context.app, actor, { method: 'POST', url: `${url}/fix`, payload: payload as object });
    expect((await fix({ previewHash, outro: 1 })).statusCode).toBe(400);
    expect((await fix({ previewHash }, 'leitura-1')).statusCode).toBe(403);
    const stale = await fix({ previewHash: 'f'.repeat(64) });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'FINANCE_CANCELLED_RETURNS_CHANGED']);
    const done = await fix({ previewHash });
    expect(done.statusCode, done.body).toBe(200);
    expect(JSON.parse(done.body).data).toEqual({ notes: 1, totals: totals({ reversedCents: 7_001, usedCreditCents: 3_000 }) });
    expect(events.map((event) => event.action)).toEqual(['finance.cancelled_returns.fix']);
  });
});
