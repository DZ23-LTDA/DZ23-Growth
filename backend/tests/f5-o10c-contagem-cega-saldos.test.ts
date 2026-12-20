import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { inMemoryInventoryV2Backend } from '../api/src/plugins/inventory-v2.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * FIX-O10C (revisão 1B-B-04): contagem cega era cega só na tela do inventário — quem conta tem "estoque: ver" e lia o
 * número esperado em Saldos e no Extrato. Enquanto a contagem cega do depósito estiver aberta (aberta, contando, em
 * revisão), quem NÃO aprova inventário recebe esses saldos SEM quantidade (`blindCount: true`); quem aprova vê tudo.
 * Dados SINTETICOS (razão em memória; a contagem cega ativa entra pela porta `blindCounts` do backend).
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const P = '10000000-0000-4000-8000-000000000001';
const Q = '10000000-0000-4000-8000-000000000002';
const MAIN = '20000000-0000-4000-8000-000000000001';
const KEY = (label: string) => `chave-idempotencia-o10c-${label}-0123456789`;

const grant = (actions: Array<'view' | 'create' | 'edit' | 'approve'>): EffectiveAccess => ({
  profileId: 'test:estoque', profileName: 'Estoque', isOwner: false, grants: [{ resource: 'inventory', actions }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER: EffectiveAccess = { profileId: 'test:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(blind: Array<{ locationId: string; productIds: string[] | null }>) {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(scope, { productId: P, name: 'Caneta azul' });
  repository.seedProduct(scope, { productId: Q, name: 'Lápis' });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  const backend = { ...inMemoryInventoryV2Backend(repository), blindCounts: async () => blind };
  const audit: AuditSink = { record: async () => undefined };
  const context = await buildTestApp({}, { ...accessTestMemberData(), inventoryV2: { backend, audit } });
  await context.app.ready();
  const accessOf: Partial<Record<string, EffectiveAccess>> = { 'dono-1': OWNER, 'atendente-1': grant(['view', 'edit']), 'admin-1': grant(['view', 'approve']) };
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => accessOf[request.actor?.id ?? ''] ?? grant([]));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: 'GET' | 'POST', url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  for (const [productId, qtyMilli] of [[P, 10_000], [Q, 4_000]] as const) {
    const created = await send('dono-1', 'POST', '/api/inventory/v2/movements', {
      idempotencyKey: KEY(productId.slice(-4)), kind: 'entry', productId, locationId: MAIN, qtyMilli, valueCents: qtyMilli, reason: 'Compra SINTETICO',
    });
    expect(created.statusCode).toBe(201);
  }
  return { send };
}

type BalanceItem = { productId: string; onHandMilli?: number; availableMilli?: number; companyQtyMilli?: number; blindCount?: boolean };
type MovementItem = { productId: string; inQtyMilli: number; resultingCompanyQtyMilli?: number; blindCount?: boolean };

describe('FIX-O10C 1B-B-04: contagem cega também no servidor (saldos e extrato)', () => {
  it('quem conta (ver + editar, sem aprovar) não lê a quantidade do produto em contagem cega; o outro produto segue visível', async () => {
    const { send } = await buildFixture([{ locationId: MAIN, productIds: [P] }]);
    const balances = (await send('atendente-1', 'GET', '/api/inventory/v2/balances')).json().data.items as BalanceItem[];
    const counted = balances.find((row) => row.productId === P)!;
    expect(counted).toMatchObject({ blindCount: true });
    expect(counted.onHandMilli).toBeUndefined();
    expect(counted.availableMilli).toBeUndefined();
    expect(counted.companyQtyMilli).toBeUndefined();
    expect(balances.find((row) => row.productId === Q)).toMatchObject({ onHandMilli: 4_000, companyQtyMilli: 4_000 });
    const movements = (await send('atendente-1', 'GET', '/api/inventory/v2/movements')).json().data.items as MovementItem[];
    const movement = movements.find((row) => row.productId === P)!;
    expect(movement).toMatchObject({ blindCount: true, inQtyMilli: 10_000 });
    expect(movement.resultingCompanyQtyMilli).toBeUndefined();
    expect(movements.find((row) => row.productId === Q)).toMatchObject({ resultingCompanyQtyMilli: 4_000 });
  });

  it('contagem cega do depósito inteiro esconde todos os saldos do depósito; quem aprova (e o dono) vê tudo', async () => {
    const { send } = await buildFixture([{ locationId: MAIN, productIds: null }]);
    const hidden = (await send('atendente-1', 'GET', '/api/inventory/v2/balances')).json().data.items as BalanceItem[];
    expect(hidden.map((row) => [row.blindCount, row.onHandMilli])).toEqual([[true, undefined], [true, undefined]]);
    for (const actor of ['admin-1', 'dono-1'] as const) {
      const visible = (await send(actor, 'GET', '/api/inventory/v2/balances')).json().data.items as BalanceItem[];
      expect(visible.map((row) => row.onHandMilli).sort()).toEqual([10_000, 4_000].sort());
      expect(visible.every((row) => row.blindCount === undefined)).toBe(true);
    }
  });

  it('sem contagem cega ativa, nada muda', async () => {
    const { send } = await buildFixture([]);
    const balances = (await send('atendente-1', 'GET', '/api/inventory/v2/balances')).json().data.items as BalanceItem[];
    expect(balances.every((row) => typeof row.onHandMilli === 'number' && row.blindCount === undefined)).toBe(true);
  });
});
