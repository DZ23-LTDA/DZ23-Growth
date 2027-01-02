import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { createSalePricePort, postgresFiscalOriginSources, postgresOriginDraftDependencies } from '../api/src/fiscal/origins/index.js';
import { PostgresPriceCompositionRepository } from '../api/src/fiscal/price-composition/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerRecurringContractsRoutes } from '../api/src/plugins/recurring-contracts.js';
import { registerSalesRoutes } from '../api/src/plugins/sales.js';
import { registerServiceOrderBillingRoutes } from '../api/src/plugins/service-orders-billing.js';
import { postgresRecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { salesServiceChargePort } from '../api/src/recurring-contracts/contract-charges.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { createPostgresServiceOrderExecution, createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { catalogRepository, fakePreviewContext, MATRIZ, officialCodeLookup, operationFor, profileFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { BillingLease } from '../api/src/recurring-contracts/billing.job.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';
import '../api/src/plugins/auth.js';

/*
 * R-R27-B6-04 por HTTP, com o Postgres real (dz23_app, RLS forçado): serviço com o imposto dentro do preço, em janeiro de 2027. Onde nenhuma
 * nota fecha no preço combinado, orçamento, pedido, venda, contrato e ordem de serviço avisam e cobram o mesmo total, o exato mais próximo
 * que não passa do combinado. As regras e o perfil fiscal são SINTETICOS; o resto é o de produção.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const COMPOSITIONS = ['fiscal_price_compositions', 'fiscal_price_composition_lines'] as const;
const NFSE = '0c5a0000-0000-4000-8000-00000000b003';
const lease: BillingLease = { run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }) };

describeWithDatabase('R27: preço de serviço sem conta exata, por HTTP e no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let app: FastifyInstance;
  let party = '';
  let servico = '';
  let sales: SalesService<DatabaseTransaction>;
  let receivables: ReturnType<typeof createLedgerReceivablesAdapter>;
  let hoje = '2027-03-05';
  const clock = { now: () => new Date(`${hoje}T15:00:00.000Z`) };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'r27cent', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    for (const member of ['dono-1', 'tecnico-1']) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')", [randomUUID(), tenantId, A.companyId, member]);
    }
    party = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, taxpayer_indicator, buyer_type, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente SINTETICO', 'cnpj', '11444777000161', 'nao_contribuinte', 'particular', 'dono-1', 'dono-1', 'dono-1')`, [party, tenantId, A.companyId]);
    await admin.query(`INSERT INTO public.party_addresses (tenant_id, company_id, party_id, kind, street, number, district, city, city_ibge, state, postal_code, created_by, updated_by)
      VALUES ($1, $2, $3, 'principal', 'Rua SINTETICA', '10', 'Centro', 'São Paulo', '3550308', 'SP', '01001000', 'dono-1', 'dono-1')`, [tenantId, A.companyId, party]);
    servico = (await database.withTenantScope(A, (tx) => new DrizzleCatalogRepository(database).create(tx, A, { type: 'servico', format: 'simples', name: 'Suporte SINTETICO', sku: 'SUP-R27',
      unit: 'H', salePriceCents: 150_000, fiscal: { serviceCodeLc116: '01.07' } }, 'dono-1'))).id;
    const matriz = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code, municipal_registration)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:r27b6', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000', '12345') RETURNING id::text AS id`, [tenantId, A.companyId])).rows[0]!.id;
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");

    const rules = catalogRepository();
    recordScenarioRules(rules, [], A);
    const context = fakePreviewContext({}, A.companyId);
    context.state.establishments.set(matriz, { ...context.state.establishments.get(MATRIZ)!, id: matriz });
    context.state.profiles.set(matriz, profileFor(matriz));
    const regra = operationFor({ id: NFSE, name: 'Serviço SINTETICO', documentType: 'nfse', cfopInternal: null, cfopInterstate: null, cfopExport: null, icms: { cst: null }, pisCofins: { cst: '01' },
      iss: { lc116: '0107', ratePpm: 50_000, retained: false }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } });
    context.state.operations.set(NFSE, regra);
    const preview = new FiscalPreviewService({ context, resolver: resolverOf(rules, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
    receivables = createLedgerReceivablesAdapter(database, { now: () => clock.now() });
    const commissions = new RecordingCommissionsPort<DatabaseTransaction>();
    const price = createSalePricePort<DatabaseTransaction>({
      sources: postgresFiscalOriginSources(database), drafts: { ...postgresOriginDraftDependencies(database, clock), operationRules: async () => [regra] }, preview, profiles: context,
      compositions: new PostgresPriceCompositionRepository(), read: (scope, work) => database.withTenantScope(scope, work), clock, gates: { ...productionReleaseGates, screen: () => ({ open: true }) },
    });
    sales = new SalesService<DatabaseTransaction>({ store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables, commissions, inventory: new NoopInventoryPort(), today: () => hoje, price });

    const access = new InMemoryAccessRepository();
    access.addMember(A, { userId: 'dono-1', companyRole: 'company_owner', tenantRole: 'tenant_owner', accessProfileId: access.seedPresets(A).dono });
    app = Fastify();
    app.decorateRequest('authenticated', false);
    for (const name of ['actor', 'membershipContext', 'authContext'] as const) app.decorateRequest(name, undefined);
    app.decorate('access', new AccessService(access));
    app.decorate('config', ConfigService.fromEnv(validEnv()));
    app.decorate('database', database);
    app.addHook('onRequest', async (request) => {
      request.authenticated = true;
      request.actor = { id: 'dono-1', role: 'tenant_owner', tenantId, companyId: A.companyId, companyIds: [A.companyId] } as FastifyRequest['actor'];
      request.membershipContext = { actorId: 'dono-1', tenantId, companyId: A.companyId, tenantRole: 'tenant_owner', companyRole: 'company_owner', status: 'active', allowedCompanyIds: [A.companyId], allowedBusinessUnitIds: [],
        tenantMembership: { tenantId, actorId: 'dono-1', role: 'tenant_owner', status: 'active' }, companyMembership: { tenantId, companyId: A.companyId, actorId: 'dono-1', role: 'company_owner', status: 'active' },
        roles: ['tenant_owner', 'company_owner'] } as unknown as FastifyRequest['membershipContext'];
    });
    const audit = new AuditTrailService({ repository: new InMemoryAuditTrailStore(), nodeEnv: 'test' });
    const ports = { receivables, commissions, price, today: () => hoje } as unknown as Parameters<typeof registerSalesRoutes>[1];
    await registerErrorHandlerPlugin(app);
    await registerSalesRoutes(app, { ...ports, audit });
    await registerRecurringContractsRoutes(app, { audit, today: () => hoje, now: () => clock.now(), charges: salesServiceChargePort(sales, postgresSalesStore(database).repository) });
    await registerServiceOrderBillingRoutes(app, { sales: ports, audit, clock } as unknown as Parameters<typeof registerServiceOrderBillingRoutes>[1]);
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      for (const table of ['sales_settings', 'price_lists']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      await admin.query('BEGIN');
      for (const table of COMPOSITIONS) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM public.fiscal_price_composition_lines WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.fiscal_price_compositions WHERE tenant_id = $1', [tenantId]);
      for (const table of COMPOSITIONS) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      for (const table of ['recurring_billing_runs', 'sales_contract_billings', 'sales_contract_adjustments', 'sales_contract_items', 'sales_contracts']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    }
    await app?.close();
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON livre no teste
  const http = async (method: 'GET' | 'POST', url: string, payload?: object): Promise<{ status: number; data: any; error: any }> => {
    const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    const body = response.json() as { data?: unknown; error?: unknown };
    return { status: response.statusCode, data: body.data, error: body.error };
  };
  const chave = () => `chave-${randomUUID()}`;
  const documento = (kind: string, unitPriceCents: number) => ({ kind, idempotencyKey: chave(), partyId: party, items: [{ itemId: servico, quantity: '1', unitPriceCents }] });
  const gravada = async (id: string) => (await admin.query(`SELECT (d.total * 100)::int AS total, d.taxes_on_top_cents::int AS ajuste,
      (SELECT sum(i.amount * 100)::int FROM public.sales_document_installments i WHERE i.document_id = d.id) AS parcelas,
      (SELECT c.payable_cents::int FROM public.fiscal_price_compositions c WHERE c.tenant_id = d.tenant_id AND c.sales_document_id = d.id) AS composicao,
      (SELECT sum(f.total_cents)::int FROM public.fin_documents f WHERE f.tenant_id = d.tenant_id AND f.idempotency_key = 'venda:' || d.id::text) AS titulo
    FROM public.sales_documents d WHERE d.id = $1`, [id])).rows[0] as Record<string, unknown>;
  const rotina = async (dia: string) => {
    hoje = dia;
    const job = postgresRecurringBillingJob({ database, sales, audit: async () => undefined, indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }),
      companies: { list: async () => [A] }, lease });
    const { errors } = (await job.run({ now: clock.now() })).companies[0]!;
    expect(errors).toEqual([]);
  };
  const cobrancas = async (contractId: string) => (await admin.query(`SELECT b.competence AS competencia, (b.amount * 100)::int AS cobranca, (d.total * 100)::int AS venda, d.taxes_on_top_cents::int AS por_fora,
      (SELECT sum(i.amount * 100)::int FROM public.sales_document_installments i WHERE i.document_id = d.id) AS parcelas,
      (SELECT c.payable_cents::int FROM public.fiscal_price_compositions c WHERE c.tenant_id = b.tenant_id AND c.origin_kind = 'contrato_ciclo' AND c.origin_id = b.contract_id::text || ':' || b.id::text) AS composicao,
      (SELECT sum(f.total_cents)::int FROM public.fin_documents f WHERE f.tenant_id = b.tenant_id AND f.idempotency_key = 'venda:' || d.id::text) AS titulo
    FROM public.sales_contract_billings b JOIN public.sales_documents d ON d.id = b.sales_document_id WHERE b.contract_id = $1 ORDER BY b.competence`, [contractId])).rows as Array<Record<string, unknown>>;

  // Combinado → cobrado, com ISS de 5 % dentro e CBS de 10,4 % + IBS de 0,05 %. Os dois últimos têm conta exata.
  const PRECOS = [[106, 105], [3_200, 3_199], [3_400, 3_399], [8_700, 8_699], [2_199, 2_198], [107, 107], [100_000, 100_000]] as const;

  it.each(PRECOS)('preço de %i centavos: orçamento, pedido e venda avisam antes e cobram %i, com parcela, título e conta gravada iguais', async (combinado, cobrado) => {
    const ajuste = cobrado - combinado;
    const totais = { totalCents: cobrado, ...(ajuste ? { taxesOnTopCents: ajuste } : {}) };
    const conferido = ajuste ? { expectedTotalCents: cobrado } : {};
    const naVenda = { total: cobrado, ajuste, parcelas: cobrado, composicao: cobrado, titulo: cobrado };
    for (const kind of ['orcamento', 'pedido', 'venda']) {
      const corpo = documento(kind, combinado);
      if (ajuste) {
        const aviso = await http('POST', '/api/sales/documents', corpo);
        expect(aviso, kind).toMatchObject({ status: 409, error: { code: 'SALES_TOTAL_CHANGED', details: { agreedCents: combinado, taxesOnTopCents: ajuste, totalCents: cobrado } } });
      }
      const novo = await http('POST', '/api/sales/documents', { ...corpo, ...conferido });
      expect(novo, JSON.stringify(novo.error)).toMatchObject({ status: 201, data: { totals: totais } });
      if (kind === 'venda') {
        expect(await gravada(novo.data.id)).toEqual(naVenda);
        continue;
      }
      expect(await gravada(novo.data.id)).toMatchObject({ total: cobrado, ajuste, composicao: null });
      const venda = kind === 'orcamento' ? await http('POST', `/api/sales/documents/${novo.data.id}/convert`, { to: 'venda', idempotencyKey: chave() })
        : await http('POST', `/api/sales/documents/${novo.data.id}/invoice`, { idempotencyKey: chave() });
      expect(venda, JSON.stringify(venda.error)).toMatchObject({ data: { totals: totais } });
      expect(await gravada(venda.data.id)).toEqual(naVenda);
    }
  }, 60_000);

  it('orçamento do caixa vale o preço da prateleira; virar venda em Vendas avisa e cobra o total da nota', async () => {
    const caixa = await sales.create({ scope: A, actorId: 'dono-1', canApprove: true, audit: async () => undefined, authorize: () => undefined },
      { ...documento('orcamento', 3_200), kind: 'orcamento', origin: 'pdv' });
    expect(await gravada(caixa.id)).toMatchObject({ total: 3_200, ajuste: 0 });
    const converter = { to: 'venda', idempotencyKey: chave() };
    expect(await http('POST', `/api/sales/documents/${caixa.id}/convert`, converter)).toMatchObject({ status: 409, error: { code: 'SALES_TOTAL_CHANGED', details: { previousTotalCents: 3_200, totalCents: 3_199 } } });
    const venda = await http('POST', `/api/sales/documents/${caixa.id}/convert`, { ...converter, expectedTotalCents: 3_199 });
    expect(venda.status, JSON.stringify(venda.error)).toBeLessThan(300);
    expect(venda.data).toMatchObject({ origin: 'manual', sourceDocumentId: caixa.id });
    expect(await gravada(venda.data.id)).toEqual({ total: 3_199, ajuste: -1, parcelas: 3_199, composicao: 3_199, titulo: 3_199 });
  });

  it('contrato de R$ 32,00: ativar pede a conferência de R$ 31,99, e a rotina cobra isso', async () => {
    const novo = await http('POST', '/api/sales/contracts', { idempotencyKey: chave(), partyId: party, items: [{ itemId: servico, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 3_200 }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-03-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0 } });
    expect(novo, JSON.stringify(novo.error)).toMatchObject({ status: 201 });
    const ativar = `/api/sales/contracts/${novo.data.id}/activate`;
    expect(await http('POST', ativar, {})).toMatchObject({ status: 409, error: { code: 'CONTRACT_TOTAL_CHANGED', details: { totalCents: 3_199 } } });
    expect(await http('POST', ativar, { expectedTotalCents: 3_199 })).toMatchObject({ status: 200, data: { status: 'ativo' } });
    await rotina('2027-03-10');
    expect(await cobrancas(novo.data.id)).toEqual([{ competencia: '2027-03', cobranca: 3_199, venda: 3_199, por_fora: -1, parcelas: 3_199, composicao: 3_199, titulo: 3_199 }]);
  });

  it('ordem de serviço de R$ 32,00: a prévia mostra R$ 31,99, e o faturamento cobra isso', async () => {
    hoje = '2027-03-12';
    const ctx = () => serviceOrderContext(A, 'dono-1', { audits: [] });
    const module = createServiceOrderModule<DatabaseTransaction>({ backend: postgresServiceOrderBackend(database, { execution: createPostgresServiceOrderExecution({ now: () => clock.now() }) }), storage: new MemoryServiceOrderStorage(), clock });
    await module.orders.updateSettings(ctx(), { acceptanceRequired: false });
    const { order } = await module.orders.open(ctx(), { customerPartyId: party, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO',
      items: [{ kind: 'servico', productId: servico, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 3_200 }] }, chave());
    for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await module.orders.transition(ctx(), order.id, to);
    const previa = await http('GET', `/api/service-orders/${order.id}/billing/preview`);
    expect(previa, JSON.stringify(previa.error)).toMatchObject({ status: 200, data: { agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199 } });
    const faturada = await http('POST', `/api/service-orders/${order.id}/billing`, { previewHash: previa.data.previewHash, idempotencyKey: chave() });
    expect(faturada.status, JSON.stringify(faturada.error)).toBeLessThan(300);
    const venda = (await admin.query<{ id: string }>('SELECT id::text AS id FROM public.sales_documents WHERE service_order_id = $1', [order.id])).rows[0]!.id;
    expect(await gravada(venda)).toEqual({ total: 3_199, ajuste: -1, parcelas: 3_199, composicao: 3_199, titulo: 3_199 });
  });

  it('a volta da migração recusa enquanto há documento que a regra antiga não aceita; sem ele, devolve a regra antiga, e a ida a alarga de novo', async () => {
    const script = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}`, import.meta.url), 'utf8');
    const regra = async () => (await admin.query<{ def: string }>("SELECT pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint WHERE conname = 'sales_documents_taxes_on_top_check'")).rows[0]!.def;
    const down = script('down/20261228000330_r27_ajuste_de_centavo.sql');
    const antes = await regra();
    expect(antes).not.toContain('kind');
    await admin.query('BEGIN');
    await expect(admin.query(down)).rejects.toThrow('DZ23_R27_AJUSTE_DE_CENTAVO_DOWN_COM_DADOS');
    await admin.query('ROLLBACK');
    await admin.query('BEGIN');
    try {
      // Só nesta transação, desfeita no fim: documento já convertido não aceita troca de total.
      await admin.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
      await admin.query("UPDATE public.sales_documents SET total = total - taxes_on_top_cents::numeric * 0.01, taxes_on_top_cents = 0 WHERE taxes_on_top_cents < 0 AND kind <> 'venda'");
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      await admin.query(down);
      expect(await regra()).toContain('kind');
      await admin.query(script('20261228000330_r27_ajuste_de_centavo.sql'));
      expect(await regra()).toBe(antes);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
