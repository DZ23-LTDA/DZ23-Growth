import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { posTefRouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-tef.js';
import { F5_OWN_SCOPE } from '../api/src/access-control/route-inventory/f5-own-scope.js';
import { TefService, TefSimulatorAdapter, inMemoryTefBackend } from '../api/src/pos/tef/index.js';
import { startTefSimulator, type TefSimulator } from '../scripts/simuladores/tef-simulador.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { InMemoryTefBackend } from '../api/src/pos/tef/index.js';

/*
 * Correção O8 (P-D7-b): GET /api/pos/v2/tef/shifts/:shiftId/summary — resumo do cartão do turno para o fechamento na tela
 * (aprovado na maquininha por forma, em aberto, aprovadas sem venda), tudo calculado no servidor. 403 antes de qualquer leitura;
 * "só os seus" no turno alheio → 404 igual ao inexistente; turno de outra empresa → 404; `feeCents` (taxa do adquirente) só
 * para quem vê a conciliação de cartões. Cobranças feitas pelo simulador local da maquininha (127.0.0.1). Dados SINTÉTICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const TERMINAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TERMINAL_2 = 'abababab-abab-4bab-8bab-abababababab';
const SHIFT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SHIFT_OF_OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FOREIGN_SHIFT = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const FOREIGN_TERMINAL = '12121212-1212-4212-8212-121212121212';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';
const OPERATOR = 'vendedor-1';
const ROUTE = 'GET /api/pos/v2/tef/shifts/:shiftId/summary';
const url = (shiftId: string) => `/api/pos/v2/tef/shifts/${shiftId}/summary`;

const access = (grants: EffectiveAccess['grants']): EffectiveAccess => ({
  profileId: 'test:o8', profileName: 'Teste O8', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWN_ONLY_CASHIER = access([{ resource: 'pos', actions: ['view', 'create'], ownOnly: true }]);
const CASHIER = access([{ resource: 'pos', actions: ['view', 'create'], ownOnly: false }]);
const MANAGER = access([{ resource: 'pos', actions: ['view'], ownOnly: false }, { resource: 'reconciliation', actions: ['view'], ownOnly: false }]);

let simulator: TefSimulator;
let keySeq = 0;
const closers: Array<() => Promise<void>> = [];

beforeAll(async () => {
  simulator = await startTefSimulator({ slowMs: 2_000 });
});

afterAll(async () => {
  await simulator.close();
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length > 0) await closers.pop()!();
});

async function seeded(): Promise<InMemoryTefBackend> {
  const backend = inMemoryTefBackend();
  backend.memory.addTerminal(SCOPE, { id: TERMINAL, code: 'CAIXA-2', active: true });
  backend.memory.addTerminal(SCOPE, { id: TERMINAL_2, code: 'CAIXA-3', active: true });
  backend.memory.addTerminal(OTHER, { id: FOREIGN_TERMINAL, code: 'CAIXA-9', active: true });
  backend.memory.addShift(SCOPE, { id: SHIFT, terminalId: TERMINAL, createdBy: OPERATOR });
  backend.memory.addShift(SCOPE, { id: SHIFT_OF_OTHER, terminalId: TERMINAL_2, createdBy: 'operador-2' });
  backend.memory.addShift(OTHER, { id: FOREIGN_SHIFT, terminalId: FOREIGN_TERMINAL, createdBy: 'dono-2' });
  backend.memory.setFeeConfig(SCOPE, { credito: { '*': 20_000 }, debito: { '*': 10_000 } });
  const service = new TefService({ backend, provider: new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 1_500 }) });
  const charge = async (scope: typeof SCOPE, shiftId: string, terminalId: string, actorId: string, method: 'debito' | 'credito', amountCents: number) => {
    keySeq += 1;
    await service.start({ scope, actorId, ownOnly: false, audit: async () => undefined }, {
      terminalId, shiftId, cartRef: `carrinho-o8-${keySeq}`, method, installments: 1, amountCents,
    }, `chave-o8-resumo-${String(keySeq).padStart(4, '0')}-${Date.now()}`);
  };
  await charge(SCOPE, SHIFT, TERMINAL, OPERATOR, 'credito', 10_000);
  await charge(SCOPE, SHIFT, TERMINAL, OPERATOR, 'debito', 2_550);
  await charge(SCOPE, SHIFT_OF_OTHER, TERMINAL_2, 'operador-2', 'credito', 7_000);
  await charge(OTHER, FOREIGN_SHIFT, FOREIGN_TERMINAL, 'dono-2', 'credito', 9_100);
  return backend;
}

async function appAs(profile: EffectiveAccess) {
  const backend = await seeded();
  const context = await buildTestApp({}, { ...accessTestMemberData(), posTef: { backend, provider: null, requireModule: async () => undefined } });
  await context.app.ready();
  closers.push(() => context.close());
  vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(profile);
  const transactions = vi.spyOn(backend, 'transaction');
  const get = async (shiftId: string, actor = OPERATOR) => {
    const response = await sendAs(context.app, actor, { method: 'GET', url: url(shiftId) });
    return { status: response.statusCode, code: errorCode(response.body), body: JSON.parse(response.body) as { data?: { summary?: Record<string, unknown> }; error?: { message?: string } } };
  };
  return { app: context.app, get, transactions };
}

describe('Correção O8 (P-D7-b): resumo TEF por turno', () => {
  it('a rota está no fragmento f5-pdv-tef (caixa: ver) e no escopo "só os seus" (dono do turno)', () => {
    const decision = posTefRouteAccess.routes[ROUTE];
    expect(decision && decision.kind === 'profile' ? decision.checks : null).toEqual([['pos', 'view']]);
    expect(F5_OWN_SCOPE[ROUTE]).toBe('dono');
  });

  it('perfil sem caixa: ver → 403 ACCESS_* antes de qualquer leitura (nenhuma transação aberta)', async () => {
    const { get, transactions } = await appAs(EMPTY_ACCESS);
    for (const shiftId of [SHIFT, UNKNOWN, FOREIGN_SHIFT]) {
      const response = await get(shiftId);
      expect(response.status, shiftId).toBe(403);
      expect(response.code ?? '', shiftId).toMatch(/^ACCESS_/u);
    }
    expect(transactions).not.toHaveBeenCalled();
  });

  it('quem vê a conciliação recebe aprovado por forma com a taxa; em aberto e aprovadas sem venda; números inteiros', async () => {
    const { get } = await appAs(MANAGER);
    const response = await get(SHIFT, 'admin-1');
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data?.summary).toEqual({
      approved: { credito: { count: 1, amountCents: 10_000, feeCents: 200 }, debito: { count: 1, amountCents: 2_550, feeCents: 26 } },
      open: { pendente: 0, incerta: 0, desfazendo: 0 },
      approvedWithoutSale: 2,
    });
  });

  it('sem custo (não vê a conciliação): o mesmo resumo SEM feeCents', async () => {
    const { get } = await appAs(CASHIER);
    const response = await get(SHIFT, 'admin-1');
    expect(response.status).toBe(200);
    expect(response.body.data?.summary).toEqual({
      approved: { credito: { count: 1, amountCents: 10_000 }, debito: { count: 1, amountCents: 2_550 } },
      open: { pendente: 0, incerta: 0, desfazendo: 0 },
      approvedWithoutSale: 2,
    });
    expect(JSON.stringify(response.body)).not.toContain('feeCents');
  });

  it('"só os seus": o próprio turno → 200; turno de outro operador → 404 igual ao inexistente, sem vazar números', async () => {
    const { get } = await appAs(OWN_ONLY_CASHIER);
    expect((await get(SHIFT)).status).toBe(200);
    const foreign = await get(SHIFT_OF_OTHER);
    const unknown = await get(UNKNOWN);
    expect([foreign.status, foreign.code]).toEqual([404, 'POS_TEF_SHIFT_NOT_FOUND']);
    expect(foreign.body.error?.message).toBe(unknown.body.error?.message);
    expect(JSON.stringify(foreign.body)).not.toMatch(/7000|amountCents/u);
  });

  it('turno de outra empresa → 404 igual ao inexistente (também para quem vê tudo); id fora do formato → 400', async () => {
    const { get } = await appAs(MANAGER);
    const other = await get(FOREIGN_SHIFT, 'admin-1');
    const unknown = await get(UNKNOWN, 'admin-1');
    expect([other.status, other.code]).toEqual([404, 'POS_TEF_SHIFT_NOT_FOUND']);
    expect(other.body.error?.message).toBe(unknown.body.error?.message);
    expect((await get('nao-e-uuid', 'admin-1')).status).toBe(400);
  });
});
