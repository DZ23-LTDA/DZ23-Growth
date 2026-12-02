import { readFile } from 'node:fs/promises';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';

const unitA = '22222222-2222-4222-8222-222222222222';
const unitB = '33333333-3333-4333-8333-333333333333';
const productId = '40000000-0000-4000-8000-000000000001';
const inventoryAId = '50000000-0000-4000-8000-000000000001';
const inventoryBId = '50000000-0000-4000-8000-000000000002';

describe('inventory Business Unit authorization', () => {
  const closeCallbacks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closeCallbacks.length) await closeCallbacks.pop()?.();
  });

  it('rejects movement reads before repository access when inventory is inactive', async () => {
    const context = await scopedApp(false);
    const list = vi.spyOn(context.app.inventoryStock, 'listMovements');
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/inventory/movements',
      headers: auth(await token('manager-a', unitA)),
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toMatchObject({ code: 'WORKSPACE_MODULE_NOT_INSTALLED' });
    expect(list).not.toHaveBeenCalled();
  });

  // F2-I3: /api/products saiu (410 RESOURCE_MOVED; o produto é do catálogo novo e o saldo da empresa
  // fica em inventory_item_stock). A lista antiga não projeta mais saldo: não devolve dado nenhum.
  it('the legacy product routes answer 410 for unit sessions without reading records or balances', async () => {
    const context = await scopedApp();
    const product = { id: productId, name: 'Produto canônico', price: 10, stock: 999 };
    const list = vi.spyOn(context.app.workspaceRecords, 'list').mockResolvedValue({ items: [product], total: 1, page: 1, pageSize: 50 });
    const get = vi.spyOn(context.app.workspaceRecords, 'get').mockResolvedValue(product);
    const balances = vi.spyOn(context.app.inventoryStock, 'productBalances');

    const responses = await Promise.all([
      context.app.inject({ method: 'GET', url: '/api/products', headers: auth(await token('manager-a', unitA)) }),
      context.app.inject({ method: 'GET', url: `/api/products/${productId}`, headers: auth(await token('manager-a', unitA)) }),
      context.app.inject({ method: 'GET', url: '/api/products', headers: auth(await token('manager-b', unitB)) }),
    ]);

    for (const response of responses) {
      expect(response.statusCode, response.body).toBe(410);
      expect(response.json()).toMatchObject({ data: null, error: { code: 'RESOURCE_MOVED', details: { movedTo: '/api/catalog/items' } } });
      expect(response.body).not.toContain('Produto canônico');
    }
    expect(list).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(balances).not.toHaveBeenCalled();
  });

  it('scopes movement reads and writes and rejects forged or ambiguous units before database access', async () => {
    const context = await scopedApp();
    const list = vi.spyOn(context.app.inventoryStock, 'listMovements').mockResolvedValue([]);
    const create = vi.spyOn(context.app.inventoryStock, 'recordManualMovement').mockResolvedValue({
      id: '60000000-0000-4000-8000-000000000001', productId, businessUnitId: unitA,
      type: 'entrada', quantity: 3, previousStock: 0, resultingStock: 3, createdAt: new Date().toISOString(),
    });
    const headers = { ...auth(await token('manager-a', unitA)), 'idempotency-key': 'inventory-unit-a-0001' };

    const visible = await context.app.inject({ method: 'GET', url: '/api/inventory/movements', headers });
    const created = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers, payload: { productId, type: 'entrada', quantity: 3 } });
    const forgedRead = await context.app.inject({ method: 'GET', url: `/api/inventory/movements?businessUnitId=${unitB}`, headers });
    const forgedWrite = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers, payload: { productId, businessUnitId: unitB, type: 'saida', quantity: 1 } });

    expect(visible.statusCode, visible.body).toBe(200);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ businessUnitIds: [unitA] }));
    expect(created.statusCode, created.body).toBe(200);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ businessUnitId: unitA }));
    expect(forgedRead.statusCode).toBe(403);
    expect(forgedWrite.statusCode).toBe(403);
    expect(list).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('preserves legacy no-unit records only for a no-unit session and denies cross-unit generic inventory records', async () => {
    const context = await scopedApp();
    const records: Record<string, WorkspaceRecordData> = {
      [inventoryAId]: { id: inventoryAId, name: 'Saldo A', businessUnitId: unitA },
      [inventoryBId]: { id: inventoryBId, name: 'Saldo B', businessUnitId: unitB },
    };
    vi.spyOn(context.app.workspaceRecords, 'get').mockImplementation(async ({ id }) => records[id]);
    const list = vi.spyOn(context.app.inventoryStock, 'listMovements').mockResolvedValue([]);
    vi.spyOn(context.app.inventoryStock, 'hasBusinessUnits').mockResolvedValue(false);

    const unitHeaders = auth(await token('manager-a', unitA));
    const denied = await context.app.inject({ method: 'GET', url: `/api/inventory/${inventoryBId}`, headers: unitHeaders });
    const legacy = await context.app.inject({ method: 'GET', url: '/api/inventory/movements', headers: auth(await token('legacy-manager')) });

    expect(denied.statusCode, denied.body).toBe(403);
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ includeLegacy: true }));
  });

  it('does not reinterpret an empty unit snapshot as company-wide access after units exist', async () => {
    const context = await scopedApp();
    vi.spyOn(context.app.inventoryStock, 'hasBusinessUnits').mockResolvedValue(true);
    vi.spyOn(context.app.workspaceRecords, 'get').mockResolvedValue({ id: productId, name: 'Produto', stock: 999 });
    const list = vi.spyOn(context.app.inventoryStock, 'listMovements').mockResolvedValue([]);
    const create = vi.spyOn(context.app.inventoryStock, 'recordManualMovement');
    const headers = { ...auth(await token('legacy-manager')), 'idempotency-key': 'removed-membership-0001' };

    const movements = await context.app.inject({ method: 'GET', url: '/api/inventory/movements', headers });
    const mutation = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers, payload: { productId, type: 'entrada', quantity: 1 } });

    expect(movements.statusCode).toBe(200);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ businessUnitIds: [] }));
    expect(mutation.statusCode).toBe(403);
    expect(mutation.json().error.code).toBe('INVENTORY_BUSINESS_UNIT_FORBIDDEN');
    // F2-I3: a leitura do produto antigo saiu (410); o saldo não é mais projetado por ali.
    expect(create).not.toHaveBeenCalled();
  });

  // F2-I3: o produto antigo saiu; saldo só muda por movimento (o catálogo não tem campo de saldo e o
  // saldo da empresa em inventory_item_stock exige movimento na mesma transação). Gravar pela rota
  // antiga responde 410 sem tocar o repositório.
  it('forbids direct stock mutation through the legacy product routes (410, nothing written)', async () => {
    const context = await scopedApp();
    const headers = auth(await token('manager-a', unitA));
    vi.spyOn(context.app.workspaceRecords, 'get').mockResolvedValue({ id: productId, name: 'Produto', price: 10, stock: 7 });
    const create = vi.spyOn(context.app.workspaceRecords, 'create');
    const update = vi.spyOn(context.app.workspaceRecords, 'update');

    const opening = await context.app.inject({ method: 'POST', url: '/api/products', headers, payload: { name: 'Novo', price: 10, stock: 4, active: true } });
    const patch = await context.app.inject({ method: 'PATCH', url: `/api/products/${productId}`, headers, payload: { stock: 99 } });

    expect(opening.statusCode, opening.body).toBe(410);
    expect(opening.json().error.code).toBe('RESOURCE_MOVED');
    expect(patch.statusCode).toBe(410);
    expect(patch.json().error.code).toBe('RESOURCE_MOVED');
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('registers explicit policies for products, generic inventory and stock movements', async () => {
    const context = await scopedApp();
    const policies = context.app.routePolicyRegistry.list()
      .filter((item) => item.path.startsWith('/api/products') || item.path.startsWith('/api/inventory'))
      .map(({ method, path }) => `${method} ${path}`).sort();
    expect(policies).toEqual([
      'DELETE /api/inventory/:id', 'DELETE /api/products/:id',
      'GET /api/inventory', 'GET /api/inventory/:id', 'GET /api/inventory/movements',
      'GET /api/products', 'GET /api/products/:id',
      'HEAD /api/inventory', 'HEAD /api/inventory/:id', 'HEAD /api/inventory/movements',
      'HEAD /api/products', 'HEAD /api/products/:id',
      'PATCH /api/inventory/:id', 'PATCH /api/products/:id',
      'POST /api/inventory', 'POST /api/inventory/movements', 'POST /api/products',
    ]);
  });

  it('ships tenant RLS, unit FKs and consistency constraints in the database baseline', async () => {
    // F0-C2: sem migrações incrementais nem rollback; o contrato é conferido na linha de base.
    const baseline = await readFile(new URL('../api/src/database/migration/scripts/20261128100000_baseline_dz23_v1.sql', import.meta.url), 'utf8');
    expect(baseline).toContain('CREATE TABLE public.inventory_stock_balances (');
    expect(baseline).toMatch(/ALTER TABLE ONLY public\.inventory_stock_balances\n {4}ADD CONSTRAINT \w+ FOREIGN KEY \(tenant_id, company_id, business_unit_id\)/u);
    expect(baseline).toContain('inventory_stock_movements_unit_values_consistent');
    expect(baseline).toContain('ALTER TABLE ONLY public.inventory_stock_movements FORCE ROW LEVEL SECURITY;');
    // F0-C4b item 18: a política conferida é a DESTA tabela (até o ';'), não um trecho que atravessa outras.
    const movementPolicies = [...baseline.matchAll(/^CREATE POLICY \w+ ON public\.inventory_stock_movements [^;]*;/gmu)].map((match) => match[0]);
    expect(movementPolicies.length).toBeGreaterThan(0);
    expect(movementPolicies.some((policy) => policy.includes("current_setting('dz23.tenant_id'::text, true)"))).toBe(true);
  });

  async function scopedApp(enableInventory = true) {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    // DEC-34: módulos nascem ativos; "inativo" é a empresa ter desligado o módulo.
    if (!enableInventory) moduleAccess.disable({ tenantId: 'tenant_1', companyId: 'company-1' }, 'inventory');
    const context = await buildTestApp({}, {
      usersFallbackData: {
        users: ['manager-a', 'manager-b', 'legacy-manager'].map((id) => ({
          id, email: `${id}@dz23.test`, status: 'active' as const,
          profile: { displayName: id }, createdAt: '2026-09-06T00:00:00.000Z', updatedAt: '2026-09-06T00:00:00.000Z',
        })),
      },
      membershipFallbackData: {
        tenantMemberships: [
          { actorId: 'manager-a', tenantId: 'tenant_1', role: 'manager', status: 'active' },
          { actorId: 'manager-b', tenantId: 'tenant_1', role: 'manager', status: 'active' },
          { actorId: 'legacy-manager', tenantId: 'tenant_1', role: 'manager', status: 'active' },
        ],
        companyMemberships: [
          { actorId: 'manager-a', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
          { actorId: 'manager-b', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
          { actorId: 'legacy-manager', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
        ],
        businessUnitMemberships: [
          { actorId: 'manager-a', tenantId: 'tenant_1', companyId: 'company-1', businessUnitId: unitA, status: 'ACTIVE' },
          { actorId: 'manager-b', tenantId: 'tenant_1', companyId: 'company-1', businessUnitId: unitB, status: 'ACTIVE' },
        ],
      },
      moduleAccess,
    });
    closeCallbacks.push(context.close);
    return context;
  }
});

function auth(value: string): { authorization: string } {
  return { authorization: `Bearer ${value}` };
}

async function token(actorId: string, businessUnitId?: string): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'],
    ...(businessUnitId ? { allowedBusinessUnitIds: [businessUnitId] } : {}),
    allowedCompanyIds: [{ tenantId: 'tenant_1', companyId: 'company-1' }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
