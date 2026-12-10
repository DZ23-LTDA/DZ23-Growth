import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { inMemoryLedgerReceivables } from '../api/src/finance/ledger-receivables.adapter.js';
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
import type { ReceivablesPort } from '../api/src/sales/sales.ports.js';
import '../api/src/plugins/auth.js';

/*
 * F3-H3 ("lockedPatch sem ownerId", §10 da F2), sem banco (o Postgres real está em
 * f3-precos-autoria.integration.test.ts). Venda confirmada: o dono (quem vê no "só os seus") só troca
 * com sales.approve; a troca grava sales.owner_transfer na trilha e repassa o novo dono aos títulos
 * EM ABERTO da venda pela porta (ReceivablesPort.transferOwner; aqui o adaptador real de recebíveis
 * sobre o armazenamento em memória). Título pago fica com o dono antigo.
 * F3-C5: o adaptador antigo (títulos em JSON) saiu no corte; o adaptador real agora é o do razão
 * (`LedgerReceivablesAdapter` sobre o razão em memória) — o "título" é a parcela do razão. O teste de unidade
 * do `transferOwner` antigo saiu junto (o do razão está em ledger-receivables-adapter.test.ts).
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
  const finance = inMemoryLedgerReceivables({ now: () => new Date(`${TODAY}T15:00:00.000Z`) });
  await finance.setup.provisionDefaults(scopeA);
  // A venda em memória não leva o escopo na transação; o razão em memória lê a empresa dela.
  const tx = { scope: scopeA };
  const receivables: ReceivablesPort<unknown> = {
    createForSale: (_tx, input) => finance.adapter.createForSale(tx, input),
    cancelForSale: (_tx, input) => finance.adapter.cancelForSale(tx, input),
    statusForSale: (scope, saleId) => finance.adapter.statusForSale(scope, saleId, tx),
    openAmountForParty: (scope, partyId) => finance.adapter.openAmountForParty(scope, partyId, tx),
    transferOwner: (_tx, input) => finance.adapter.transferOwner(tx, input),
  };
  const auditStore = new InMemoryAuditTrailStore();

  const cliente = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente H3 Ltda' }, 'user-dono');
  finance.parties.add(scopeA, { id: cliente.id, kind: 'pj', documentKind: 'cnpj' });
  const item = await catalog.transaction((catalogTx) => catalog.create(catalogTx, scopeA, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-H3', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  finance.store.setItemTypes(scopeA, { [item.id]: 'servico' });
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
  const titles = f.finance.store.linksOf(scopeA);
  expect(titles).toHaveLength(2);
  const first = titles.find((title) => title.installment === 1)!.finInstallmentId!;
  const second = titles.find((title) => title.installment === 2)!.finInstallmentId!;
  // A 1ª parcela recebida no Financeiro (baixa no razão).
  const accounts = await f.finance.setup.listBankAccounts(null, scopeA);
  await f.finance.service.settle({ scope: scopeA }, { actorId: 'user-financeiro', access: 'system', via: 'api' }, scopeA, {
    installmentId: first, paidOn: TODAY, bankAccountId: accounts.find((account) => account.isDefault)!.id, method: 'pix', source: 'manual',
    fineCents: 0, interestCents: 0, idempotencyKey: `baixa-h3-${first}`,
  });
  return { sale, paidId: first, openId: second };
}

async function ownerOf(f: Fixture, id: string): Promise<string | undefined> {
  const [row] = await f.finance.ledger.readInstallments(null, scopeA, [id]);
  return row?.ownerId;
}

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
    expect(await ownerOf(f, openId)).toBe('user-vendedor');
    expect(f.auditStore.rows.length).toBe(before);
  });

  it('financeiro com sales.approve → 200: dono novo, título em aberto com o dono novo, pago fica; trilha sales.owner_transfer', async () => {
    const f = await buildFixture();
    const { sale, paidId, openId } = await confirmedSale(f);
    // No Postgres o autor vem de sales_documents.updated_by (quem aprovou a troca, gravado na mesma
    // transação; provado em f3-precos-autoria.integration.test.ts); a memória não lê o documento.
    f.finance.store.setSaleActor(scopeA, sale.id, 'user-financeiro');
    const response = await call(f.app, 'financeiro', 'PATCH', `/api/sales/documents/${sale.id}`, { ownerId: 'user-vendedor-2' });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data).toMatchObject({ id: sale.id, ownerId: 'user-vendedor-2', status: 'confirmada' });
    expect(await ownerOf(f, openId)).toBe('user-vendedor-2');
    expect(await ownerOf(f, paidId)).toBe('user-vendedor');
    // No razão a troca é um evento da trilha do título (finance.owner_transfer) com quem aprovou.
    expect(f.finance.events.filter((event) => event.action === 'finance.owner_transfer')).toEqual([
      expect.objectContaining({ action: 'finance.owner_transfer', actorId: 'user-financeiro' }),
    ]);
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
    expect(await ownerOf(f, openId)).toBe('user-vendedor');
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
