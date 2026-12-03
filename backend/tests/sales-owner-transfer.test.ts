import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemorySalesReceivablesStore } from '../api/src/finance/in-memory-sales-receivables.store.js';
import { SalesReceivablesAdapter } from '../api/src/finance/sales-receivables.adapter.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerSalesRoutes } from '../api/src/plugins/sales.js';
import { inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { RecordingCommissionsPort, RecordingInventoryPort } from './helpers/sales-test-ports.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import '../api/src/plugins/auth.js';

/*
 * F3-H3 ("lockedPatch sem ownerId", §10 da F2), sem banco (o Postgres real está em
 * f3-precos-autoria.integration.test.ts). Venda confirmada: o dono (quem vê no "só os seus") só troca
 * com sales.approve; a troca grava sales.owner_transfer na trilha e repassa o novo dono aos títulos
 * EM ABERTO da venda pela porta (ReceivablesPort.transferOwner; aqui o adaptador real de recebíveis
 * sobre o armazenamento em memória). Título pago fica com o dono antigo.
 *   - vendedor ("só os seus", sem sales.approve) → 403 SALE_OWNER_CHANGE_FORBIDDEN, nada muda;
 *   - perfil financeiro com sales.approve → 200: dono novo, título em aberto com o dono novo, pago não;
 *   - o novo dono tem de ser usuário de vendedor ativo da empresa (422); orçamento/pedido: o dono segue o
 *     vendedor (422); demais campos travados continuam 409 SALE_LOCKED.
 */
const tenant = 'tenant-h3';
const companyA = 'company-h3';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());
const TODAY = '2026-12-02';

type ActorProfile = PresetProfileKey | 'financeiro-aprovador';
const actors: Record<string, { id: string; companyRole: string; tenantRole: string; profile: ActorProfile }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', profile: 'dono' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', profile: 'vendedor' },
  vendedor2: { id: 'user-vendedor-2', companyRole: 'operator', tenantRole: 'operator', profile: 'vendedor' },
  financeiro: { id: 'user-financeiro', companyRole: 'operator', tenantRole: 'operator', profile: 'financeiro-aprovador' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture() {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  // "Financeiro com aprovação de vendas": o perfil pronto Financeiro não tem vendas; a empresa dá ver,
  // editar e aprovar vendas a quem cuida da carteira.
  const approver = access.addProfile(scopeA, {
    name: 'Financeiro com aprovação de vendas',
    grants: [
      { resource: 'sales', actions: ['view', 'edit', 'approve'], ownOnly: false },
      { resource: 'finance_receivables', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
    ],
  });
  for (const actor of Object.values(actors)) {
    access.addMember(scopeA, {
      userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole,
      accessProfileId: actor.profile === 'financeiro-aprovador' ? approver : presets[actor.profile],
    });
  }
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const store = inMemorySalesStore();
  const finance = new InMemorySalesReceivablesStore(() => scopeA);
  const receivables = new SalesReceivablesAdapter(finance, { now: () => new Date(`${TODAY}T15:00:00.000Z`) });
  const auditStore = new InMemoryAuditTrailStore();

  const cliente = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente H3 Ltda' }, 'user-dono');
  const item = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-H3', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const vera = await pricing.transaction((tx) => pricing.createSalesperson(tx, scopeA, { name: 'Vera', userId: 'user-vendedor', active: true }, 'user-dono'));
  await pricing.transaction((tx) => pricing.createSalesperson(tx, scopeA, { name: 'Caio', userId: 'user-vendedor-2', active: true }, 'user-dono'));
  await pricing.transaction((tx) => pricing.createSalesperson(tx, scopeA, { name: 'Ex-vendedor', userId: 'user-inativo', active: false }, 'user-dono'));
  await store.transaction(scopeA, (tx) => store.repository.saveSettings(tx, scopeA, { maxDiscountBp: 1000 }, 'user-dono'));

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
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerSalesRoutes(app, {
    receivables,
    commissions: new RecordingCommissionsPort(),
    inventory: new RecordingInventoryPort(),
    store,
    lookups: { parties, catalog, pricing },
    audit: new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    today: () => TODAY,
  });
  await app.ready();
  return { app, finance, auditStore, cliente, item, vera };
}

type Fixture = Awaited<ReturnType<typeof buildFixture>>;
type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: { 'x-test-actor': actor }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

let keySequence = 0;
const key = () => `chave-h3-${String(++keySequence).padStart(6, '0')}`;

/** Venda confirmada da Vera em 2 parcelas (R$ 100 + R$ 100); a 1ª já recebida no Financeiro. */
async function confirmedSale(f: Fixture) {
  const created = await call(f.app, 'vendedor', 'POST', '/api/sales/documents', {
    kind: 'venda', idempotencyKey: key(), partyId: f.cliente.id, salespersonId: f.vera.id,
    items: [{ itemId: f.item.id, quantity: '2' }],
    installments: [
      { number: 1, dueDate: '2026-12-10', amountCents: 10000, method: 'pix' },
      { number: 2, dueDate: '2027-01-10', amountCents: 10000, method: 'pix' },
    ],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const sale = created.body.data as { id: string; ownerId: string; status: string };
  expect(sale).toMatchObject({ status: 'confirmada', ownerId: 'user-vendedor' });
  const titles = f.finance.recordsOf(scopeA);
  expect(titles).toHaveLength(2);
  const first = titles.find((title) => title.data.installment === 1)!;
  const second = titles.find((title) => title.data.installment === 2)!;
  f.finance.patchRecord(scopeA, first.id, { status: 'paga', paidAmountCents: 10000 });
  return { sale, paidId: first.id, openId: second.id };
}

const ownerOf = (f: Fixture, id: string) => f.finance.recordsOf(scopeA).find((title) => title.id === id)!.data.ownerId;

describe('F3-H3: troca do dono da venda confirmada', () => {
  it('vendedor sem sales.approve → 403 SALE_OWNER_CHANGE_FORBIDDEN; nada muda (dono, títulos, trilha)', async () => {
    const f = await buildFixture();
    const { sale, openId } = await confirmedSale(f);
    const before = f.auditStore.rows.length;
    const response = await call(f.app, 'vendedor', 'PATCH', `/api/sales/documents/${sale.id}`, { ownerId: 'user-vendedor-2' });
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.error?.code).toBe('SALE_OWNER_CHANGE_FORBIDDEN');
    expect(response.body.error?.message).toMatch(/aprova/u);
    expect((await call(f.app, 'dono', 'GET', `/api/sales/documents/${sale.id}`)).body.data.ownerId).toBe('user-vendedor');
    expect(ownerOf(f, openId)).toBe('user-vendedor');
    expect(f.auditStore.rows.length).toBe(before);
  });

  it('financeiro com sales.approve → 200: dono novo, título em aberto com o dono novo, pago fica; trilha sales.owner_transfer', async () => {
    const f = await buildFixture();
    const { sale, paidId, openId } = await confirmedSale(f);
    // No Postgres o autor vem de sales_documents.updated_by (quem aprovou a troca, gravado na mesma
    // transação; provado em f3-precos-autoria.integration.test.ts); a memória não lê o documento.
    f.finance.setSaleActor(scopeA, sale.id, 'user-financeiro');
    const response = await call(f.app, 'financeiro', 'PATCH', `/api/sales/documents/${sale.id}`, { ownerId: 'user-vendedor-2' });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data).toMatchObject({ id: sale.id, ownerId: 'user-vendedor-2', status: 'confirmada' });
    expect(ownerOf(f, openId)).toBe('user-vendedor-2');
    expect(ownerOf(f, paidId)).toBe('user-vendedor');
    const open = f.finance.recordsOf(scopeA).find((title) => title.id === openId)!;
    expect(open.updatedBy).toBe('user-financeiro');
    expect((open.data.events as Array<{ kind: string }>).at(-1)).toMatchObject({ kind: 'owner' });
    const transfer = f.auditStore.rows.filter((row) => row.action === 'sales.owner_transfer');
    expect(transfer).toHaveLength(1);
    expect(transfer[0]).toMatchObject({ actorId: 'user-financeiro', resource: 'sales_documents', recordId: sale.id });
    expect(transfer[0]!.changes).toEqual({ ownerId: ['user-vendedor', 'user-vendedor-2'], receivablesMoved: [null, 1] });
    // "Só os seus": a venda passa a ser do Caio e some da Vera.
    expect((await call(f.app, 'vendedor2', 'GET', `/api/sales/documents/${sale.id}`)).status).toBe(200);
    expect((await call(f.app, 'vendedor', 'GET', `/api/sales/documents/${sale.id}`)).status).toBe(404);
  });

  it('o novo dono tem de ser usuário de vendedor ATIVO da empresa (422 SALES_SALESPERSON_NOT_FOUND)', async () => {
    const f = await buildFixture();
    const { sale, openId } = await confirmedSale(f);
    for (const ownerId of ['user-desconhecido', 'user-inativo']) {
      const response = await call(f.app, 'financeiro', 'PATCH', `/api/sales/documents/${sale.id}`, { ownerId });
      expect(response.status, ownerId).toBe(422);
      expect(response.body.error?.code).toBe('SALES_SALESPERSON_NOT_FOUND');
    }
    expect(ownerOf(f, openId)).toBe('user-vendedor');
  });

  it('o mesmo dono não grava nada; observação junto com o dono passa; outro campo travado continua 409 SALE_LOCKED', async () => {
    const f = await buildFixture();
    const { sale } = await confirmedSale(f);
    const same = await call(f.app, 'financeiro', 'PATCH', `/api/sales/documents/${sale.id}`, { ownerId: 'user-vendedor', notes: 'só a nota' });
    expect(same.status, JSON.stringify(same.body)).toBe(200);
    expect(f.auditStore.rows.filter((row) => row.action === 'sales.owner_transfer')).toHaveLength(0);
    const locked = await call(f.app, 'financeiro', 'PATCH', `/api/sales/documents/${sale.id}`, { ownerId: 'user-vendedor-2', deliveryDate: '2027-01-01' });
    expect(locked.status).toBe(409);
    expect(locked.body.error?.code).toBe('SALE_LOCKED');
  });

  it('orçamento e pedido: o dono segue o vendedor (ownerId → 422 SALE_OWNER_CHANGE_NOT_ALLOWED)', async () => {
    const f = await buildFixture();
    const quote = await call(f.app, 'vendedor', 'POST', '/api/sales/documents', {
      kind: 'orcamento', idempotencyKey: key(), partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '1' }],
    });
    expect(quote.status).toBe(201);
    const response = await call(f.app, 'dono', 'PATCH', `/api/sales/documents/${quote.body.data.id}`, { ownerId: 'user-vendedor-2' });
    expect(response.status).toBe(422);
    expect(response.body.error?.code).toBe('SALE_OWNER_CHANGE_NOT_ALLOWED');
  });
});

describe('F3-H3: ReceivablesPort.transferOwner no adaptador atual (recurso finance)', () => {
  it('move só aberta/vencida da venda; paga, cancelada e apagada ficam; venda sem vínculo → 0', async () => {
    const finance = new InMemorySalesReceivablesStore(() => scopeA);
    const adapter = new SalesReceivablesAdapter(finance, { now: () => new Date(`${TODAY}T15:00:00.000Z`) });
    const saleId = '11111111-1111-4111-8111-111111111111';
    const sale = {
      id: saleId, kind: 'venda', status: 'confirmada', number: 7, ownerId: 'user-a', partyId: 'p',
      totals: { totalCents: 40000 },
      installments: [1, 2, 3, 4].map((number) => ({ number, dueDate: number === 1 ? '2026-11-01' : '2027-01-01', amountCents: 10000, method: 'pix' })),
    } as unknown as Parameters<SalesReceivablesAdapter['createForSale']>[1]['sale'];
    const tx = { scope: scopeA };
    await adapter.createForSale(tx, { sale, party: { id: 'p', name: 'P' }, effectKey: 'efeito-h3-1' });
    const [vencida, paga, cancelada, apagada] = finance.recordsOf(scopeA).sort((a, b) => Number(a.data.installment) - Number(b.data.installment));
    finance.patchRecord(scopeA, paga!.id, { status: 'paga' });
    finance.patchRecord(scopeA, cancelada!.id, { status: 'cancelada' });
    finance.patchRecord(scopeA, apagada!.id, {}, { deleted: true });
    finance.setSaleActor(scopeA, saleId, 'user-aprovador');

    expect(await adapter.transferOwner(tx, { saleId, ownerId: 'user-b' })).toEqual({ moved: 1 });
    const owners = Object.fromEntries(finance.recordsOf(scopeA).map((row) => [row.id, row.data.ownerId]));
    expect(owners).toEqual({ [vencida!.id]: 'user-b', [paga!.id]: 'user-a', [cancelada!.id]: 'user-a', [apagada!.id]: 'user-a' });
    // Repetir não muda nada (já é do novo dono).
    expect(await adapter.transferOwner(tx, { saleId, ownerId: 'user-b' })).toEqual({ moved: 0 });
    expect(await adapter.transferOwner(tx, { saleId: '22222222-2222-4222-8222-222222222222', ownerId: 'user-b' })).toEqual({ moved: 0 });
    expect(await adapter.transferOwner(tx, { saleId: 'nao-e-uuid', ownerId: 'user-b' })).toEqual({ moved: 0 });
  });
});
