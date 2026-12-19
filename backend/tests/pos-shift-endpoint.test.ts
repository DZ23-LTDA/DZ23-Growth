import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { posShiftRouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-turno.js';
import { ShiftService, inMemoryShiftBackend } from '../api/src/pos/shifts/index.js';
import * as posHandlers from '../api/src/routes/pos/pos.handlers.js';
import { membershipRoleToActorRole } from '../api/src/security/rbac/membership-actor-role.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyInstance } from 'fastify';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F5-D2: rotas novas do turno (`/api/pos/v2/shifts*`, plugin pos-v2) com o turno em memória, e o ajuste das rotas antigas
 * (`/api/pos/registers*`, `/api/pos/cash-movements`, `/api/pos/sales/finalize`): a conferência do "só os seus" passa a
 * ser feita pelo serviço DENTRO da trava do turno — a rota antiga diz ao serviço que a pessoa só pode o próprio turno.
 * O perfil de cada pessoa é o preset de presets.ts; o app de teste registra o plugin (junção no app.ts) com o turno em memória deste teste.
 */
const tenant = 'tenant_1';
const company = 'company-1';

const people = {
  'dono-1': 'dono',
  'admin-1': 'administrador',
  'financeiro-1': 'financeiro',
  'atendente-1': 'atendente',
  'vendedor-1': 'vendedor',
  'caixa-1': 'operador_caixa',
  'caixa-2': 'operador_caixa',
} as const satisfies Record<string, PresetProfileKey>;
type Person = keyof typeof people;

function accessOf(person: Person): EffectiveAccess {
  const preset = PRESET_PROFILES[people[person]];
  return {
    profileId: `perfil-${people[person]}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

async function token(person: Person, companyId = company): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const role = membershipRoleToActorRole('manager')!;
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role, allowedRoles: [role], allowedCompanyIds: [{ companyId, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(person).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await context?.app.close();
  context = undefined;
});

async function appWith() {
  const ids = Object.keys(people) as Person[];
  const backend = inMemoryShiftBackend({ now: () => new Date('2026-12-13T15:00:00.000Z') });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  context = await buildTestApp({}, {
    // Junção F5 onda 2: o app de teste registra o plugin pos-v2 (app.ts); o teste só passa as dependências.
    posV2: { backend, audit, requireModule: async () => undefined },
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
  const terminal = backend.memory.seedTerminal({ tenantId: tenant, companyId: company });
  const transactions = vi.spyOn(backend, 'transaction');
  return { app, memory: backend.memory, backend, terminal, transactions, events };
}

async function call(app: FastifyInstance, person: Person, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: { authorization: `Bearer ${await token(person)}` }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: response.json() as { data?: Record<string, unknown> & { shift?: Record<string, unknown> }; error?: { code?: string; message?: string } } };
}

const key = () => `chave-endpoint-${randomUUID()}`;

async function open(app: FastifyInstance, person: Person, terminalId: string, initialAmountCents = 10000) {
  const response = await call(app, person, 'POST', '/api/pos/v2/shifts', { idempotencyKey: key(), terminalId, initialAmountCents, operator: `Operador ${person}` });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data!.shift!.id as string;
}

describe('F5-D2: rotas /api/pos/v2/shifts — acesso antes do corpo', () => {
  it('o fragmento de acesso cobre as 12 rotas do plugin', () => {
    expect(Object.keys(posShiftRouteAccess.routes).sort()).toEqual([
      'GET /api/pos/v2/shifts/:id', 'GET /api/pos/v2/shifts/:id/closing-preview', 'GET /api/pos/v2/shifts/:id/history', 'GET /api/pos/v2/shifts/current',
      'POST /api/pos/v2/shifts', 'POST /api/pos/v2/shifts/:id/accept-divergence', 'POST /api/pos/v2/shifts/:id/cancel-closing', 'POST /api/pos/v2/shifts/:id/cash-movements',
      'POST /api/pos/v2/shifts/:id/close', 'POST /api/pos/v2/shifts/:id/force-close', 'POST /api/pos/v2/shifts/:id/reopen', 'POST /api/pos/v2/shifts/:id/start-closing',
    ]);
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo e antes de qualquer leitura (nenhuma transação aberta)', async () => {
    const { app, transactions } = await appWith();
    const id = randomUUID();
    for (const [method, url] of [
      ['POST', '/api/pos/v2/shifts'], ['GET', `/api/pos/v2/shifts/current?terminalId=${randomUUID()}`], ['GET', `/api/pos/v2/shifts/${id}`],
      ['GET', `/api/pos/v2/shifts/${id}/closing-preview`], ['POST', `/api/pos/v2/shifts/${id}/cash-movements`], ['POST', `/api/pos/v2/shifts/${id}/close`],
      ['POST', `/api/pos/v2/shifts/${id}/reopen`], ['POST', `/api/pos/v2/shifts/${id}/force-close`], ['POST', `/api/pos/v2/shifts/${id}/accept-divergence`],
    ] as const) {
      const response = await call(app, 'atendente-1', method, url, method === 'POST' ? { lixo: true } : undefined);
      expect(response.status, url).toBe(403);
      expect(response.body.error?.code, url).toBe('ACCESS_ACTION_DENIED');
    }
    expect(transactions).not.toHaveBeenCalled();
  });

  it('reabrir, forçar e aceitar divergência sem pos.approve → 403 (operador de caixa e vendedor, mesmo no próprio turno); financeiro não opera o caixa', async () => {
    const { app, terminal } = await appWith();
    const shiftId = await open(app, 'caixa-1', terminal.id);
    for (const person of ['caixa-1', 'vendedor-1'] as const) {
      for (const action of ['reopen', 'force-close', 'accept-divergence']) {
        const response = await call(app, person, 'POST', `/api/pos/v2/shifts/${shiftId}/${action}`, {});
        expect(response.status, `${person} ${action}`).toBe(403);
        expect(response.body.error?.code, `${person} ${action}`).toBe('ACCESS_ACTION_DENIED');
      }
    }
    expect((await call(app, 'financeiro-1', 'POST', '/api/pos/v2/shifts', {})).body.error?.code).toBe('ACCESS_ACTION_DENIED');
  });
});

describe('F5-D2: rotas /api/pos/v2/shifts — fluxo em centavos e "só os seus"', () => {
  it('fluxo completo: abrir, sangria (idempotente), prévia, fechar, reabrir com aprovação, histórico com os dois fechamentos', async () => {
    const { app, terminal, memory } = await appWith();
    const shiftId = await open(app, 'caixa-1', terminal.id, 10000);
    const sangria = { idempotencyKey: key(), type: 'sangria', amountCents: 2500, reason: 'Cofre' };
    expect((await call(app, 'caixa-1', 'POST', `/api/pos/v2/shifts/${shiftId}/cash-movements`, sangria)).body.data).toMatchObject({ replayed: false, movement: { amountCents: 2500 } });
    expect((await call(app, 'caixa-1', 'POST', `/api/pos/v2/shifts/${shiftId}/cash-movements`, sangria)).body.data).toMatchObject({ replayed: true });
    expect(memory.rawMovements()).toHaveLength(1);
    const preview = (await call(app, 'caixa-1', 'GET', `/api/pos/v2/shifts/${shiftId}/closing-preview`)).body.data!;
    expect(preview.lines).toEqual([{ method: 'dinheiro', expectedCents: 7500 }]);
    const closed = await call(app, 'caixa-1', 'POST', `/api/pos/v2/shifts/${shiftId}/close`, {
      idempotencyKey: key(), previewHash: preview.previewHash, informed: [{ method: 'dinheiro', informedCents: 7500 }],
    });
    expect(closed.status).toBe(200);
    expect(closed.body.data).toMatchObject({ shift: { status: 'fechado', closingSeq: 1 }, closing: { closingSeq: 1 } });
    const detail = (await call(app, 'dono-1', 'GET', `/api/pos/v2/shifts/${shiftId}`)).body.data!;
    const reopened = await call(app, 'dono-1', 'POST', `/api/pos/v2/shifts/${shiftId}/reopen`, { idempotencyKey: key(), previewHash: detail.reopenPreviewHash, reason: 'Recontagem a pedido do dono' });
    expect(reopened.body.data).toMatchObject({ shift: { status: 'aberto', expectedAmountCents: null } });
    const again = (await call(app, 'caixa-1', 'GET', `/api/pos/v2/shifts/${shiftId}/closing-preview`)).body.data!;
    await call(app, 'caixa-1', 'POST', `/api/pos/v2/shifts/${shiftId}/close`, {
      idempotencyKey: key(), previewHash: again.previewHash, informed: [{ method: 'dinheiro', informedCents: 7400, justification: 'Faltou uma nota na recontagem' }],
    });
    const history = (await call(app, 'caixa-1', 'GET', `/api/pos/v2/shifts/${shiftId}/history`)).body.data!;
    expect((history.closings as Array<{ closingSeq: number }>).map((closing) => closing.closingSeq)).toEqual([1, 2]);
    expect((history.events as Array<{ eventType: string }>).map((event) => event.eventType)).toEqual(['aberto', 'sangria', 'fechamento', 'reabertura', 'fechamento']);
  });

  it('turno alheio para "só os seus" → 404 POS_SHIFT_NOT_FOUND (igual ao inexistente); turno atual de outro → nenhum; o dono vê', async () => {
    const { app, terminal } = await appWith();
    const shiftId = await open(app, 'caixa-1', terminal.id);
    for (const person of ['caixa-2', 'vendedor-1'] as const) {
      for (const [method, url, payload] of [
        ['GET', `/api/pos/v2/shifts/${shiftId}`, undefined],
        ['GET', `/api/pos/v2/shifts/${shiftId}/history`, undefined],
        ['POST', `/api/pos/v2/shifts/${shiftId}/cash-movements`, { idempotencyKey: key(), type: 'suprimento', amountCents: 100, reason: 'Troco' }],
        ['POST', `/api/pos/v2/shifts/${shiftId}/start-closing`, { idempotencyKey: key() }],
      ] as const) {
        const response = await call(app, person, method, url, payload);
        expect(response.status, `${person} ${url}`).toBe(404);
        expect(response.body.error?.code, `${person} ${url}`).toBe('POS_SHIFT_NOT_FOUND');
      }
      expect((await call(app, person, 'GET', `/api/pos/v2/shifts/current?terminalId=${terminal.id}`)).body.data).toEqual({ shift: null });
    }
    const missing = await call(app, 'caixa-2', 'GET', `/api/pos/v2/shifts/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error?.code).toBe('POS_SHIFT_NOT_FOUND');
    expect((await call(app, 'dono-1', 'GET', `/api/pos/v2/shifts/current?terminalId=${terminal.id}`)).body.data?.shift).toMatchObject({ id: shiftId });
  });

  it('R-F5-10: o histórico do turno (GET …/history) mostra o estorno em dinheiro de venda cancelada', async () => {
    const { app, terminal, memory, backend } = await appWith();
    const shiftId = await open(app, 'caixa-1', terminal.id, 5000);
    const saleId = randomUUID();
    memory.addSale({ tenantId: tenant, companyId: company }, { shiftId, payments: [{ method: 'dinheiro', amountCents: 1200 }], id: saleId });
    await new ShiftService(backend).refundCashForCancellationIn(undefined, {
      scope: { tenantId: tenant, companyId: company, businessUnitIds: [] }, actorId: 'dono-1', ownerOnly: false, foreignShift: 'forbidden',
    }, { originalShiftId: shiftId, saleId, amountCents: 1200, reason: 'Cliente desistiu', operator: 'Gerente' });
    const history = (await call(app, 'caixa-1', 'GET', `/api/pos/v2/shifts/${shiftId}/history`)).body.data!;
    expect((history.events as Array<{ eventType: string; amountCents: number | null; payload: Record<string, unknown> }>).filter((event) => event.eventType === 'estorno_venda'))
      .toEqual([expect.objectContaining({ amountCents: 1200, payload: expect.objectContaining({ saleId }) })]);
  });

  it('correção O8 (P-D7-a): GET /:id e /current trazem shift.summary do servidor (centavos inteiros); "só os seus" alheio → 404 sem resumo', async () => {
    const { app, terminal, memory } = await appWith();
    const shiftId = await open(app, 'caixa-1', terminal.id);
    const scope = { tenantId: tenant, companyId: company };
    memory.addSale(scope, { shiftId, payments: [{ method: 'dinheiro', amountCents: 1001 }], totalCents: 1001 });
    memory.addSale(scope, { shiftId, payments: [{ method: 'pix', amountCents: 1002 }], totalCents: 1002 });
    memory.addSale(scope, { shiftId, payments: [{ method: 'pix', amountCents: 3000 }], totalCents: 3000, status: 'cancelada' });
    const summary = { salesCount: 2, canceledCount: 1, totalSoldCents: 2003, averageTicketCents: 1002 };
    expect((await call(app, 'caixa-1', 'GET', `/api/pos/v2/shifts/${shiftId}`)).body.data?.shift?.summary).toEqual(summary);
    expect((await call(app, 'caixa-1', 'GET', `/api/pos/v2/shifts/current?terminalId=${terminal.id}`)).body.data?.shift?.summary).toEqual(summary);
    expect((await call(app, 'dono-1', 'GET', `/api/pos/v2/shifts/${shiftId}`)).body.data?.shift?.summary).toEqual(summary);
    const foreign = await call(app, 'caixa-2', 'GET', `/api/pos/v2/shifts/${shiftId}`);
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(foreign.body)).not.toMatch(/totalSoldCents|salesCount/u);
    expect((await call(app, 'caixa-2', 'GET', `/api/pos/v2/shifts/current?terminalId=${terminal.id}`)).body.data).toEqual({ shift: null });
  });

  it('turno de outra empresa → 404 igual ao inexistente', async () => {
    const { app, memory } = await appWith();
    const other = memory.seedTerminal({ tenantId: tenant, companyId: 'company-2' });
    const shift = await memory.insertShift(undefined, { tenantId: tenant, companyId: 'company-2' }, { terminalId: other.id, businessUnitId: null, operator: 'Outra', initialAmountCents: 0, actorId: 'dono-2' });
    const response = await call(app, 'dono-1', 'GET', `/api/pos/v2/shifts/${shift.id}`);
    expect(response.status).toBe(404);
    expect(response.body.error?.code).toBe('POS_SHIFT_NOT_FOUND');
  });

  it('corpo fora do formato → 400 (centavos fracionados, chave curta, campo desconhecido); erro de domínio em português', async () => {
    const { app, terminal } = await appWith();
    for (const payload of [
      { idempotencyKey: key(), terminalId: terminal.id, initialAmountCents: 10.5, operator: 'Caixa' },
      { idempotencyKey: 'curta', terminalId: terminal.id, initialAmountCents: 0, operator: 'Caixa' },
      { idempotencyKey: key(), terminalId: terminal.id, initialAmountCents: 0, operator: 'Caixa', initialAmount: 10 },
    ]) {
      expect((await call(app, 'caixa-1', 'POST', '/api/pos/v2/shifts', payload)).status).toBe(400);
    }
    await open(app, 'caixa-1', terminal.id);
    const conflict = await call(app, 'caixa-2', 'POST', '/api/pos/v2/shifts', { idempotencyKey: key(), terminalId: terminal.id, initialAmountCents: 0, operator: 'Caixa 2' });
    expect(conflict).toMatchObject({ status: 409, body: { error: { code: 'POS_SHIFT_ALREADY_OPEN' } } });
    expect(conflict.body.error?.message).toMatch(/Feche o turno atual ou use outro caixa/u);
  });

  it('a trilha de auditoria registra abrir e suprimento', async () => {
    const { app, terminal, events } = await appWith();
    const shiftId = await open(app, 'caixa-1', terminal.id);
    await call(app, 'caixa-1', 'POST', `/api/pos/v2/shifts/${shiftId}/cash-movements`, { idempotencyKey: key(), type: 'suprimento', amountCents: 500, reason: 'Troco' });
    expect(events.map((event) => event.action)).toEqual(['pos.shift.opened', 'pos.cash.suprimento']);
  });
});

describe('F5-D2: rotas antigas — "só os seus" conferido pelo serviço sob a trava do turno', () => {
  type Reader = { registerOwner: () => Promise<{ found: boolean; ownerId?: string }>; openRegisterOwner: () => Promise<{ found: boolean; ownerId?: string }>; saleOwner: () => Promise<{ found: boolean; ownerId?: string }> };
  const setReader = (posHandlers as Record<string, unknown>).setPosShiftOwnerReader as (app: FastifyInstance, reader: Reader) => void;

  // F5-L1: a rota ANTIGA (fechar, sangria, vender) responde 410 com o caminho novo depois do perfil e não chama o serviço; o
  // "só os seus" passado ao serviço é o do caminho novo (/api/pos/v2/shifts*, /api/pos/v2/sales*: testes da D2/D3).
  it('F5-L1: fechar, sangria e vender pela rota antiga → 410 para o operador e para o dono, sem chegar ao serviço', async () => {
    const { app } = await appWith();
    // Leitura antecipada (preparar fora) diz que o turno é da própria pessoa; a decisão final é do serviço, sob a trava.
    setReader(app, {
      registerOwner: async () => ({ found: true, ownerId: 'caixa-1' }), openRegisterOwner: async () => ({ found: true, ownerId: 'caixa-1' }), saleOwner: async () => ({ found: false }),
    });
    const reached = Object.assign(new Error('Chegou ao serviço do PDV.'), { statusCode: 409, code: 'TEST_REACHED_SERVICE' });
    const close = vi.spyOn(app.pos, 'closeRegister').mockRejectedValue(reached);
    const movement = vi.spyOn(app.pos, 'createCashMovement').mockRejectedValue(reached);
    const finalize = vi.spyOn(app.pos, 'finalizeSale').mockRejectedValue(reached);
    const registerId = randomUUID();
    const send = async (person: Person, url: string, payload: Record<string, unknown>) => app.inject({
      method: 'POST', url: `${url}?companyId=${company}`, payload,
      headers: { authorization: `Bearer ${await token(person)}`, 'idempotency-key': `d2-${randomUUID()}` },
    });
    for (const person of ['caixa-1', 'dono-1'] as const) {
      const responses = [
        await send(person, `/api/pos/registers/${registerId}/close`, { informedAmount: 10 }),
        await send(person, '/api/pos/cash-movements', { type: 'sangria', amount: 5, operator: 'Caixa' }),
        await send(person, '/api/pos/sales/finalize', { items: [{ productId: 'p', name: 'Produto SINTETICO', unitPrice: 10, quantity: 1 }], payments: [{ method: 'dinheiro', amount: 10 }], discount: 0, subtotal: 10, total: 10 }),
      ];
      for (const response of responses) {
        expect(response.statusCode, `${person} ${response.body}`).toBe(410);
        expect(response.json().error?.code).toBe('RESOURCE_MOVED');
      }
    }
    expect(close).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
  });
});
