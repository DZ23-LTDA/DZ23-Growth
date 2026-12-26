import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { membershipRoleToActorRole } from '../api/src/security/rbac/membership-actor-role.js';
import { InMemoryWorkspaceModuleAccessService, WorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano, cobrancaComPlanoPara } from './helpers/entitlements.js';

import type { FastifyInstance } from 'fastify';
import type { BillingService as BillingServiceType } from '../api/src/billing/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceModuleAccess, WorkspaceModuleScope, WorkspaceRecordData } from '../api/src/workspace-records/index.js';

/*
 * F1-FIX16 item 1: as rotas do PDV (caixa, vendas, sangria/suprimento, orçamentos, suspensas,
 * devoluções, comissões, operadores, auditoria) não conferiam se o módulo PDV está ligado na
 * empresa nem se a licença inclui o PDV; só `GET /api/pos/sales` conferia. Agora todas seguem a
 * ordem das outras áreas (estoque, notas fiscais): autenticação → perfil → módulo/licença → corpo
 * e banco. Módulo desligado: 409 WORKSPACE_MODULE_NOT_INSTALLED; licença sem PDV: 403 do billing;
 * nenhum dos dois chega ao PDV nem grava registro. Perfil sem a ação continua 403 do perfil antes
 * (business-routes-access-fix13.test.ts, teste de ordem).
 */
const tenant = 'tenant_1';
const company = 'company-1';
const members = {
  'dono-1': { role: 'company_owner' },
  // F5-A1: o contador passou a ver o caixa; quem não tem o PDV no perfil é o atendente (papel operator).
  'atendente-1': { role: 'operator' },
} as const;
type Member = keyof typeof members;

async function token(actorId: Member): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const role = membershipRoleToActorRole(members[actorId].role)!;
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role, allowedRoles: [role], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

/** Cobrança com assinatura ativa num plano em que o direito do PDV (`modules.business`) está desligado. */
function cobrancaSemPdv(): BillingServiceType {
  return cobrancaComPlanoPara('business', [{ tenantId: tenant, companyId: company }], ['modules.business']);
}

/** O serviço de módulos real (estado salvo + licença), criado depois do app (precisa dos registros e da cobrança). */
class LazyRealModuleAccess implements WorkspaceModuleAccess {
  real?: WorkspaceModuleAccessService;
  async assertEnabled(scope: WorkspaceModuleScope, moduleId: string): Promise<void> {
    return this.real!.assertEnabled(scope, moduleId);
  }
}

/** Chegou ao serviço do PDV/registros: 409 conhecido, nunca 500. */
function reached() {
  return Object.assign(new Error('Chegou ao serviço.'), { statusCode: 409, code: 'TEST_REACHED_SERVICE' });
}

async function appFor(options: { billing: BillingServiceType; moduleAccess: WorkspaceModuleAccess; moduleStates?: WorkspaceRecordData[] }) {
  const memberIds = Object.keys(members) as Member[];
  const context = await buildTestApp({}, {
    billing: options.billing,
    moduleAccess: options.moduleAccess,
    usersFallbackData: {
      users: memberIds.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z' })),
    },
    membershipFallbackData: {
      tenantMemberships: memberIds.map((id) => ({ actorId: id, tenantId: tenant, role: 'operator', status: 'active' as const })),
      companyMemberships: memberIds.map((id) => ({ actorId: id, tenantId: tenant, companyId: company, role: members[id].role, status: 'active' as const })),
    },
  });
  if (options.moduleAccess instanceof LazyRealModuleAccess) {
    options.moduleAccess.real = new WorkspaceModuleAccessService(context.app.workspaceRecords, context.app.billing.features);
  }
  // O app de teste não tem banco: todo método do PDV responde "chegou" (409 conhecido). Toda
  // chamada ao PDV conta; dos registros, conta tudo menos a leitura do estado dos módulos (que é o
  // próprio controle de módulo).
  const posCalls = Object.getOwnPropertyNames(Object.getPrototypeOf(context.app.pos))
    .filter((name) => name !== 'constructor' && typeof (context.app.pos as unknown as Record<string, unknown>)[name] === 'function')
    .map((name) => vi.spyOn(context.app.pos as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, name).mockRejectedValue(reached()));
  const records = context.app.workspaceRecords;
  const recordCalls = [
    vi.spyOn(records, 'create').mockRejectedValue(reached()), vi.spyOn(records, 'update').mockRejectedValue(reached()),
    vi.spyOn(records, 'delete').mockRejectedValue(reached()), vi.spyOn(records, 'get').mockRejectedValue(reached()),
  ];
  const moduleStates = options.moduleStates ?? [];
  const listAll = vi.spyOn(records, 'listAll').mockImplementation(async (input) => input.resource === 'modules' ? moduleStates : Promise.reject(reached()));
  const list = vi.spyOn(records, 'list').mockImplementation(async (input) => input.resource === 'modules'
    ? { items: moduleStates, total: moduleStates.length, page: 1, pageSize: 100 }
    : Promise.reject(reached()));
  const notModules = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter((args) => (args[0] as { resource?: string } | undefined)?.resource !== 'modules').length;
  const serviceCalls = () => posCalls.reduce((sum, spy) => sum + spy.mock.calls.length, 0)
    + recordCalls.reduce((sum, spy) => sum + spy.mock.calls.length, 0) + notModules(listAll) + notModules(list);
  return Object.assign(context, { serviceCalls });
}

type Route = { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: Record<string, unknown> };
const id = '11111111-1111-4111-8111-111111111111';
const item = { productId: 'produto-1', name: 'Produto', unitPrice: 10, quantity: 1 };

/** Todas as rotas do PDV (núcleo e avançado). */
const posRoutes: Route[] = [
  { method: 'GET', url: '/api/pos/register/current' },
  { method: 'GET', url: '/api/pos/integration-outbox/status' },
  { method: 'GET', url: '/api/pos/sales' },
  { method: 'GET', url: '/api/pos/cash-movements' },
  { method: 'GET', url: '/api/pos/advanced' },
  { method: 'POST', url: '/api/pos/registers/open', payload: { operator: 'Caixa', initialAmount: 0 } },
  { method: 'POST', url: `/api/pos/registers/${id}/close`, payload: { informedAmount: 0 } },
  { method: 'POST', url: `/api/pos/registers/${id}/reopen`, payload: {} },
  { method: 'POST', url: '/api/pos/sales/finalize', payload: { items: [item], payments: [{ method: 'dinheiro', amount: 10 }], discount: 0, subtotal: 10, total: 10 } },
  { method: 'POST', url: `/api/pos/sales/${id}/cancel`, payload: { reason: 'Erro de digitação', operator: 'Caixa' } },
  { method: 'POST', url: '/api/pos/cash-movements', payload: { type: 'sangria', amount: 5, operator: 'Caixa' } },
  { method: 'POST', url: '/api/pos/cash-movements', payload: { type: 'suprimento', amount: 5, operator: 'Caixa' } },
  { method: 'POST', url: '/api/pos/advanced/suspended', payload: { operator: 'Caixa', items: [item], idempotencyKey: 'suspensa-0001' } },
  { method: 'POST', url: `/api/pos/advanced/suspended/${id}/resume` },
  { method: 'DELETE', url: `/api/pos/advanced/suspended/${id}` },
  { method: 'POST', url: '/api/pos/advanced/quotes', payload: { validUntil: '2026-12-31', items: [item], total: 10, idempotencyKey: 'orcamento-0001' } },
  { method: 'PATCH', url: `/api/pos/advanced/quotes/${id}`, payload: { status: 'cancelado' } },
  { method: 'DELETE', url: `/api/pos/advanced/quotes/${id}` },
  { method: 'POST', url: '/api/pos/advanced/returns', payload: { saleId: id, operator: 'Caixa', refundMethod: 'dinheiro', reason: 'defeito', idempotencyKey: 'devolucao-0001' } },
  // F2-I3: regra e pagamento de comissão antigos saíram (410 antes do módulo, legacy-resources-moved.test.ts).
  { method: 'POST', url: '/api/pos/advanced/commissions', payload: { saleId: id, idempotencyKey: 'comissao-0001' } },
  { method: 'POST', url: '/api/pos/advanced/operators', payload: { name: 'Ana', pin: '1234', role: 'operador' } },
  { method: 'POST', url: '/api/pos/advanced/operators/verify', payload: { pin: '1234' } },
  { method: 'DELETE', url: `/api/pos/advanced/operators/${id}` },
  { method: 'POST', url: '/api/pos/advanced/audit', payload: { operator: 'Caixa', action: 'sangria' } },
];

/** F5-L1: escritas antigas do PDV cortadas (410 RESOURCE_MOVED depois do perfil, do módulo e da licença). */
const legacyWriteRoutes = new Set([
  'POST /api/pos/registers/open', `POST /api/pos/registers/${id}/close`, `POST /api/pos/registers/${id}/reopen`,
  'POST /api/pos/sales/finalize', `POST /api/pos/sales/${id}/cancel`, 'POST /api/pos/cash-movements',
  // F7-LOTE-IA: o orçamento se cria e se recusa em Vendas.
  'POST /api/pos/advanced/quotes', `DELETE /api/pos/advanced/quotes/${id}`,
]);

async function send(app: FastifyInstance, actor: Member, route: Route) {
  return app.inject({
    method: route.method,
    url: route.url,
    headers: { authorization: `Bearer ${await token(actor)}`, 'idempotency-key': `fix16-${randomUUID()}` },
    ...(route.payload === undefined ? {} : { payload: route.payload }),
  });
}

function errorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string } | null; code?: string };
    return parsed.error?.code ?? parsed.code;
  } catch {
    return undefined;
  }
}

async function expectEveryRoute(context: Awaited<ReturnType<typeof appFor>>, member: Member, expected: (status: number, code: string | undefined) => boolean, description: string) {
  const problems: string[] = [];
  for (const route of posRoutes) {
    const before = context.serviceCalls();
    const response = await send(context.app, member, route);
    const calls = context.serviceCalls() - before;
    const code = errorCode(response.body);
    if (!expected(response.statusCode, code) || calls > 0) {
      problems.push(`${route.method} ${route.url} → ${response.statusCode} ${code ?? ''} (serviço chamado ${calls}x; esperado ${description}, sem serviço)`);
    }
  }
  expect(problems.join('\n')).toBe('');
}

describe('F1-FIX16: o PDV confere módulo e licença em todas as rotas', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('módulo PDV desligado na empresa: o dono recebe 409 WORKSPACE_MODULE_NOT_INSTALLED em toda rota, sem tocar o PDV', async () => {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    moduleAccess.disable({ tenantId: tenant, companyId: company }, 'pos');
    const context = await appFor({ billing: cobrancaComPlano('business', tenant, company), moduleAccess });
    try {
      await expectEveryRoute(context, 'dono-1', (status, code) => status === 409 && code === 'WORKSPACE_MODULE_NOT_INSTALLED', '409 WORKSPACE_MODULE_NOT_INSTALLED');
    } finally {
      await context.close();
    }
  });

  it('módulo desligado salvo pela empresa (serviço real de módulos): mesmo 409, sem tocar o PDV', async () => {
    const moduleAccess = new LazyRealModuleAccess();
    const context = await appFor({
      billing: cobrancaComPlano('business', tenant, company), moduleAccess,
      moduleStates: [{ id: randomUUID(), recordType: 'module_state', moduleId: 'pos', enabled: false }],
    });
    try {
      await expectEveryRoute(context, 'dono-1', (status, code) => status === 409 && code === 'WORKSPACE_MODULE_NOT_INSTALLED', '409 WORKSPACE_MODULE_NOT_INSTALLED');
    } finally {
      await context.close();
    }
  });

  it('plano sem o PDV: o dono recebe 403 BILLING_FEATURE_DISABLED em toda rota, sem tocar o PDV', async () => {
    const moduleAccess = new LazyRealModuleAccess();
    const context = await appFor({ billing: cobrancaSemPdv(), moduleAccess });
    try {
      await expectEveryRoute(context, 'dono-1', (status, code) => status === 403 && code === 'BILLING_FEATURE_DISABLED', '403 BILLING_FEATURE_DISABLED');
    } finally {
      await context.close();
    }
  });

  it('controle: com o módulo ligado e o plano com PDV, o dono passa do módulo e da licença', async () => {
    const moduleAccess = new LazyRealModuleAccess();
    const context = await appFor({ billing: cobrancaComPlano('business', tenant, company), moduleAccess });
    try {
      for (const route of posRoutes) {
        const before = context.serviceCalls();
        const response = await send(context.app, 'dono-1', route);
        const code = errorCode(response.body) ?? '';
        expect(/MODULE|BILLING|LICENSE/u.test(code), `${route.method} ${route.url} → ${response.statusCode} ${code}`).toBe(false);
        expect(response.statusCode, `${route.method} ${route.url} → ${response.body}`).toBeLessThan(500);
        // Junção O9 (F5-L1): a escrita antiga do PDV foi cortada. Ordem: perfil (403) → módulo/licença (409/403, testes acima)
        // → 410 RESOURCE_MOVED com o caminho novo em `details.next`, sem tocar o PDV nem os registros.
        if (legacyWriteRoutes.has(`${route.method} ${route.url}`)) {
          expect(response.statusCode, `${route.method} ${route.url}`).toBe(410);
          expect(code).toBe('RESOURCE_MOVED');
          expect((JSON.parse(response.body) as { error?: { details?: { next?: string } } }).error?.details?.next ?? '').toMatch(route.url.includes('/quotes') ? /^\/api\/sales\/documents/u : /^\/api\/pos\/v2\//u);
          expect(context.serviceCalls() - before, `${route.method} ${route.url}`).toBe(0);
        }
      }
    } finally {
      await context.close();
    }
  });

  it('ordem: perfil sem a ação recebe 403 do perfil antes do módulo desligado e da licença sem PDV', async () => {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    moduleAccess.disable({ tenantId: tenant, companyId: company }, 'pos');
    const context = await appFor({ billing: cobrancaSemPdv(), moduleAccess });
    try {
      const problems: string[] = [];
      // O atendente não tem o PDV nem cria/edita/exclui vendas: toda rota com ação do perfil dá 403 do perfil.
      for (const route of posRoutes.filter((candidate) => candidate.method !== 'GET' || candidate.url === '/api/pos/register/current' || candidate.url === '/api/pos/integration-outbox/status')) {
        const response = await send(context.app, 'atendente-1', route);
        const code = errorCode(response.body);
        if (response.statusCode !== 403 || code !== 'ACCESS_ACTION_DENIED') problems.push(`${route.method} ${route.url} → ${response.statusCode} ${code ?? ''}`);
      }
      expect(problems.join('\n')).toBe('');
    } finally {
      await context.close();
    }
  });
});
