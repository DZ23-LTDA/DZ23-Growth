import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import {
  cashMovementBodySchema,
  closeRegisterBodySchema,
  finalizeSaleBodySchema,
  openRegisterBodySchema,
} from '../api/src/routes/pos/pos.schemas.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';

/*
 * F2-FIX17 (item 1, parecer J3 do Codex): o PDV principal (finalizar venda, abrir/fechar caixa e movimentos
 * de caixa) aceitava dinheiro com mais de 2 casas (`z.coerce.number()` sem limite) e arredondava depois em
 * silêncio. Agora vale a mesma regra do PDV avançado (FIX13): no máximo 2 casas, tolerante ao ruído de
 * float (0,1 + 0,2), mais casas → 400 com mensagem em português.
 */
const sale = (overrides: Record<string, unknown> = {}) => ({
  items: [{ productId: 'p-1', name: 'Produto', unitPrice: 10, quantity: 1 }],
  payments: [{ method: 'pix', amount: 10 }],
  discount: 0,
  subtotal: 10,
  total: 10,
  ...overrides,
});

describe('F2-FIX17: dinheiro do PDV principal com no máximo 2 casas', () => {
  it('abrir caixa: 2 casas passa, 3 casas recusa com mensagem em português', () => {
    expect(openRegisterBodySchema.safeParse({ operator: 'Ana', initialAmount: 100.5 }).success).toBe(true);
    expect(openRegisterBodySchema.safeParse({ operator: 'Ana', initialAmount: '100.50' }).success).toBe(true);
    const failure = openRegisterBodySchema.safeParse({ operator: 'Ana', initialAmount: 100.005 });
    expect(failure.success).toBe(false);
    expect(failure.success ? '' : failure.error.issues[0]!.message).toMatch(/2 casas/u);
    expect(openRegisterBodySchema.safeParse({ operator: 'Ana', initialAmount: '1.005' }).success).toBe(false);
    expect(openRegisterBodySchema.safeParse({ operator: 'Ana', initialAmount: -1 }).success).toBe(false);
  });

  it('fechar caixa: valor informado com 3 casas é recusado', () => {
    expect(closeRegisterBodySchema.safeParse({ informedAmount: 0.1 + 0.2 }).success).toBe(true);
    expect(closeRegisterBodySchema.safeParse({ informedAmount: 10.125 }).success).toBe(false);
  });

  it('sangria/suprimento: valor com 3 casas é recusado; zero e negativo continuam recusados', () => {
    const base = { type: 'sangria', operator: 'Ana' } as const;
    expect(cashMovementBodySchema.safeParse({ ...base, amount: 25.99 }).success).toBe(true);
    expect(cashMovementBodySchema.safeParse({ ...base, amount: 25.999 }).success).toBe(false);
    expect(cashMovementBodySchema.safeParse({ ...base, amount: 0 }).success).toBe(false);
    expect(cashMovementBodySchema.safeParse({ ...base, amount: -5 }).success).toBe(false);
  });

  it('finalizar venda: preço, desconto, pagamento, subtotal e total com 3 casas são recusados', () => {
    expect(finalizeSaleBodySchema.safeParse(sale()).success).toBe(true);
    expect(finalizeSaleBodySchema.safeParse(sale({
      items: [{ productId: 'p-1', name: 'Produto', unitPrice: 0.1, quantity: 3 }],
      payments: [{ method: 'pix', amount: 0.1 + 0.2 }],
      subtotal: 0.1 + 0.2,
      total: 0.3,
    })).success).toBe(true);
    const cases = [
      sale({ items: [{ productId: 'p-1', name: 'Produto', unitPrice: 10.005, quantity: 1 }] }),
      sale({ items: [{ productId: 'p-1', name: 'Produto', unitPrice: 10, quantity: 1, discount: 0.005 }] }),
      sale({ payments: [{ method: 'pix', amount: 10.001 }] }),
      sale({ discount: 0.001 }),
      sale({ subtotal: 10.004 }),
      sale({ total: 10.004 }),
    ];
    for (const body of cases) {
      const result = finalizeSaleBodySchema.safeParse(body);
      expect(result.success, JSON.stringify(body)).toBe(false);
      expect(result.success ? [] : result.error.issues.map((issue) => issue.message)).toContainEqual(expect.stringMatching(/2 casas/u));
    }
  });
});

describe('F2-FIX17: rota do PDV principal responde 400 para dinheiro com 3 casas', () => {
  const closeCallbacks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closeCallbacks.length) await closeCallbacks.pop()?.();
  });

  // F5-L1: as rotas antigas de escrita respondem 410 (caminho novo em centavos) antes de ler o corpo: o valor com 3 casas nem
  // chega a ser validado e nada chega ao serviço. Os esquemas acima continuam provando a recusa de 3 casas (leitura antiga).
  it('abrir caixa, movimento e finalizar venda com 3 casas não chegam ao serviço (F5-L1: 410 antes do corpo)', async () => {
    const context = await buildTestApp({}, {
      membershipFallbackData: {
        tenantMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', role: 'manager', status: 'active' }],
        companyMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' }],
      },
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
    });
    closeCallbacks.push(context.close);
    const openRegister = vi.spyOn(context.app.pos, 'openRegister');
    const createCashMovement = vi.spyOn(context.app.pos, 'createCashMovement');
    const finalizeSale = vi.spyOn(context.app.pos, 'finalizeSale');
    const headers = { authorization: `Bearer ${await token()}` };

    const open = await context.app.inject({ method: 'POST', url: '/api/pos/registers/open', headers, payload: { operator: 'Ana', initialAmount: 100.005 } });
    expect(open.statusCode, open.body).toBe(410);
    const movement = await context.app.inject({ method: 'POST', url: '/api/pos/cash-movements', headers, payload: { operator: 'Ana', type: 'sangria', amount: 1.005 } });
    expect(movement.statusCode, movement.body).toBe(410);
    const finalize = await context.app.inject({
      method: 'POST', url: '/api/pos/sales/finalize', headers: { ...headers, 'idempotency-key': 'pos-sale-fix17-000001' },
      payload: sale({ items: [{ productId: 'p-1', name: 'Produto', unitPrice: 10.005, quantity: 1 }], subtotal: 10.005, total: 10.005, payments: [{ method: 'pix', amount: 10.005 }] }),
    });
    expect(finalize.statusCode, finalize.body).toBe(410);
    expect(openRegister).not.toHaveBeenCalled();
    expect(createCashMovement).not.toHaveBeenCalled();
    expect(finalizeSale).not.toHaveBeenCalled();
  });
});

async function token(): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ tenantId: 'tenant_1', companyId: 'company-1' }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject('manager-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
