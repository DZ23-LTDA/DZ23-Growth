import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { PosError } from '../api/src/pos/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

const unitA = '22222222-2222-4222-8222-222222222222';
const unitB = '33333333-3333-4333-8333-333333333333';

describe('/api/pos business-unit authorization', () => {
  const closeCallbacks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (closeCallbacks.length) await closeCallbacks.pop()?.();
  });

  it('rejects sales reads before repository access when POS is inactive', async () => {
    const context = await unitScopedApp(false);
    const list = vi.spyOn(context.app.pos, 'listSales');
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/pos/sales',
      headers: { authorization: `Bearer ${await token('manager-1', [unitA])}` },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toMatchObject({ code: 'WORKSPACE_MODULE_NOT_INSTALLED' });
    expect(list).not.toHaveBeenCalled();
  });

  // F5-L1: abrir caixa, sangria/suprimento, vender e cancelar pela rota antiga respondem 410 com o caminho novo (depois do perfil e
  // do módulo, antes do corpo e do serviço): a unidade da ESCRITA é conferida no caminho novo (/api/pos/v2/*: testes da D2/D3).
  // A LEITURA antiga continua com o recorte de unidade (lista vazia = só sem unidade; outra unidade = 403).
  it('F5-L1: escrita antiga do PDV → 410 em qualquer unidade, sem chegar ao serviço; a leitura antiga mantém o recorte de unidade', async () => {
    const context = await unitScopedApp();
    const headersA = { authorization: `Bearer ${await token('manager-1', [unitA])}` };
    const headersB = { authorization: `Bearer ${await token('user-1', [unitB])}` };
    const lowStockCalls: Array<{ saleId: string; businessUnitId?: string }> = [];
    const cashMovementCalls: Array<{ businessUnitId?: string }> = [];
    const saleStore = new Map<string, { id: string; businessUnitId?: string; status: string }>();

    const openRegister = vi.spyOn(context.app.pos, 'openRegister').mockImplementation(async (_scope, input) => ({
      id: input.businessUnitId ? `register-${input.businessUnitId}` : 'register-legacy',
      operator: input.operator,
      initialAmount: input.initialAmount,
      actorId: input.actorId,
      ...(input.businessUnitId ? { businessUnitId: input.businessUnitId } : {}),
    }));
    const createCashMovement = vi.spyOn(context.app.pos, 'createCashMovement').mockImplementation(async (_scope, input) => {
      cashMovementCalls.push({ businessUnitId: input.businessUnitId });
      return {
        id: `cash-movement-${cashMovementCalls.length}`,
        operator: input.operator,
        type: input.type,
        amount: input.amount,
        actorId: input.actorId,
        ...(input.businessUnitId ? { businessUnitId: input.businessUnitId } : {}),
      } as never;
    });
    const finalizeSale = vi.spyOn(context.app.pos, 'finalizeSale').mockImplementation(async (_scope, input) => {
      const id = input.businessUnitId === unitA ? '55555555-5555-4555-8555-555555555551'
        : input.businessUnitId === unitB ? '55555555-5555-4555-8555-555555555553'
          : '55555555-5555-4555-8555-555555555552';
      const sale = {
        id,
        businessUnitId: input.businessUnitId,
        status: 'concluida',
        items: input.items,
        payments: input.payments,
        subtotal: input.subtotal,
        total: input.total,
        discount: input.discount,
        createdAt: new Date().toISOString(),
      };
      saleStore.set(id, sale);
      return sale as never;
    });
    const lowStockProductsForSale = vi.spyOn(context.app.pos, 'lowStockProductsForSale').mockImplementation(async (_scope, saleId, businessUnitId) => {
      lowStockCalls.push({ saleId, businessUnitId });
      return [];
    });
    const listSales = vi.spyOn(context.app.pos, 'listSales').mockImplementation(async (scope) => {
      return [...saleStore.values()].filter((sale) => !sale.businessUnitId || scope.businessUnitIds.includes(sale.businessUnitId));
    });
    const cancelSale = vi.spyOn(context.app.pos, 'cancelSale').mockImplementation(async (scope, input) => {
      const sale = saleStore.get(input.id);
      if (!sale || (sale.businessUnitId && !scope.businessUnitIds.includes(sale.businessUnitId))) {
        throw new PosError('POS_SALE_NOT_FOUND', 'Venda não encontrada.', 404);
      }
      const canceled = { ...sale, status: 'cancelada', canceledAt: new Date().toISOString(), cancelReason: input.reason };
      saleStore.set(input.id, canceled);
      return canceled as never;
    });

    const openUnitA = await context.app.inject({
      method: 'POST',
      url: '/api/pos/registers/open',
      headers: headersA,
      payload: { operator: 'Operadora A', initialAmount: 50, businessUnitId: unitA },
    });
    expect(openUnitA.statusCode, openUnitA.body).toBe(410);

    const unitAMovement = await context.app.inject({
      method: 'POST',
      url: '/api/pos/cash-movements',
      headers: headersA,
      payload: { operator: 'Operadora A', amount: 25, type: 'suprimento', reason: 'Caixa inicial', businessUnitId: unitA },
    });
    const legacyMovement = await context.app.inject({
      method: 'POST',
      url: '/api/pos/cash-movements',
      headers: headersA,
      payload: { operator: 'Operadora A', amount: 25, type: 'suprimento' },
    });

    const forgedMovement = await context.app.inject({
      method: 'POST',
      url: '/api/pos/cash-movements',
      headers: headersA,
      payload: { operator: 'Operadora A', amount: 25, type: 'suprimento', businessUnitId: unitB },
    });
    // H-01 (O9): o corte vem logo depois do perfil e do módulo e não lê a unidade do corpo — permitida, sem unidade e negada
    // respondem o mesmo 410 com o caminho novo.
    for (const response of [unitAMovement, legacyMovement, forgedMovement]) {
      expect(response.statusCode, response.body).toBe(410);
      expect(response.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/pos/v2/shifts/:id/cash-movements' } });
    }

    const saleA = await context.app.inject({
      method: 'POST',
      url: '/api/pos/sales/finalize',
      headers: { ...headersA, 'idempotency-key': 'pos-sale-a-0000001' },
      payload: {
        businessUnitId: unitA,
        items: [{ productId: '44444444-4444-4444-8444-444444444444', name: 'Produto POS', unitPrice: 100, quantity: 1 }],
        payments: [{ method: 'pix', amount: 100 }],
        discount: 0,
        subtotal: 100,
        total: 100,
      },
    });
    expect(saleA.statusCode, saleA.body).toBe(410);

    const openLegacy = await context.app.inject({
      method: 'POST',
      url: '/api/pos/registers/open',
      headers: headersA,
      payload: { operator: 'Operadora Legada', initialAmount: 20 },
    });
    expect(openLegacy.statusCode, openLegacy.body).toBe(410);

    const legacySale = await context.app.inject({
      method: 'POST',
      url: '/api/pos/sales/finalize',
      headers: { ...headersA, 'idempotency-key': 'pos-sale-legacy-0001' },
      payload: {
        items: [{ productId: '44444444-4444-4444-8444-444444444444', name: 'Produto POS', unitPrice: 100, quantity: 1 }],
        payments: [{ method: 'pix', amount: 100 }],
        discount: 0,
        subtotal: 100,
        total: 100,
      },
    });
    expect(legacySale.statusCode, legacySale.body).toBe(410);

    const openUnitB = await context.app.inject({
      method: 'POST',
      url: '/api/pos/registers/open',
      headers: headersB,
      payload: { operator: 'Operadora B', initialAmount: 75, businessUnitId: unitB },
    });
    expect(openUnitB.statusCode, openUnitB.body).toBe(410);

    const saleB = await context.app.inject({
      method: 'POST',
      url: '/api/pos/sales/finalize',
      headers: { ...headersB, 'idempotency-key': 'pos-sale-b-0000001' },
      payload: {
        businessUnitId: unitB,
        items: [{ productId: '44444444-4444-4444-8444-444444444444', name: 'Produto POS', unitPrice: 100, quantity: 1 }],
        payments: [{ method: 'pix', amount: 100 }],
        discount: 0,
        subtotal: 100,
        total: 100,
      },
    });
    expect(saleB.statusCode, saleB.body).toBe(410);

    const listA = await context.app.inject({
      method: 'GET',
      url: '/api/pos/sales',
      headers: headersA,
    });
    expect(listA.statusCode, listA.body).toBe(200);
    expect(listA.json().data).toEqual([]);

    const deniedScopedList = await context.app.inject({
      method: 'GET',
      url: `/api/pos/sales?businessUnitId=${unitB}`,
      headers: headersA,
    });
    expect(deniedScopedList.statusCode).toBe(403);

    const crossCancel = await context.app.inject({
      method: 'POST',
      url: '/api/pos/sales/55555555-5555-4555-8555-555555555553/cancel',
      headers: headersA,
      payload: { reason: 'Tentativa cruzada', operator: 'Operadora A' },
    });
    expect(crossCancel.statusCode).toBe(410);

    const routePolicies = context.app.routePolicyRegistry.list().filter((item) => item.path.startsWith('/api/pos'));
    expect(openRegister).not.toHaveBeenCalled();
    expect(createCashMovement).not.toHaveBeenCalled();
    expect(finalizeSale).not.toHaveBeenCalled();
    expect(listSales).toHaveBeenCalledTimes(1);
    expect(listSales.mock.calls[0]?.[0]).toMatchObject({ businessUnitIds: [unitA] });
    expect(lowStockProductsForSale).not.toHaveBeenCalled();
    expect(cashMovementCalls).toEqual([]);
    expect(lowStockCalls).toEqual([]);
    expect(cancelSale).not.toHaveBeenCalled();
    expect(routePolicies.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
      'DELETE /api/pos/advanced/commission-rules/:id',
      'DELETE /api/pos/advanced/operators/:id',
      'DELETE /api/pos/advanced/quotes/:id',
      'DELETE /api/pos/advanced/suspended/:id',
      'GET /api/pos/advanced',
      'GET /api/pos/cash-movements',
      'GET /api/pos/integration-outbox/status',
      'GET /api/pos/register/current',
      'GET /api/pos/sales',
      'PATCH /api/pos/advanced/quotes/:id',
      'POST /api/pos/advanced/audit',
      'POST /api/pos/advanced/commission-rules',
      'POST /api/pos/advanced/commissions',
      'POST /api/pos/advanced/commissions/:id/pay',
      'POST /api/pos/advanced/operators',
      'POST /api/pos/advanced/operators/verify',
      'POST /api/pos/advanced/quotes',
      'POST /api/pos/advanced/returns',
      'POST /api/pos/advanced/suspended',
      'POST /api/pos/advanced/suspended/:id/resume',
      'POST /api/pos/cash-movements',
      'POST /api/pos/registers/:id/close',
      'POST /api/pos/registers/:id/reopen',
      'POST /api/pos/registers/open',
      'POST /api/pos/sales/:id/cancel',
      'POST /api/pos/sales/finalize',
    ]);
  });

  it('F5-L1: perfil sem permissão de escrever no PDV → 403 antes do corte (o 410 não vaza para quem não pode gravar)', async () => {
    const context = await unitScopedApp();
    const preset = PRESET_PROFILES.somente_leitura;
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue({
      profileId: 'perfil-somente-leitura', profileName: preset.name, isOwner: preset.isOwner,
      grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    });
    const createCashMovement = vi.spyOn(context.app.pos, 'createCashMovement');
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/pos/cash-movements',
      headers: { authorization: `Bearer ${await token('manager-1', [unitA])}` },
      payload: { operator: 'Operadora A', amount: 25, type: 'suprimento', businessUnitId: unitA },
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json().error.code).toBe('ACCESS_ACTION_DENIED');
    expect(createCashMovement).not.toHaveBeenCalled();
  });

  async function unitScopedApp(enablePos = true) {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    // DEC-34: módulos nascem ativos; "inativo" é a empresa ter desligado o módulo.
    if (!enablePos) moduleAccess.disable({ tenantId: 'tenant_1', companyId: 'company-1' }, 'pos');
    const context = await buildTestApp({}, {
      membershipFallbackData: {
        tenantMemberships: [
          { actorId: 'manager-1', tenantId: 'tenant_1', role: 'manager', status: 'active' },
          { actorId: 'user-1', tenantId: 'tenant_1', role: 'manager', status: 'active' },
        ],
        companyMemberships: [
          { actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
          { actorId: 'user-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
        ],
        businessUnitMemberships: [
          { actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', businessUnitId: unitA, status: 'ACTIVE' },
          { actorId: 'user-1', tenantId: 'tenant_1', companyId: 'company-1', businessUnitId: unitB, status: 'ACTIVE' },
        ],
      },
      moduleAccess,
    });
    closeCallbacks.push(context.close);
    return context;
  }
});

async function token(actorId: string, allowedBusinessUnitIds: string[]): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedBusinessUnitIds,
    allowedCompanyIds: [{ tenantId: 'tenant_1', companyId: 'company-1' }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject(actorId)
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
