import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { paymentBatchesRouteAccess } from '../api/src/access-control/route-inventory/f3-lotes.js';
import { defaultCategoryId } from '../api/src/finance/setup/index.js';
import { batchWorld, buildBatchesApp } from './helpers/payment-batches-fixtures.js';

import type { FastifyInstance } from 'fastify';

/*
 * F3-FIX11 item 2 (pedidos da tela de lotes, F3-I6 §5):
 *   1. nome de quem decidiu (`approverName`) e de quem montou/alterou (`createdByName`, `itemsUpdatedByName`) — SÓ o nome de
 *      exibição; nome que parece e-mail não sai (null);
 *   2. `approvalsCount` em cada linha da lista de lotes;
 *   3. `partyName` (fornecedor) em cada item;
 *   4. alçadas legíveis por quem cria lote (`payment_batches.create`), sem exigir `finance_setup.view`.
 */
type Body = { data: any; error: { code: string; message: string } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

const NAMES: Record<string, string | null> = {
  'user-fin': 'Ana do Financeiro',
  'user-fin-2': 'bruno@empresa.test',
  'user-dono': 'Dona Maria',
};

async function fixture() {
  const built = await buildBatchesApp({ actorNames: async (ids) => new Map(ids.map((id) => [id, NAMES[id] ?? null])) });
  apps.push(built.app);
  const call = async (actor: string | null, method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await built.app.inject({ method, url, ...(actor ? { headers: { 'x-test-actor': actor } } : {}), ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: response.statusCode, body: response.json() as Body };
  };
  return { ...built, call };
}

describe('F3-FIX11: nomes, contagem de aprovações e alçada na tela de lotes', () => {
  it('detalhe: nome de quem montou e de quem decidiu (só nome de exibição; e-mail não sai)', async () => {
    const fx = await fixture();
    const items = [{ installmentId: await fx.payable(300_000), method: 'boleto', target: fx.boleto(300_000) },
      { installmentId: await fx.payable(500_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }];
    const created = await fx.call('financeiro', 'POST', '/api/finance/payment-batches', { bankAccountId: fx.account, scheduledFor: '2026-12-10', items, idempotencyKey: 'nomes-0001' });
    expect(created.status).toBe(201);
    expect(created.body.data.batch).toMatchObject({ createdByName: 'Ana do Financeiro', itemsUpdatedByName: 'Ana do Financeiro' });
    const id = created.body.data.batch.id as string;
    const hash = created.body.data.batch.itemsHash as string;
    await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${id}/submit`, {});
    await fx.call('financeiro2', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: hash });
    await fx.call('dono', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: hash });
    const detail = await fx.call('contador', 'GET', `/api/finance/payment-batches/${id}`);
    expect(detail.status).toBe(200);
    const byApprover = Object.fromEntries((detail.body.data.approvals as Array<{ approverId: string; approverName: string | null }>).map((row) => [row.approverId, row.approverName]));
    expect(byApprover).toEqual({ 'user-fin-2': null, 'user-dono': 'Dona Maria' });
    expect(JSON.stringify(detail.body.data)).not.toContain('bruno@empresa.test');
  });

  it('lista: approvalsCount em cada lote (andamento "1 de 2" sem abrir o painel)', async () => {
    const fx = await fixture();
    const make = async (key: string) => {
      const items = [{ installmentId: await fx.payable(600_000), method: 'boleto', target: fx.boleto(600_000) }];
      return (await fx.call('financeiro', 'POST', '/api/finance/payment-batches', { bankAccountId: fx.account, scheduledFor: '2026-12-10', items, idempotencyKey: key })).body.data.batch;
    };
    const first = await make('lista-0001');
    const second = await make('lista-0002');
    await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${first.id}/submit`, {});
    await fx.call('financeiro2', 'POST', `/api/finance/payment-batches/${first.id}/approve`, { itemsHash: first.itemsHash });
    const list = await fx.call('contador', 'GET', '/api/finance/payment-batches');
    expect(list.status).toBe(200);
    const counts = Object.fromEntries((list.body.data.items as Array<{ id: string; approvalsCount: number; requiredApprovals: number | null }>).map((row) => [row.id, row.approvalsCount]));
    expect(counts).toEqual({ [first.id]: 1, [second.id]: 0 });
  });

  it('alçadas para quem cria lote: GET /api/finance/payment-batches/approval-policies com payment_batches.create (sem finance_setup.view)', async () => {
    const fx = await fixture();
    expect((await fx.call('contaReserva', 'GET', '/api/finance/approval-policies')).status).toBe(403);
    const read = await fx.call('contaReserva', 'GET', '/api/finance/payment-batches/approval-policies');
    expect(read.status).toBe(200);
    expect(read.body.data).toMatchObject({ isDefault: true, policies: [{ minCents: 0, maxCents: 500_000, requiredApprovals: 1 }, { minCents: 500_001, maxCents: null, requiredApprovals: 2 }] });
    const empty = await fx.call('vazio', 'GET', '/api/finance/payment-batches/approval-policies');
    expect(empty.status).toBe(403);
    expect(empty.body.error?.code).toMatch(/^ACCESS_/u);
    expect((await fx.call('contador', 'GET', '/api/finance/payment-batches/approval-policies')).status).toBe(403);
    expect((await fx.call(null, 'GET', '/api/finance/payment-batches/approval-policies')).status).toBe(401);
  });

  it('o fragmento de acesso cobre exatamente as rotas registradas (com a rota nova)', async () => {
    const { routes } = await fixture();
    const registered = routes.filter((route) => /\/api\/finance\/(payment-batches|approval-policies)/u.test(route)).sort();
    expect(registered).toEqual(Object.keys(paymentBatchesRouteAccess.routes).sort());
    expect(registered).toContain('GET /api/finance/payment-batches/approval-policies');
  });
});

describe('F3-FIX11: fornecedor no item do lote', () => {
  it('item traz partyName (nome do fornecedor do título); título sem fornecedor → null', async () => {
    const world = await batchWorld();
    const partyId = randomUUID();
    world.parties.add(world.scope, { id: partyId, kind: 'pj', documentKind: 'cnpj' }, 'Cimento Forte Ltda');
    const withParty = await world.titles.createDocument(undefined, { actorId: 'dono', access: 'system', via: 'api' }, world.scope, {
      direction: 'pagar', partyId, description: 'Cimento', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'dono',
      allocations: [{ categoryId: defaultCategoryId(world.scope, 'aluguel'), costCenterId: world.centerA, amountCents: 120_000 }],
      installments: [{ dueDate: '2026-12-15', amountCents: 120_000 }], idempotencyKey: `titulo-${randomUUID()}`,
    });
    const without = await world.payable(80_000);
    const created = await world.service.create(world.context('user-fin'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'fornecedor-0001',
      items: [{ installmentId: withParty.installments[0]!.id, method: 'pix_chave', target: 'cimento@exemplo.test' }, { installmentId: without, method: 'pix_chave', target: 'outro@exemplo.test' }] });
    const names = Object.fromEntries(created.detail.items.map((item) => [item.installmentId, item.partyName]));
    expect(names).toEqual({ [withParty.installments[0]!.id]: 'Cimento Forte Ltda', [without]: null });
  });
});
