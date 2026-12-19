import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import * as posHandlers from '../api/src/routes/pos/pos.handlers.js';
import { membershipRoleToActorRole } from '../api/src/security/rbac/membership-actor-role.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyInstance } from 'fastify';
import type { EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * FIX-F5-O0 item 1 (auditoria da onda 0, MÉDIO, segurança): a A1 deu o PDV ao vendedor (só os seus) e criou o operador de
 * caixa (pos ver/criar/editar só os seus), mas as rotas ANTIGAS do caixa não sabiam limitar o "só os seus":
 *   - GET /api/pos/register/current mostrava o caixa de outro operador;
 *   - reabrir turno e cancelar venda exigiam só pos.edit (o operador de caixa tem) — contra a ADR-0008 §2.2;
 *   - fechar, vender e sangria/suprimento valiam em qualquer caixa.
 * Agora (ADR-0008 §2.2): reabrir = pos.approve; cancelar venda = pos.delete; fechar = pos.edit; abrir, vender, sangria e
 * suprimento = pos.create; e quem tem a ação só com "só os seus" lê e grava só o PRÓPRIO turno (dono do turno = quem o
 * abriu; a venda tem dono pelo turno): caixa atual de outro → null; turno ou venda alheios → 403 ACCESS_OWN_ONLY.
 * Quem tinha acesso antes da F5 (dono, administrador, financeiro e contador com ver, somente leitura) mantém o que tinha.
 * O perfil de cada pessoa é o preset de presets.ts; o PDV e o leitor do dono do turno são falsos (sem banco).
 */
const tenant = 'tenant_1';
const company = 'company-1';

const people = {
  'dono-1': 'dono',
  'admin-1': 'administrador',
  'financeiro-1': 'financeiro',
  'contador-1': 'contador',
  'leitura-1': 'somente_leitura',
  'atendente-1': 'atendente',
  'vendedor-1': 'vendedor',
  'vendedor-2': 'vendedor',
  'caixa-1': 'operador_caixa',
  'caixa-2': 'operador_caixa',
} as const satisfies Record<string, PresetProfileKey>;
type Person = keyof typeof people;

const registers = { caixa1: randomUUID(), vendedor1: randomUUID() };
const sales = { doCaixa1: randomUUID(), doVendedor1: randomUUID() };
const owners: Record<string, Person> = { [registers.caixa1]: 'caixa-1', [registers.vendedor1]: 'vendedor-1' };
const saleRegister: Record<string, string> = { [sales.doCaixa1]: registers.caixa1, [sales.doVendedor1]: registers.vendedor1 };
const current = { id: registers.caixa1, operator: 'Caixa 1', openedAt: '2026-12-13T10:00:00.000Z', initialAmount: 100, status: 'aberto' as const };

function accessOf(person: Person): EffectiveAccess {
  const preset = PRESET_PROFILES[people[person]];
  return {
    profileId: `perfil-${people[person]}`,
    profileName: preset.name,
    isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

async function token(person: Person): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  // Papel de gerente para todos: o RBAC grosso deixa passar e quem decide é o perfil (o preset da pessoa).
  const role = membershipRoleToActorRole('manager')!;
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role, allowedRoles: [role], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(person).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

function reached() {
  return Object.assign(new Error('Chegou ao serviço do PDV.'), { statusCode: 409, code: 'TEST_REACHED_SERVICE' });
}

type Reader = {
  registerOwner(scope: unknown, registerId: string): Promise<{ found: boolean; ownerId?: string }>;
  openRegisterOwner(scope: unknown): Promise<{ found: boolean; ownerId?: string }>;
  saleOwner(scope: unknown, saleId: string): Promise<{ found: boolean; ownerId?: string }>;
};

const setReader = (posHandlers as Record<string, unknown>).setPosShiftOwnerReader as ((app: FastifyInstance, reader: Reader) => void) | undefined;

let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await context?.app.close();
  context = undefined;
});

async function appWith(options: { openRegister?: string | null } = {}) {
  const ids = Object.keys(people) as Person[];
  context = await buildTestApp({}, {
    usersFallbackData: {
      users: ids.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z' })),
    },
    membershipFallbackData: {
      tenantMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, role: 'operator', status: 'active' as const })),
      companyMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, companyId: company, role: 'manager', status: 'active' as const })),
    },
  });
  const { app } = context;
  vi.spyOn(app.access, 'forRequest').mockImplementation(async (request) => accessOf(request.actor!.id as Person));
  vi.spyOn(app.workspaceModuleAccess, 'assertEnabled').mockResolvedValue(undefined);
  vi.spyOn(app.pos, 'getCurrentRegister').mockResolvedValue(current);
  const service = ['openRegister', 'closeRegister', 'reopenRegister', 'finalizeSale', 'cancelSale', 'createCashMovement', 'getIntegrationOutboxStatus'] as const;
  const calls = service.map((name) => vi.spyOn(app.pos, name).mockRejectedValue(reached()));
  const open = options.openRegister === undefined ? registers.caixa1 : options.openRegister;
  const reader = {
    registerOwner: vi.fn(async (_scope: unknown, registerId: string) => (owners[registerId] ? { found: true, ownerId: owners[registerId] } : { found: false })),
    openRegisterOwner: vi.fn(async () => (open ? { found: true, ownerId: owners[open] } : { found: false })),
    saleOwner: vi.fn(async (_scope: unknown, saleId: string) => {
      const register = saleRegister[saleId];
      return register ? { found: true, ownerId: owners[register] } : { found: false };
    }),
  };
  setReader?.(app, reader);
  const reads = () => reader.registerOwner.mock.calls.length + reader.openRegisterOwner.mock.calls.length + reader.saleOwner.mock.calls.length;
  const serviceCalls = () => calls.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  return { app, reads, serviceCalls };
}

type Call = { method: 'GET' | 'POST'; url: string; payload?: Record<string, unknown> };
const item = { productId: 'produto-1', name: 'Produto SINTETICO', unitPrice: 10, quantity: 1 };
const route = {
  current: { method: 'GET', url: `/api/pos/register/current?companyId=${company}` },
  outbox: { method: 'GET', url: `/api/pos/integration-outbox/status?companyId=${company}` },
  open: { method: 'POST', url: `/api/pos/registers/open?companyId=${company}`, payload: { operator: 'Caixa', initialAmount: 0 } },
  close: (id: string) => ({ method: 'POST', url: `/api/pos/registers/${id}/close?companyId=${company}`, payload: { informedAmount: 0 } }),
  reopen: (id: string) => ({ method: 'POST', url: `/api/pos/registers/${id}/reopen?companyId=${company}`, payload: {} }),
  finalize: { method: 'POST', url: `/api/pos/sales/finalize?companyId=${company}`, payload: { items: [item], payments: [{ method: 'dinheiro', amount: 10 }], discount: 0, subtotal: 10, total: 10 } },
  cancel: (id: string) => ({ method: 'POST', url: `/api/pos/sales/${id}/cancel?companyId=${company}`, payload: { reason: 'Erro de digitação', operator: 'Caixa' } }),
  sangria: { method: 'POST', url: `/api/pos/cash-movements?companyId=${company}`, payload: { type: 'sangria', amount: 5, operator: 'Caixa' } },
  suprimento: { method: 'POST', url: `/api/pos/cash-movements?companyId=${company}`, payload: { type: 'suprimento', amount: 5, operator: 'Caixa' } },
} as const satisfies Record<string, Call | ((id: string) => Call)>;

async function call(app: FastifyInstance, person: Person, target: Call) {
  return app.inject({
    method: target.method,
    url: target.url,
    headers: { authorization: `Bearer ${await token(person)}`, 'idempotency-key': `fix-f5-o0-${randomUUID()}` },
    ...(target.payload ? { payload: target.payload } : {}),
  });
}

/** Resultado resumido: passou pelo acesso (chegou ao serviço do PDV) ou o código do 403. */
async function outcome(app: FastifyInstance, person: Person, target: Call): Promise<string> {
  const response = await call(app, person, target);
  const body = response.json() as { error?: { code?: string }; code?: string };
  const code = body.error?.code ?? body.code;
  if (response.statusCode === 409 && code === 'TEST_REACHED_SERVICE') return 'chegou';
  // F5-L1: a escrita antiga foi cortada — quem passa do perfil recebe 410 RESOURCE_MOVED com o caminho novo (nada chega ao serviço).
  if (response.statusCode === 410 && code === 'RESOURCE_MOVED') return 'cortada';
  if (response.statusCode === 403) return String(code);
  return `${response.statusCode}:${String(code)}`;
}

/*
 * F5-L1: as rotas antigas de ESCRITA (abrir, fechar, reabrir, vender, cancelar, sangria/suprimento) respondem 410 depois do
 * perfil. As ações da ADR-0008 §2.2 continuam valendo AQUI (403 ACCESS_ACTION_DENIED antes do 410); o "só os seus" pelo dono
 * do turno passou a ser provado só no caminho novo (/api/pos/v2/shifts*, /api/pos/v2/sales*: pos-shift-endpoint.test.ts,
 * pos-v2-sales-endpoint e as integrações da D2/D3), porque a rota antiga não lê mais nenhum turno (nada é revelado).
 */
describe('FIX-F5-O0: PDV antigo — ações da ADR-0008 §2.2 e "só os seus" pelo dono do turno', () => {
  it('o leitor do dono do turno existe e pode ser trocado (sem banco nos testes)', () => {
    expect(typeof setReader).toBe('function');
  });

  it('reabrir turno exige pos.approve: operador de caixa e vendedor não reabrem (nem o próprio); dono e administrador reabrem', async () => {
    const { app } = await appWith();
    expect(await outcome(app, 'caixa-1', route.reopen(registers.caixa1))).toBe('ACCESS_ACTION_DENIED');
    expect(await outcome(app, 'vendedor-1', route.reopen(registers.vendedor1))).toBe('ACCESS_ACTION_DENIED');
    expect(await outcome(app, 'financeiro-1', route.reopen(registers.caixa1))).toBe('ACCESS_ACTION_DENIED');
    expect(await outcome(app, 'dono-1', route.reopen(registers.caixa1))).toBe('cortada');
    expect(await outcome(app, 'admin-1', route.reopen(registers.vendedor1))).toBe('cortada');
  });

  it('cancelar venda exige pos.delete: operador de caixa e vendedor não cancelam (nem venda do próprio turno); dono e administrador cancelam', async () => {
    const { app } = await appWith();
    expect(await outcome(app, 'caixa-1', route.cancel(sales.doCaixa1))).toBe('ACCESS_ACTION_DENIED');
    expect(await outcome(app, 'vendedor-1', route.cancel(sales.doVendedor1))).toBe('ACCESS_ACTION_DENIED');
    expect(await outcome(app, 'contador-1', route.cancel(sales.doCaixa1))).toBe('ACCESS_ACTION_DENIED');
    expect(await outcome(app, 'dono-1', route.cancel(sales.doCaixa1))).toBe('cortada');
    expect(await outcome(app, 'admin-1', route.cancel(sales.doVendedor1))).toBe('cortada');
  });

  it('caixa atual: o operador vê o próprio turno; outro operador e o vendedor recebem "não há caixa aberto" (null)', async () => {
    const { app } = await appWith();
    for (const [person, expected] of [['caixa-1', current], ['caixa-2', null], ['vendedor-1', null]] as const) {
      const response = await call(app, person, route.current);
      expect(response.statusCode, person).toBe(200);
      expect((response.json() as { data: unknown }).data, person).toEqual(expected);
    }
  });

  it('caixa atual: quem via antes da F5 (dono, administrador, financeiro, contador, somente leitura) continua vendo, sem ler o dono do turno', async () => {
    const { app, reads } = await appWith();
    for (const person of ['dono-1', 'admin-1', 'financeiro-1', 'contador-1', 'leitura-1'] as const) {
      const response = await call(app, person, route.current);
      expect(response.statusCode, person).toBe(200);
      expect((response.json() as { data: unknown }).data, person).toEqual(current);
    }
    expect(reads()).toBe(0);
    expect(await outcome(app, 'atendente-1', route.current)).toBe('ACCESS_ACTION_DENIED');
  });

  it('fechar (F5-L1): quem tem pos.edit recebe 410 sem ler o turno nem chegar ao serviço; o "só os seus" é do caminho novo', async () => {
    const { app, serviceCalls, reads } = await appWith();
    expect(await outcome(app, 'caixa-2', route.close(registers.caixa1))).toBe('cortada');
    expect(await outcome(app, 'vendedor-1', route.close(registers.caixa1))).toBe('cortada');
    expect(await outcome(app, 'caixa-1', route.close(registers.caixa1))).toBe('cortada');
    expect(serviceCalls()).toBe(0);
    expect(reads()).toBe(0);
  });

  it('R-F5-06 (F5-L1): o vendedor continua com pos.create/pos.edit (passa do perfil) e recebe 410 nas rotas antigas', async () => {
    const { app, serviceCalls } = await appWith({ openRegister: null });
    expect(await outcome(app, 'vendedor-1', route.open)).toBe('cortada');
    expect(await outcome(app, 'vendedor-1', route.close(registers.vendedor1))).toBe('cortada');
    expect(await outcome(app, 'vendedor-2', route.close(registers.vendedor1))).toBe('cortada');
    expect(await outcome(app, 'vendedor-1', route.close(registers.caixa1))).toBe('cortada');
    expect(serviceCalls()).toBe(0);
  });

  it('vender, sangria e suprimento (F5-L1): 410 para quem tem pos.create, sem ler o turno aberto nem chegar ao serviço', async () => {
    const { app, serviceCalls, reads } = await appWith();
    for (const target of [route.finalize, route.sangria, route.suprimento]) {
      expect(await outcome(app, 'caixa-2', target), target.url).toBe('cortada');
      expect(await outcome(app, 'vendedor-1', target), target.url).toBe('cortada');
      expect(await outcome(app, 'caixa-1', target), target.url).toBe('cortada');
    }
    expect(serviceCalls()).toBe(0);
    expect(reads()).toBe(0);
  });

  it('sem turno aberto (F5-L1): abrir, vender e sangria pela rota antiga → 410 (nunca 403 de domínio)', async () => {
    const { app } = await appWith({ openRegister: null });
    expect(await outcome(app, 'caixa-2', route.open)).toBe('cortada');
    expect(await outcome(app, 'caixa-2', route.finalize)).toBe('cortada');
    expect(await outcome(app, 'caixa-2', route.sangria)).toBe('cortada');
  });

  it('dono e administrador continuam podendo tudo em qualquer turno, sem ler o dono do turno', async () => {
    const { app, reads } = await appWith();
    for (const person of ['dono-1', 'admin-1'] as const) {
      for (const target of [route.open, route.close(registers.caixa1), route.reopen(registers.caixa1), route.finalize, route.cancel(sales.doCaixa1), route.sangria, route.suprimento]) {
        expect(await outcome(app, person, target), `${person} ${target.url}`).toBe('cortada');
      }
      expect(await outcome(app, person, route.outbox), `${person} outbox`).toBe('chegou');
    }
    expect(reads()).toBe(0);
  });

  it('quem tinha acesso antes da F5 mantém exatamente o que tinha: financeiro, contador e somente leitura só veem', async () => {
    const { app } = await appWith();
    for (const person of ['financeiro-1', 'contador-1', 'leitura-1'] as const) {
      expect(await outcome(app, person, route.outbox), person).toBe('chegou');
      for (const target of [route.open, route.close(registers.caixa1), route.finalize, route.sangria]) {
        expect(await outcome(app, person, target), `${person} ${target.url}`).toBe('ACCESS_ACTION_DENIED');
      }
    }
  });

  it('diagnóstico do outbox é da empresa inteira: "só os seus" (caixa, vendedor) → 403 ACCESS_OWN_ONLY', async () => {
    const { app } = await appWith();
    expect(await outcome(app, 'caixa-1', route.outbox)).toBe('ACCESS_OWN_ONLY');
    expect(await outcome(app, 'vendedor-1', route.outbox)).toBe('ACCESS_OWN_ONLY');
  });
});
