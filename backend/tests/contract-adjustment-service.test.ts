import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { contractAdjustmentsRouteAccess } from '../api/src/access-control/route-inventory/f2-contratos-reajuste.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerRecurringContractsAdjustmentsRoutes } from '../api/src/plugins/recurring-contracts-adjustments.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import {
  ContractAdjustmentApiError,
  ContractAdjustmentService,
  InMemoryContractNotices,
  adjustmentIndexWindow,
  adjustmentProposalDate,
  bpToPercentText,
  contractNoticeId,
  inMemoryAdjustmentLocks,
  monthLabel,
  repriceContract,
} from '../api/src/recurring-contracts/adjustment.service.js';
import { ContractApiError, inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ContractsContext, InMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import type { ContractAdjustmentRecord, InMemoryContractsTransaction, RecurringContract } from '../api/src/recurring-contracts/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-D4: reajuste do contrato — regras puras (janela do índice, data da proposta, repreço) e o serviço
 * das rotas GET /api/sales/contracts/:id/adjustments, POST .../adjustments/:adjId/reject e
 * POST .../adjustments/:adjId/edit { percentBp } (só enquanto `proposto`; auditoria na transação).
 */
const scope = { tenantId: 'tenant-d4', companyId: 'empresa-d4' };
const PARTY = '00000000-0000-4000-8000-0000000000a1';
const ITEM = '00000000-0000-4000-8000-0000000000b1';
const OTHER_ITEM = '00000000-0000-4000-8000-0000000000b2';
const OWNER = 'user-dona';

async function seeded(status: ContractAdjustmentRecord['status'] = 'proposto') {
  const store: InMemoryContractsStore = inMemoryContractsStore();
  const contract: RecurringContract = await store.transaction(scope, (tx) => store.repository.create(tx, scope, {
    number: 7,
    partyId: PARTY,
    status: 'ativo',
    ownerId: OWNER,
    items: [
      { itemId: ITEM, description: 'Plano', quantity: '1', unitPriceCents: 80_000 },
      { itemId: OTHER_ITEM, description: 'Suporte', quantity: '2', unitPriceCents: 10_000, discountCents: 1_000 },
    ],
    discount: { type: 'valor', value: 9_000 },
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore: 0, installmentsPerBilling: 1 },
    adjustment: { mode: 'indice', index: 'ipca', month: 1 },
    billingsGenerated: 11,
    nextBillingDate: '2028-01-10',
  }, OWNER));
  const adjustment = await store.transaction(scope, (tx) => store.repository.insertAdjustmentOnce(tx, scope, {
    contractId: contract.id,
    competence: '2028-01',
    mode: 'indice',
    index: 'ipca',
    accumulatedPercent: '4.832100',
    beforeCents: 90_000,
    afterCents: 94_349,
    status,
    notifiedAt: '2027-12-26T15:00:00.000Z',
  }, 'system:contratos'));
  const service = new ContractAdjustmentService<InMemoryContractsTransaction>({ store, locks: inMemoryAdjustmentLocks, now: () => new Date('2027-12-28T15:00:00.000Z') });
  return { store, contract, adjustment: adjustment!, service };
}

function context(options: { actorId?: string; deny?: 'view' | 'edit'; auditFails?: boolean } = {}): ContractsContext & { events: Array<{ event: AuditEvent; tx: unknown }> } {
  const events: Array<{ event: AuditEvent; tx: unknown }> = [];
  return {
    scope,
    actorId: options.actorId ?? OWNER,
    events,
    audit: async (event, tx) => {
      if (options.auditFails) throw new Error('trilha fora do ar');
      events.push({ event, tx });
    },
    authorize: (_ownerId, action) => {
      if (options.deny === 'view') throw new ContractApiError(404, 'CONTRACT_NOT_FOUND', 'Contrato não encontrado.');
      if (options.deny === 'edit' && action !== 'view') throw new ContractApiError(403, 'CONTRACT_NOT_FOUND', 'Sem acesso.');
    },
  };
}

async function errorOf(promise: Promise<unknown>): Promise<{ statusCode?: number; code?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { statusCode?: number; code?: string };
  }
  return { code: 'NO_ERROR' };
}

describe('F2-D4: regras puras do reajuste', () => {
  it('janela do índice: os 12 meses que terminam 2 meses antes da competência', () => {
    expect(adjustmentIndexWindow('2028-03')).toEqual({ ending: '2028-01', months: [
      '2027-02', '2027-03', '2027-04', '2027-05', '2027-06', '2027-07', '2027-08', '2027-09', '2027-10', '2027-11', '2027-12', '2028-01',
    ] });
    expect(adjustmentIndexWindow('2028-01').ending).toBe('2027-11');
  });

  it('proposta: 15 dias antes da GERAÇÃO (vencimento − antecedência − 15)', () => {
    expect(adjustmentProposalDate({ generateDaysBefore: 0 }, '2028-01-10')).toBe('2027-12-26');
    expect(adjustmentProposalDate({ generateDaysBefore: 5 }, '2028-01-10')).toBe('2027-12-21');
  });

  it('pontos-base em percentual decimal e mês por extenso', () => {
    expect(bpToPercentText(525)).toBe('5.25');
    expect(bpToPercentText(1000)).toBe('10.00');
    expect(bpToPercentText(-50)).toBe('-0.50');
    expect(monthLabel('2027-11')).toBe('novembro/2027');
  });

  it('repreço: R$ 1.000,00 com 4,8321 % → R$ 1.048,32; preços, descontos e total pelas funções de money.ts', () => {
    const single = repriceContract({ items: [{ id: 'x', itemId: ITEM, description: 'Plano', quantity: '1', unitPriceCents: 100_000, discountCents: 0 }], discount: { type: 'valor', value: 0 } }, '4.832100');
    expect(single.amountCents).toBe(104_832);
    const many = repriceContract({
      items: [
        { id: 'a', itemId: ITEM, description: 'Plano', quantity: '1', unitPriceCents: 80_000, discountCents: 0 },
        { id: 'b', itemId: OTHER_ITEM, description: 'Suporte', quantity: '2', unitPriceCents: 10_000, discountCents: 1_000 },
      ],
      discount: { type: 'valor', value: 9_000 },
    }, '10');
    expect(many.items.map((item) => [item.unitPriceCents, item.discountCents])).toEqual([[88_000, 0], [11_000, 1_100]]);
    expect(many.discount).toEqual({ type: 'valor', value: 9_900 });
    expect(many.amountCents).toBe(88_000 + 22_000 - 1_100 - 9_900);
    const percentual = repriceContract({ items: [{ id: 'a', itemId: ITEM, description: 'Plano', quantity: '1', unitPriceCents: 10_000, discountCents: 0 }], discount: { type: 'percentual', value: 1000 } }, '10');
    expect(percentual.discount).toEqual({ type: 'percentual', value: 1000 });
    expect(percentual.amountCents).toBe(9_900);
  });

  it('id do aviso é derivado (HKDF): mesmo contrato, competência e tipo → mesmo id; outra empresa → outro', () => {
    const notice = { kind: 'reajuste_proposto' as const, contractId: '00000000-0000-4000-8000-000000000001', competence: '2028-01' };
    expect(contractNoticeId(scope, notice)).toBe(contractNoticeId(scope, notice));
    expect(contractNoticeId(scope, notice)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(contractNoticeId({ ...scope, companyId: 'outra' }, notice)).not.toBe(contractNoticeId(scope, notice));
    expect(contractNoticeId(scope, { ...notice, kind: 'reajuste_adiado' })).not.toBe(contractNoticeId(scope, notice));
  });

  it('aviso repetido (mesmo id) não duplica na caixa em memória', async () => {
    const notices = new InMemoryContractNotices();
    const notice = { kind: 'reajuste_proposto' as const, contractId: '00000000-0000-4000-8000-000000000001', contractNumber: 1, competence: '2028-01', ownerId: OWNER, title: 't', message: 'm' };
    expect(await notices.notify(undefined, scope, notice)).toBe(true);
    expect(await notices.notify(undefined, scope, notice)).toBe(false);
    expect(notices.notices).toHaveLength(1);
  });
});

describe('F2-D4: serviço dos reajustes (rotas)', () => {
  it('lista os reajustes do contrato visível; de outro dono → 404', async () => {
    const { contract, service } = await seeded();
    expect((await service.list(context(), contract.id)).map((record) => record.status)).toEqual(['proposto']);
    expect(await errorOf(service.list(context({ deny: 'view' }), contract.id))).toMatchObject({ statusCode: 404, code: 'CONTRACT_NOT_FOUND' });
    expect(await errorOf(service.list(context(), '00000000-0000-4000-8000-00000000ffff'))).toMatchObject({ statusCode: 404, code: 'CONTRACT_NOT_FOUND' });
  });

  it('recusar: proposto → recusado (quem decidiu e quando), com auditoria na transação; de novo → 409', async () => {
    const { contract, adjustment, service, store } = await seeded();
    const ctx = context();
    const rejected = await service.reject(ctx, contract.id, adjustment.id);
    expect(rejected).toMatchObject({ status: 'recusado', decidedBy: OWNER, decidedAt: '2027-12-28T15:00:00.000Z' });
    expect(ctx.events.map((entry) => entry.event.action)).toEqual(['contract.adjustment.reject']);
    expect(ctx.events[0]?.event).toMatchObject({ resource: 'sales_contracts', recordId: contract.id, before: { status: 'proposto' }, after: { status: 'recusado' } });
    expect((await store.repository.listAdjustments(scope, contract.id))[0]?.status).toBe('recusado');
    expect(await errorOf(service.reject(context(), contract.id, adjustment.id))).toMatchObject({ statusCode: 409, code: 'CONTRACT_ADJUSTMENT_NOT_PENDING' });
  });

  it('editar { percentBp }: recalcula acumulado e valor reajustado dos itens atuais; só enquanto proposto', async () => {
    const { contract, adjustment, service } = await seeded();
    const ctx = context();
    const edited = await service.edit(ctx, contract.id, adjustment.id, { percentBp: 1000, version: contract.version, adjustmentVersion: adjustment.version });
    expect(edited).toMatchObject({ status: 'proposto', accumulatedPercent: '10.000000', beforeCents: 90_000, afterCents: 99_000 });
    expect(edited.note).toContain('10,00 %');
    expect(ctx.events[0]?.event).toMatchObject({ action: 'contract.adjustment.edit', before: { accumulatedPercent: '4.832100', afterCents: 94_349 }, after: { accumulatedPercent: '10.000000', afterCents: 99_000 } });

    const done = await seeded('aplicado');
    expect(await errorOf(done.service.edit(context(), done.contract.id, done.adjustment.id, { percentBp: 100 }))).toMatchObject({ statusCode: 409, code: 'CONTRACT_ADJUSTMENT_NOT_PENDING' });
  });

  it('reajuste de outro contrato ou inexistente → 404; sem editar → 403 antes de mexer', async () => {
    const { contract, adjustment, service, store } = await seeded();
    const other = await seeded();
    expect(await errorOf(service.reject(context(), contract.id, other.adjustment.id))).toMatchObject({ statusCode: 404, code: 'CONTRACT_ADJUSTMENT_NOT_FOUND' });
    expect(await errorOf(service.reject(context(), contract.id, 'nao-e-uuid'))).toMatchObject({ statusCode: 404, code: 'CONTRACT_ADJUSTMENT_NOT_FOUND' });
    expect(await errorOf(service.reject(context({ deny: 'edit' }), contract.id, adjustment.id))).toMatchObject({ statusCode: 403 });
    expect((await store.repository.listAdjustments(scope, contract.id))[0]?.status).toBe('proposto');
  });

  it('falha da auditoria desfaz a decisão (continua proposto)', async () => {
    const { contract, adjustment, service, store } = await seeded();
    await expect(service.reject(context({ auditFails: true }), contract.id, adjustment.id)).rejects.toThrow('trilha fora do ar');
    expect((await store.repository.listAdjustments(scope, contract.id))[0]?.status).toBe('proposto');
  });

  it('erro de API tem { code, message } com próxima ação', () => {
    const error = new ContractAdjustmentApiError(409, 'CONTRACT_ADJUSTMENT_NOT_PENDING');
    expect(error.expose).toBe(true);
    expect(error.message).toMatch(/Atualize/u);
  });
});

/* ------------------------------------------------------------------------------------------------
 * HTTP (Fastify + perfis prontos da A2; o mesmo store em memória da D3)
 * ---------------------------------------------------------------------------------------------- */

const config = ConfigService.fromEnv(validEnv());
const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'proprios' }> = {
  dono: { id: OWNER, companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  leitor: { id: 'user-leitor', companyRole: 'operator', tenantRole: 'operator', preset: 'somente_leitura' },
  outroDono: { id: 'user-proprios-2', companyRole: 'operator', tenantRole: 'operator', preset: 'proprios' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function httpFixture() {
  const { store, contract, adjustment } = await seeded();
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scope);
  const empty = access.addProfile(scope, { name: 'Sem nada', grants: [] });
  const own = access.addProfile(scope, { name: 'Contratos: só os seus', grants: [{ resource: 'contracts', actions: ['view', 'create', 'edit'], ownOnly: true }] });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty : actor.preset === 'proprios' ? own : presets[actor.preset];
    access.addMember(scope, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const auditStore = new InMemoryAuditTrailStore();
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: scope.tenantId, companyId: scope.companyId, companyIds: [scope.companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      tenantMembership: { tenantId: scope.tenantId, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: scope.tenantId, companyId: scope.companyId, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [scope.companyId],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  const notices = new InMemoryContractNotices();
  await registerRecurringContractsAdjustmentsRoutes(app, {
    store,
    notices,
    audit: new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    now: () => new Date('2027-12-28T15:00:00.000Z'),
  });
  await app.ready();
  return { app, store, contract, adjustment, auditStore, notices };
}

type Body = { data: { items?: Array<{ status: string }>; status?: string; afterCents?: number } | null; error: { code: string; message: string } | null };

async function call(app: FastifyInstance, actor: string | null, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload === undefined ? {} : { payload }) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

describe('F2-D4: rotas dos reajustes (perfil antes do corpo, "só os seus", só enquanto proposto)', () => {
  it('o fragmento f2-contratos-reajuste tem as 4 rotas, todas por contracts', () => {
    expect(Object.keys(contractAdjustmentsRouteAccess.routes).sort()).toEqual([
      'GET /api/sales/contracts/:id/adjustments',
      'POST /api/sales/contracts/:id/adjustments/:adjId/edit',
      'POST /api/sales/contracts/:id/adjustments/:adjId/reject',
      'POST /api/sales/contracts/:id/hand-charge',
      'POST /api/sales/contracts/:id/waiting-charge/due-date',
    ]);
  });

  it('sem sessão 401; vendedor (sem contratos) e perfil vazio 403 em toda rota, antes do corpo', async () => {
    const f = await httpFixture();
    const base = `/api/sales/contracts/${f.contract.id}/adjustments`;
    expect((await call(f.app, null, 'GET', base)).status).toBe(401);
    for (const actor of ['vendedor', 'vazio']) {
      for (const [method, url, payload] of [['GET', base, undefined], ['POST', `${base}/${f.adjustment.id}/reject`, { lixo: true }], ['POST', `${base}/${f.adjustment.id}/edit`, { percentBp: 'x' }]] as const) {
        const response = await call(f.app, actor, method, url, payload);
        expect(response.status, `${actor} ${method} ${url}`).toBe(403);
        expect(response.body.error?.code).toMatch(/^ACCESS_/u);
      }
    }
    expect((await f.store.repository.listAdjustments(scope, f.contract.id))[0]?.status).toBe('proposto');
  });

  it('somente leitura lista mas não recusa; de outro dono ("só os seus") → 404', async () => {
    const f = await httpFixture();
    const base = `/api/sales/contracts/${f.contract.id}/adjustments`;
    const listed = await call(f.app, 'leitor', 'GET', base);
    expect(listed.status).toBe(200);
    expect(listed.body.data?.items?.map((item) => item.status)).toEqual(['proposto']);
    expect((await call(f.app, 'leitor', 'POST', `${base}/${f.adjustment.id}/reject`, {})).status).toBe(403);
    const hidden = await call(f.app, 'outroDono', 'GET', base);
    expect(hidden.status).toBe(404);
    expect(hidden.body.error?.code).toBe('CONTRACT_NOT_FOUND');
  });

  it('R-R27-B6-06, vencimento da cobrança que espera: 401, 403 antes do corpo, 404 de outro dono, 400, 422, 409 e 200 com trilha', async () => {
    const f = await httpFixture();
    const url = `/api/sales/contracts/${f.contract.id}/waiting-charge/due-date`;
    const competence = f.contract.nextBillingDate!.slice(0, 7);
    const body = { competence, dueDate: '2028-01-20' };
    expect((await call(f.app, null, 'POST', url, body)).status).toBe(401);
    for (const actor of ['vendedor', 'vazio', 'leitor']) expect((await call(f.app, actor, 'POST', url, { lixo: true })).status, actor).toBe(403);
    expect((await call(f.app, 'outroDono', 'POST', url, body)).status).toBe(404);
    for (const invalid of [undefined, { competence }, { ...body, dueDate: '2028-02-30' }, { ...body, competence: '2028-13' }, { ...body, extra: 1 }]) expect((await call(f.app, 'dono', 'POST', url, invalid)).status).toBe(400);
    expect((await call(f.app, 'dono', 'POST', url, { ...body, dueDate: '2027-12-27' })).body.error?.code).toBe('CONTRACT_DUE_DATE_INVALID');
    expect((await call(f.app, 'dono', 'POST', url, body)).body.error?.code).toBe('CONTRACT_CHARGE_NOT_WAITING');
    await f.notices.notify(undefined, scope, { kind: 'cobranca_falhou', code: 'PUBLIC_BUYER_UNCONFIRMED', contractId: f.contract.id, contractNumber: f.contract.number, competence, ownerId: OWNER, title: 'SINTETICO', message: 'SINTETICO', advice: 'SINTETICO' });
    expect(await call(f.app, 'dono', 'POST', url, body)).toMatchObject({ status: 200, body: { data: { contractId: f.contract.id, ...body } } });
    expect((await f.auditStore.listByRecord(scope, 'sales_contracts', f.contract.id)).map((record) => record.action)).toEqual(['contract.billing.due_date']);
  });

  it('dono recusa (200, auditoria contract.adjustment.reject) e de novo recebe 409; editar corpo inválido 400, decidido 409', async () => {
    const f = await httpFixture();
    const base = `/api/sales/contracts/${f.contract.id}/adjustments/${f.adjustment.id}`;
    expect((await call(f.app, 'dono', 'POST', `${base}/edit`, { percentBp: 1.5 })).status).toBe(400);
    const edited = await call(f.app, 'dono', 'POST', `${base}/edit`, { percentBp: 1000, version: f.contract.version, adjustmentVersion: f.adjustment.version });
    expect(edited.status).toBe(200);
    expect(edited.body.data?.afterCents).toBe(99_000);
    const rejected = await call(f.app, 'dono', 'POST', `${base}/reject`);
    expect(rejected.status).toBe(200);
    expect(rejected.body.data?.status).toBe('recusado');
    const again = await call(f.app, 'dono', 'POST', `${base}/reject`, {});
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe('CONTRACT_ADJUSTMENT_NOT_PENDING');
    expect((await call(f.app, 'dono', 'POST', `${base}/edit`, { percentBp: 100 })).body.error?.code).toBe('CONTRACT_ADJUSTMENT_NOT_PENDING');
    const actions = (await f.auditStore.listByRecord(scope, 'sales_contracts', f.contract.id)).map((record) => record.action).sort();
    expect(actions).toEqual(['contract.adjustment.edit', 'contract.adjustment.reject']);
  });
});