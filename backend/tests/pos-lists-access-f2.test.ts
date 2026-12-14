import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { FastifyInstance } from 'fastify';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { PosCashMovement, PosSale } from '../api/src/pos/index.js';

/*
 * F2-F1 (dívida da F1, "listas do PDV devolvendo [] em vez de 403"): quem não tem `pos.view`
 * recebe 403 ACCESS_ACTION_DENIED nas listas de vendas e de movimentos de caixa do PDV, ANTES do
 * módulo e do banco (o PDV não é chamado). Quem vê o PDV continua recebendo a lista.
 */
const tenant = 'tenant_1';
const company = 'company-1';

async function token(actorId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

const members = [
  { id: 'manager-1', role: 'manager' },
  // F5-A1: contador (ver) e vendedor (ver e vender, só os seus) passaram a ter o PDV; sem PDV fica o atendente.
  { id: 'atendente-1', role: 'operator' },
  { id: 'contador-1', role: 'accountant' },
];

async function appWithMembers() {
  const context = await buildTestApp({}, {
    billing: cobrancaComPlano('business', tenant, company),
    usersFallbackData: {
      users: members.map(({ id }) => ({
        id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id },
        createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z',
      })),
    },
    membershipFallbackData: {
      tenantMemberships: members.map(({ id }) => ({ actorId: id, tenantId: tenant, role: 'operator', status: 'active' as const })),
      companyMemberships: members.map(({ id, role }) => ({ actorId: id, tenantId: tenant, companyId: company, role, status: 'active' as const })),
    },
  });
  const sale = { id: 'sale-1', total: 50 } as unknown as PosSale;
  const movement = { id: 'mov-1', amount: 5 } as unknown as PosCashMovement;
  const listSales = vi.spyOn(context.app.pos, 'listSales').mockResolvedValue([sale]);
  const listMovements = vi.spyOn(context.app.pos, 'listCashMovements').mockResolvedValue([movement]);
  return Object.assign(context, { listSales, listMovements });
}

async function get(app: FastifyInstance, actorId: string, url: string) {
  return app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${await token(actorId)}` } });
}

describe('F2-F1: listas do PDV sem pos.view → 403', () => {
  it('atendente (sem PDV): 403 ACCESS_ACTION_DENIED e o PDV não é consultado', async () => {
    const context = await appWithMembers();
    try {
      for (const actor of ['atendente-1']) {
        for (const url of ['/api/pos/sales', '/api/pos/cash-movements']) {
          const response = await get(context.app, actor, url);
          expect(response.statusCode, `${actor} ${url}: ${response.body}`).toBe(403);
          expect(response.json().error?.code ?? response.json().code, response.body).toBe('ACCESS_ACTION_DENIED');
          expect(response.body).not.toContain('sale-1');
          expect(response.body).not.toContain('mov-1');
        }
      }
      expect(context.listSales).not.toHaveBeenCalled();
      expect(context.listMovements).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it('administrador e contador (F5-A1: o contador vê o caixa) recebem as listas', async () => {
    const context = await appWithMembers();
    try {
      for (const actor of ['manager-1', 'contador-1']) {
        const sales = await get(context.app, actor, '/api/pos/sales');
        expect(sales.statusCode, sales.body).toBe(200);
        expect(sales.json().data).toHaveLength(1);
        const movements = await get(context.app, actor, '/api/pos/cash-movements');
        expect(movements.statusCode, movements.body).toBe(200);
        expect(movements.json().data).toHaveLength(1);
      }
    } finally {
      await context.close();
    }
  });
});
