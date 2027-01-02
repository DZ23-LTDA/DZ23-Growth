import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, DrizzleAuditTrailQueryRepository, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { postgresCatalogBackend } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { drizzleCreditChecksStore } from '../api/src/credit/index.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { FiscalReferenceService, InMemoryFiscalReferenceRepository } from '../api/src/fiscal-reference/index.js';
import { DrizzlePartiesRepository, drizzlePartiesStore } from '../api/src/parties/index.js';
import { DrizzlePricingRepository } from '../api/src/pricing/index.js';
import { registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { registerCatalogRoutes } from '../api/src/plugins/catalog.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerPartiesRoutes } from '../api/src/plugins/parties.js';
import { registerSalesReportsRoutes } from '../api/src/plugins/sales-reports.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessGrant, PresetProfileKey } from '../api/src/access-control/access.types.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX7 no Postgres real (banco descartável dz23_f2_fix7; a API conecta como dz23_app, com RLS),
 * com os repositórios de produção (pessoas, catálogo, trilha, títulos `finance`). Perfis em memória
 * (o acesso não é o que muda aqui).
 *   - item 1: histórico de pessoa e de item lido da `audit_trail` real, só da empresa da sessão e do
 *     recurso pedido; quem não vê a pessoa/item → 403; "só os seus" no catálogo; excluído → 404 para
 *     quem não vê tudo;
 *   - item 2: títulos `finance` a receber da pessoa (apagado, a pagar, outra pessoa e outra empresa
 *     ficam fora), por vencimento, situação calculada (vencida pelo vencimento), filtro e página;
 *     conta restrita → 403;
 *   - item 3: pessoa com `anonymized_at` → PATCH/DELETE 409 PARTY_ANONYMIZED, nada muda na linha e
 *     nenhum evento novo na trilha; a leitura continua.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

// F3-C5: os títulos da pessoa vêm do razão (o JSON antigo saiu no corte); o razão exige inquilino e empresas uuid.
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const CUSTOMER = randomUUID();
const SUPPLIER = randomUUID();
const ANONYMIZED = randomUUID();
const PARTY_B = randomUUID();
const ITEM = randomUUID();
const OWN_ITEM = randomUUID();
const NOW = new Date('2026-12-20T15:00:00.000Z');

type Preset = PresetProfileKey | 'restrito' | 'produtos-proprios';
const actors: Record<string, { id: string; tenantRole: string; companyRole: string; preset: Preset }> = {
  dono: { id: 'user-dono', tenantRole: 'tenant_owner', companyRole: 'company_owner', preset: 'dono' },
  vendedor: { id: 'user-vendedor', tenantRole: 'operator', companyRole: 'operator', preset: 'vendedor' },
  financeiro: { id: 'user-financeiro', tenantRole: 'operator', companyRole: 'operator', preset: 'financeiro' },
  restrito: { id: 'user-restrito', tenantRole: 'operator', companyRole: 'operator', preset: 'restrito' },
  produtosProprios: { id: 'user-prod-proprio', tenantRole: 'operator', companyRole: 'operator', preset: 'produtos-proprios' },
};
const restricted: AccessGrant[] = [
  { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
  { resource: 'customers', actions: ['view'], ownOnly: false },
];
const ownProducts: AccessGrant[] = [{ resource: 'products', actions: ['view', 'edit'], ownOnly: true }];

describeWithDatabase('F2-FIX7: histórico de pessoa/item, títulos da pessoa e pessoa anonimizada no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let app: FastifyInstance;
  let auditRepository: DrizzleAuditTrailRepository;

  async function seedParty(id: string, company: string, roles: string[], name: string, owner: string, anonymized = false): Promise<void> {
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, credit_status, created_by, updated_by, anonymized_at)
       VALUES ($1, $2, $3, 'pj', $4::text[], $5, $6, 'sem_consulta', $6, $6, $7)`,
      [id, tenantId, company, roles, name, owner, anonymized ? '2026-12-02T09:00:00.000Z' : null],
    );
  }

  const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));

  /** F3-C5: título no razão (o JSON antigo saiu no corte), criado pelo serviço do razão como o Financeiro cria. */
  async function seedReceivable(company: string, input: { description: string; amountCents: number; dueDate: string; partyId?: string; direction?: 'receber' | 'pagar' }): Promise<string> {
    const scope = { tenantId, companyId: company };
    const direction = input.direction ?? 'receber';
    const view = await database.withTenantScope(scope, (tx) => ledger.createDocument(tx, { actorId: 'user-dono', access: 'system', via: 'api' }, scope, {
      direction, partyId: input.partyId ?? CUSTOMER, description: input.description, competenceDate: input.dueDate.slice(0, 7) + '-01', origin: 'manual',
      ownerId: 'user-vendedor',
      allocations: [{ categoryId: defaultCategoryId(scope, direction === 'receber' ? 'servicos' : 'aluguel'), amountCents: input.amountCents }],
      installments: [{ dueDate: input.dueDate, amountCents: input.amountCents }], idempotencyKey: `fix7-${randomUUID()}`,
    }));
    return view.installments[0]!.id;
  }

  async function event(scope: typeof scopeA, resource: string, recordId: string, summary: string): Promise<void> {
    await auditRepository.insert({
      ...scope, actorId: 'user-dono', actorKind: 'user', action: `${resource}.update`, resource, recordId, summary,
      changes: null, requestId: null, ipHash: null,
    });
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    auditRepository = new DrizzleAuditTrailRepository(database);
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], 'fix7');

    await seedParty(CUSTOMER, companyA, ['customer'], 'Cliente Fix7', 'user-vendedor');
    await seedParty(SUPPLIER, companyA, ['supplier'], 'Fornecedor Fix7', 'user-dono');
    await seedParty(ANONYMIZED, companyA, ['customer'], 'Titular anonimizado', 'user-dono', true);
    await seedParty(PARTY_B, companyB, ['customer'], 'Cliente da B', 'user-dono');
    for (const [id, owner, sku] of [[ITEM, 'user-dono', 'FIX7-1'], [OWN_ITEM, 'user-prod-proprio', 'FIX7-2']] as const) {
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', $4, $5, $6)`,
        [id, tenantId, companyA, `Item ${sku}`, `${sku}-${randomUUID()}`, owner],
      );
    }

    // F3-C5: títulos no razão. A venda nº 7 (2 parcelas, a 1ª recebida) vem do adaptador real a partir de uma
    // venda gravada; os demais pelo serviço do razão. "Apagada" não existe mais: título do razão não se apaga.
    const receivables = createLedgerReceivablesAdapter(database, { now: () => NOW });
    const sales = new DrizzleSalesRepository(database);
    const saleLinks = await database.withTenantScope(scopeA, async (tx) => {
      const sale = await sales.create(tx, scopeA, {
        kind: 'venda', number: 7, partyId: CUSTOMER, issueDate: '2026-12-01', ownerId: 'user-vendedor',
        items: [{ itemId: ITEM, description: 'Consultoria', quantity: '1', unitPriceCents: 9500 }],
        installments: [
          { number: 1, dueDate: '2026-12-10', amountCents: 4750, method: 'pix' },
          { number: 2, dueDate: '2027-01-10', amountCents: 4750, method: 'pix' },
        ],
      }, 'user-dono');
      return receivables.createForSale(tx, { sale, party: { id: CUSTOMER, name: 'Cliente Fix7' }, effectKey: `sale:${sale.id}:receivables` });
    });
    await database.withTenantScope(scopeA, (tx) => ledger.settle(tx, { actorId: 'user-dono', access: 'system', via: 'api' }, scopeA, {
      installmentId: saleLinks.receivableIds[0]!, paidOn: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()),
      bankAccountId: defaultBankAccountId(scopeA), method: 'pix', source: 'manual', fineCents: 0, interestCents: 0, idempotencyKey: `fix7-baixa-${randomUUID()}`,
    }));
    await seedReceivable(companyA, { description: 'Mensalidade', amountCents: 5001, dueDate: '2026-12-05' });
    const cancelled = await seedReceivable(companyA, { description: 'Cancelada', amountCents: 7000, dueDate: '2026-12-15' });
    await database.withTenantScope(scopeA, (tx) => ledger.cancelInstallments(tx, { actorId: 'user-dono', access: 'system', via: 'api' }, scopeA, { installmentIds: [cancelled], reason: 'Teste FIX7' }));
    await seedReceivable(companyA, { direction: 'pagar', description: 'A pagar', amountCents: 888, dueDate: '2026-12-01' });
    await seedReceivable(companyA, { partyId: SUPPLIER, description: 'Outra pessoa', amountCents: 777, dueDate: '2026-12-01' });
    await seedReceivable(companyB, { partyId: PARTY_B, description: 'Outra empresa', amountCents: 666, dueDate: '2026-12-01' });

    await event(scopeA, 'parties', CUSTOMER, 'Cliente alterado');
    await event(scopeB, 'parties', CUSTOMER, 'Evento da empresa B');
    await event(scopeA, 'catalog_items', CUSTOMER, 'Mesmo id, outro recurso');
    await event(scopeA, 'parties', SUPPLIER, 'Fornecedor alterado');
    await event(scopeA, 'catalog_items', ITEM, 'Preço do item alterado');
    await event(scopeA, 'catalog_items', OWN_ITEM, 'Item próprio alterado');

    const access = new InMemoryAccessRepository();
    const presets = access.seedPresets(scopeA);
    const custom: Record<string, string> = {
      restrito: access.addProfile(scopeA, { name: 'Uma conta', grants: restricted, scopes: { bankAccountIds: ['conta-1'], costCenterIds: 'all' } }),
      'produtos-proprios': access.addProfile(scopeA, { name: 'Produtos só os seus', grants: ownProducts }),
    };
    for (const actor of Object.values(actors)) {
      access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: custom[actor.preset] ?? presets[actor.preset as PresetProfileKey] });
    }
    const config = ConfigService.fromEnv(validEnv());
    app = Fastify();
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
      request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: actor.id, tenantId, companyId: companyA,
        tenantMembership: { tenantId, actorId: actor.id, role: actor.tenantRole, status: 'active' },
        companyMembership: { tenantId, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
        tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active',
        allowedCompanyIds: [companyA], allowedBusinessUnitIds: [], roles: [actor.tenantRole, actor.companyRole],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(app);
    await registerAuditTrailRoutes(app, config, { repository: auditRepository, queryRepository: new DrizzleAuditTrailQueryRepository(database) });
    await registerCatalogRoutes(app, config, {
      backend: postgresCatalogBackend(database),
      fiscal: new FiscalReferenceService({ repository: new InMemoryFiscalReferenceRepository([]) }),
    });
    await registerPartiesRoutes(app, {
      store: drizzlePartiesStore(database),
      audit: new AuditTrailService({ repository: auditRepository, nodeEnv: 'test' }),
    });
    await registerSalesReportsRoutes(app, {
      receivables: createLedgerReceivablesAdapter(database, { now: () => NOW }),
      sales: new DrizzleSalesRepository(database),
      parties: new DrizzlePartiesRepository(database),
      salespeople: new DrizzlePricingRepository(database),
      creditChecks: drizzleCreditChecksStore(database),
      today: () => '2026-12-20',
    });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
      await database?.shutdown();
      await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await deleteLedgerDataOfTenant(admin, tenantId);
      await deleteSalesDocumentsOfTenant(admin, tenantId);
      await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
      await deleteLedgerTestCompanies(admin, tenantId);
    } finally {
      await admin.end();
    }
  });

  async function call(actor: string, method: 'GET' | 'PATCH' | 'DELETE' | 'POST', url: string, payload?: Record<string, unknown>) {
    const response = await app.inject({ method, url, headers: { 'x-test-actor': actor }, ...(payload ? { payload } : {}) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON livre no teste
    return { status: response.statusCode, raw: response.body, body: (response.body ? response.json() : {}) as { data: any; error: { code: string; message: string } | null } };
  }

  const summaries = (body: { data: { items: Array<{ summary: string }> } }) => body.data.items.map((item) => item.summary).sort();

  it('item 1: histórico da pessoa e do item vem da audit_trail real, só desta empresa e deste recurso; quem não vê → 404', async () => {
    const customer = await call('vendedor', 'GET', `/api/audit/records/parties/${CUSTOMER}`);
    expect(customer.status, customer.raw).toBe(200);
    expect(summaries(customer.body)).toEqual(['Cliente alterado']);
    const supplier = await call('vendedor', 'GET', `/api/audit/records/parties/${SUPPLIER}`);
    expect(supplier.status).toBe(404);
    expect(supplier.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect(supplier.raw).not.toContain('Fornecedor alterado');

    const item = await call('vendedor', 'GET', `/api/audit/records/catalog_items/${ITEM}`);
    expect(item.status, item.raw).toBe(200);
    expect(summaries(item.body)).toEqual(['Preço do item alterado']);
    const own = await call('produtosProprios', 'GET', `/api/audit/records/catalog_items/${OWN_ITEM}`);
    expect(own.status, own.raw).toBe(200);
    expect(summaries(own.body)).toEqual(['Item próprio alterado']);
    const foreign = await call('produtosProprios', 'GET', `/api/audit/records/catalog_items/${ITEM}`);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error?.code).toMatch(/_NOT_FOUND$/u);

    // Pessoa da empresa B não existe na A: quem não vê tudo recebe 404; o dono, histórico vazio (RLS + escopo).
    expect((await call('vendedor', 'GET', `/api/audit/records/parties/${PARTY_B}`)).status).toBe(404);
    const ownerB = await call('dono', 'GET', `/api/audit/records/parties/${PARTY_B}`);
    expect(ownerB.status).toBe(200);
    expect(ownerB.body.data.items).toEqual([]);
    expect((await call('produtosProprios', 'GET', `/api/audit/records/catalog_items/${randomUUID()}`)).status).toBe(404);
  });

  it('item 2: títulos a receber da pessoa (só os dela, desta empresa, não apagados), por vencimento, com situação calculada', async () => {
    const response = await call('financeiro', 'GET', `/api/parties/${CUSTOMER}/receivables`);
    expect(response.status, response.raw).toBe(200);
    expect(response.body.data).toMatchObject({ total: 4, page: 1, pageSize: 20 });
    expect((response.body.data.items as Array<Record<string, unknown>>).map((item) => [item.description, item.dueDate, item.status, item.amountCents, item.paidCents, item.openCents])).toEqual([
      ['Mensalidade', '2026-12-05', 'vencida', 5001, 0, 5001],
      ['Venda nº 7 · parcela 1/2', '2026-12-10', 'paga', 4750, 4750, 0],
      ['Cancelada', '2026-12-15', 'cancelada', 7000, 0, 0],
      ['Venda nº 7 · parcela 2/2', '2027-01-10', 'aberta', 4750, 0, 4750],
    ]);
    expect(response.body.data.items[3]).toMatchObject({ origin: 'venda', saleNumber: 7, installment: 2, installments: 2 });
    for (const hidden of ['A pagar', 'Outra pessoa', 'Outra empresa']) expect(response.raw).not.toContain(hidden);

    const open = await call('financeiro', 'GET', `/api/parties/${CUSTOMER}/receivables?status=em_aberto&pageSize=1&page=2`);
    expect(open.status).toBe(200);
    expect(open.body.data).toMatchObject({ total: 2, page: 2, pageSize: 1 });
    expect(open.body.data.items.map((item: { description: string }) => item.description)).toEqual(['Venda nº 7 · parcela 2/2']);

    const denied = await call('restrito', 'GET', `/api/parties/${CUSTOMER}/receivables`);
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe('ACCESS_SCOPE_DENIED');
    expect(denied.raw).not.toContain('Mensalidade');
    expect((await call('financeiro', 'GET', `/api/parties/${PARTY_B}/receivables`)).status).toBe(404);
  });

  it('item 3: pessoa anonimizada → PATCH, papéis e DELETE 409 PARTY_ANONYMIZED; nada muda no banco nem na trilha; leitura continua', async () => {
    const countEvents = async () => Number((await admin.query('SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND record_id = $2', [tenantId, ANONYMIZED])).rows[0].n);
    const before = await countEvents();
    for (const [method, url, payload] of [
      ['PATCH', `/api/parties/${ANONYMIZED}`, { name: 'Nome Novo' }],
      ['POST', `/api/parties/${ANONYMIZED}/roles`, { add: ['supplier'] }],
      ['DELETE', `/api/parties/${ANONYMIZED}`, undefined],
    ] as const) {
      const response = await call('dono', method, url, payload);
      expect(response.status, `${method} ${url}: ${response.raw}`).toBe(409);
      expect(response.body.error?.code).toBe('PARTY_ANONYMIZED');
    }
    const row = (await admin.query('SELECT name, roles, deleted_at FROM public.parties WHERE id = $1', [ANONYMIZED])).rows[0];
    expect(row).toMatchObject({ name: 'Titular anonimizado', roles: ['customer'], deleted_at: null });
    expect(await countEvents()).toBe(before);

    const read = await call('dono', 'GET', `/api/parties/${ANONYMIZED}`);
    expect(read.status, read.raw).toBe(200);
    expect(read.body.data.anonymizedAt).toBe('2026-12-02T09:00:00.000Z');
    const edited = await call('dono', 'PATCH', `/api/parties/${CUSTOMER}`, { name: 'Cliente Fix7 Ltda' });
    expect(edited.status, edited.raw).toBe(200);
  });
});
