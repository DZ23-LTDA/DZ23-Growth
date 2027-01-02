import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { editAdjustmentRouteSchema, registerRecurringContractsAdjustmentsRoutes } from '../api/src/plugins/recurring-contracts-adjustments.js';
import { registerRecurringContractsRoutes } from '../api/src/plugins/recurring-contracts.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemoryContractNotices, inMemoryAdjustmentLocks } from '../api/src/recurring-contracts/adjustment.service.js';
import { InMemoryBillingParties, InMemoryBillingRuns, RecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { InMemoryHandCharges } from '../api/src/recurring-contracts/hand-charge.js';
import { inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { InMemoryContractsTransaction } from '../api/src/recurring-contracts/index.js';
import '../api/src/plugins/auth.js';

/*
 * FIX-REV-D: a tela aberta antes do reajuste não volta o preço antigo. Toda resposta do contrato traz `version`; a alteração
 * manda a versão lida e o servidor recusa com 409 CONTRACT_CHANGED quando o contrato andou. Itens, desconto e percentual do
 * reajuste exigem a versão. O robô roda de verdade (em memória); a concorrência no Postgres está no arquivo de integração.
 */
const scope = { tenantId: 'tenant-revd', companyId: 'empresa-revd' };
const OWNER = 'user-dona';
const at = (date: string): Date => new Date(`${date}T15:00:00.000Z`);
const apps: FastifyInstance[] = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); });

async function setup() {
  const store = inMemoryContractsStore();
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const access = new InMemoryAccessRepository();
  const audit = new InMemoryAuditTrailStore();
  access.addMember(scope, { userId: OWNER, companyRole: 'company_owner', tenantRole: 'tenant_owner', accessProfileId: access.seedPresets(scope).dono });
  const party = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Padaria SINTETICO' }, OWNER);
  const item = await catalog.transaction((tx) => catalog.create(tx, scope, { type: 'servico', format: 'simples', name: 'Mensalidade SINTETICO', sku: 'REVD-1', unit: 'UN', salePriceCents: 100_000 }, OWNER));
  const contract = await store.transaction(scope, (tx) => store.repository.create(tx, scope, {
    number: 1, partyId: party.id, status: 'ativo', ownerId: OWNER,
    items: [{ itemId: item.id, description: 'Mensalidade', quantity: '1', unitPriceCents: 100_000 }],
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore: 0, installmentsPerBilling: 1 },
    adjustment: { mode: 'percentual_fixo', percentBp: 1000, month: 1 }, billingsGenerated: 11, nextBillingDate: '2028-01-10', activatedAt: '2027-01-01T12:00:00.000Z',
  }, OWNER));
  const job = new RecurringBillingJob<InMemoryContractsTransaction>({
    store, locks: inMemoryAdjustmentLocks, notices: new InMemoryContractNotices(), runs: new InMemoryBillingRuns(), parties: new InMemoryBillingParties(),
    sales: { createSale: async (_tx, _scope, input) => ({ id: randomUUID(), number: 1, totalCents: input.amountCents }) },
    indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }),
    handCharges: new InMemoryHandCharges(), companies: { list: async () => [scope] },
    lease: { run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }) },
    audit: async () => undefined,
  });

  const app = Fastify();
  apps.push(app);
  for (const name of ['actor', 'membershipContext', 'authContext']) app.decorateRequest(name, undefined);
  app.decorateRequest('authenticated', false);
  app.decorate('access', new AccessService(access));
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  app.addHook('onRequest', async (request) => {
    request.authenticated = true;
    request.actor = { id: OWNER, role: 'tenant_owner', ...scope, companyIds: [scope.companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: OWNER, ...scope, status: 'active', tenantRole: 'tenant_owner', companyRole: 'company_owner',
      tenantMembership: { tenantId: scope.tenantId, actorId: OWNER, role: 'tenant_owner', status: 'active' },
      companyMembership: { ...scope, actorId: OWNER, role: 'company_owner', status: 'active' },
      allowedCompanyIds: [scope.companyId], allowedBusinessUnitIds: [], roles: ['tenant_owner', 'company_owner'],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  const trail = new AuditTrailService({ repository: audit, nodeEnv: 'test' });
  await registerRecurringContractsRoutes(app, {
    store, audit: trail, lookups: { parties, catalog, pricing: new InMemoryPricingRepository() },
    indexProjection: { latestAccumulated12m: async () => null }, today: () => '2028-01-10', now: () => at('2028-01-10'),
  });
  await registerRecurringContractsAdjustmentsRoutes(app, { store, audit: trail, now: () => at('2027-12-28') });
  await app.ready();

  const base = `/api/sales/contracts/${contract.id}`;
  const call = async (method: 'GET' | 'POST' | 'PATCH', path = '', payload?: Record<string, unknown>) => {
    const response = await app.inject({ method, url: `${base}${path}`, ...(payload ? { payload } : {}) });
    const body = response.json() as { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
    return { status: response.statusCode, data: body.data, error: body.error };
  };
  const items = (cents: number) => [{ itemId: item.id, quantity: '1', unitPriceCents: cents }];
  const amount = async (): Promise<number> => (await call('GET')).data.amountCents as number;
  return { store, contract, job, audit, call, items, amount };
}

/** A pessoa abre o contrato; o robô propõe e aplica o reajuste de 10 %; a tela continua com a leitura antiga. */
async function staleScreen() {
  const f = await setup();
  await f.job.run({ now: at('2027-12-26') });
  const seen = (await f.call('GET')).data as { version: string; amountCents: number };
  await f.job.run({ now: at('2028-01-10') });
  expect([seen.amountCents, await f.amount()]).toEqual([100_000, 110_000]);
  return { ...f, seen };
}

describe('FIX-REV-D: tela velha não desfaz o reajuste', () => {
  it.each([
    ['itens', (f: { items: (cents: number) => unknown }) => ({ items: f.items(100_000) })],
    ['desconto', () => ({ discount: { type: 'valor', value: 5_000 } })],
    ['observação', () => ({ notes: 'SINTETICO' })],
    ['cobrança', () => ({ billing: { paymentMethod: 'boleto' } })],
  ] as const)('alterar %s com a versão antiga: 409 com o que vale agora; com a versão atual, grava', async (_label, body) => {
    const f = await staleScreen();
    const refused = await f.call('PATCH', '', { ...body(f), version: f.seen.version });
    expect(refused).toMatchObject({ status: 409, error: { code: 'CONTRACT_CHANGED', details: { changedBy: 'cobranca_automatica', current: { status: 'ativo', amountCents: 110_000, nextBillingDate: '2028-02-10' } } } });
    expect(refused.error!.message.replace(/\s/gu, ' ')).toContain('R$ 1.100,00');
    expect(refused.error!.message).toContain('10/02/2028');
    expect(refused.error!.message).toMatch(/cobrança automática/u);
    expect(refused.error!.message).toMatch(/Nada foi gravado/u);
    expect(await f.amount()).toBe(110_000);
    expect(f.audit.rows.filter((row) => row.action === 'contract.update')).toEqual([]);

    const { version } = (await f.call('GET')).data;
    expect(refused.error!.details.current.version).toBe(version);
    const saved = await f.call('PATCH', '', { ...body(f), version });
    expect(saved.status).toBe(200);
    expect(saved.data.version).not.toBe(version);
  });

  it.each([['suspend', {}], ['end', { date: '2028-12-31' }]] as const)('%s com a versão antiga: 409; a próxima cobrança não volta', async (action, body) => {
    const f = await staleScreen();
    expect(await f.call('POST', `/${action}`, { ...body, version: f.seen.version })).toMatchObject({ status: 409, error: { code: 'CONTRACT_CHANGED' } });
    expect((await f.call('GET')).data).toMatchObject({ status: 'ativo', nextBillingDate: '2028-02-10', billing: { end: { mode: 'sem_fim' } } });
    const { version } = (await f.call('GET')).data;
    expect((await f.call('POST', `/${action}`, { ...body, version })).status).toBe(200);
  });

  it('retomar e ativar também conferem a versão', async () => {
    const f = await setup();
    const { version: old } = (await f.call('GET')).data;
    const suspended = await f.call('POST', '/suspend', { version: old });
    expect(suspended.status).toBe(200);
    expect(await f.call('POST', '/resume', { version: old })).toMatchObject({ status: 409, error: { code: 'CONTRACT_CHANGED', details: { changedBy: 'voce', current: { status: 'suspenso' } } } });
    expect(await f.call('POST', '/activate', { version: old })).toMatchObject({ status: 409, error: { code: 'CONTRACT_CHANGED' } });
    expect((await f.call('POST', '/resume', { version: suspended.data.version })).status).toBe(200);
  });

  it('a lista e a alteração devolvem a mesma versão que o contrato', async () => {
    const f = await setup();
    const { version } = (await f.call('GET')).data;
    expect(version).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u);
    expect((await f.store.repository.list(scope))[0]).toMatchObject({ version });
    const saved = await f.call('PATCH', '', { items: f.items(120_000), version });
    expect(saved.status).toBe(200);
    expect((await f.call('GET')).data.version).toBe(saved.data.version);
  });
});

describe('FIX-REV-D: pedido sem versão', () => {
  it('itens e desconto exigem a versão: 400 dizendo o que fazer, nada gravado', async () => {
    const f = await setup();
    for (const body of [{ items: f.items(50_000) }, { discount: { type: 'valor', value: 100 } }, { notes: 'x', items: f.items(50_000) }]) {
      const refused = await f.call('PATCH', '', body);
      expect(refused).toMatchObject({ status: 400, error: { code: 'CONTRACT_VERSION_REQUIRED', details: { fields: ['version'] } } });
      expect(refused.error!.message).toMatch(/version/u);
    }
    expect(await f.amount()).toBe(100_000);
  });

  it('sem mexer em valor, a versão é opcional; versão sozinha não é alteração', async () => {
    const f = await setup();
    expect((await f.call('PATCH', '', { notes: 'SINTETICO' })).status).toBe(200);
    expect((await f.call('POST', '/suspend')).status).toBe(200);
    const { version } = (await f.call('GET')).data;
    expect(await f.call('PATCH', '', { version })).toMatchObject({ status: 400, error: { code: 'CONTRACT_PATCH_EMPTY' } });
  });

  it('mandar o updatedAt (milissegundos) no lugar da versão: 400 claro, nunca um 409 sem saída', async () => {
    const f = await setup();
    const { updatedAt } = (await f.call('GET')).data;
    expect(await f.call('PATCH', '', { items: f.items(50_000), version: updatedAt })).toMatchObject({ status: 400, error: { code: 'VALIDATION_ERROR' } });
  });
});

describe('FIX-REV-D: percentual do reajuste', () => {
  async function proposed() {
    const f = await setup();
    await f.job.run({ now: at('2027-12-26') });
    const contract = (await f.call('GET')).data as { version: string };
    const [record] = (await f.call('GET', '/adjustments')).data.items as Array<{ id: string; version: string }>;
    return { ...f, version: contract.version, record: record!, path: `/adjustments/${record!.id}` };
  }

  it('exige as duas versões (contrato e reajuste)', async () => {
    const f = await proposed();
    expect(await f.call('POST', `${f.path}/edit`, { percentBp: 350 })).toMatchObject({ status: 400, error: { code: 'CONTRACT_VERSION_REQUIRED', details: { fields: ['version', 'adjustmentVersion'] } } });
    expect(await f.call('POST', `${f.path}/edit`, { percentBp: 350, version: f.version })).toMatchObject({ status: 400, error: { details: { fields: ['adjustmentVersion'] } } });
    expect((await f.call('POST', `${f.path}/edit`, { percentBp: 350, version: f.version, adjustmentVersion: f.record.version })).status).toBe(200);
  });

  it('FIX-AUD-W8: o esquema publicado lista os três campos obrigatórios da edição, e a recusa continua dizendo o que falta', async () => {
    expect(editAdjustmentRouteSchema.body).toMatchObject({ required: ['percentBp', 'version', 'adjustmentVersion'] });
    const f = await proposed();
    const versions = { version: f.version, adjustmentVersion: f.record.version };
    for (const body of [undefined, versions, { percentBp: 'muito', ...versions }]) {
      expect(await f.call('POST', `${f.path}/edit`, body)).toMatchObject({ status: 400, error: { code: 'VALIDATION_ERROR' } });
    }
    expect((await f.call('GET', '/adjustments')).data.items[0]).toMatchObject({ status: 'proposto', version: f.record.version });
  });

  it('outra pessoa mudou os itens: editar ou recusar com a versão antiga → 409, e o reajuste fica como estava', async () => {
    const f = await proposed();
    expect((await f.call('PATCH', '', { items: f.items(200_000), version: f.version })).status).toBe(200);
    const versions = { version: f.version, adjustmentVersion: f.record.version };
    expect(await f.call('POST', `${f.path}/edit`, { percentBp: 350, ...versions })).toMatchObject({ status: 409, error: { code: 'CONTRACT_CHANGED', details: { current: { amountCents: 200_000 } } } });
    expect(await f.call('POST', `${f.path}/reject`, versions)).toMatchObject({ status: 409, error: { code: 'CONTRACT_CHANGED' } });
    expect((await f.call('GET', '/adjustments')).data.items[0]).toMatchObject({ status: 'proposto', version: f.record.version });
  });

  it('outra pessoa já mudou o percentual: a segunda recebe 409 com o percentual atual e não apaga o da primeira', async () => {
    const f = await proposed();
    const versions = { version: f.version, adjustmentVersion: f.record.version };
    expect((await f.call('POST', `${f.path}/edit`, { percentBp: 350, ...versions })).status).toBe(200);
    const refused = await f.call('POST', `${f.path}/edit`, { percentBp: 900, ...versions });
    expect(refused).toMatchObject({ status: 409, error: { code: 'CONTRACT_CHANGED', details: { adjustment: { status: 'proposto', afterCents: 103_500 } } } });
    expect(refused.error!.message).toContain('3,50 %');
    expect((await f.call('GET', '/adjustments')).data.items[0]).toMatchObject({ accumulatedPercent: '3.500000', afterCents: 103_500 });
  });

  it('o robô já aplicou: 409 de reajuste decidido, e a cobrança seguinte continua com o preço reajustado', async () => {
    const f = await proposed();
    await f.job.run({ now: at('2028-01-10') });
    expect(await f.call('POST', `${f.path}/edit`, { percentBp: 0, version: f.version, adjustmentVersion: f.record.version })).toMatchObject({ status: 409, error: { code: 'CONTRACT_ADJUSTMENT_NOT_PENDING' } });
    expect(await f.amount()).toBe(110_000);
  });
});
