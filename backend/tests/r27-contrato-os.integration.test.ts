import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { createSalePricePort, postgresFiscalOriginSources, postgresOriginDraftDependencies } from '../api/src/fiscal/origins/index.js';
import { PostgresPriceCompositionRepository } from '../api/src/fiscal/price-composition/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { postgresRecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { salesServiceChargePort } from '../api/src/recurring-contracts/contract-charges.js';
import { ContractsService, postgresContractLookups, postgresContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { createServiceOrderBillingService, salesServiceBillingPort } from '../api/src/service-orders/billing/index.js';
import { createPostgresServiceOrderExecution, createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { catalogRepository, fakePreviewContext, MATRIZ, officialCodeLookup, operationFor, profileFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { BillingLease } from '../api/src/recurring-contracts/billing.job.js';
import type { ContractsContext } from '../api/src/recurring-contracts/contracts.service.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R27-B6 (C3 e C5) no Postgres real (dz23_app, RLS forçado): a cobrança do contrato e a venda da ordem de serviço saem no valor da nota, com
 * a cobrança, a venda, as parcelas, o título e a composição gravados na mesma transação e aceitos pelas conferências do banco. As regras e
 * o perfil fiscal são SINTETICOS; o resto é o de produção. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const COMPOSITIONS = ['fiscal_price_compositions', 'fiscal_price_composition_lines'] as const;
const NFSE = '0c5a0000-0000-4000-8000-00000000b003';
const lease: BillingLease = { run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }) };

describeWithDatabase('R27-B6: contrato e ordem de serviço com o valor da nota no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let party = '';
  let servico = '';
  let sales: SalesService<DatabaseTransaction>;
  let contracts: ContractsService<DatabaseTransaction>;
  let receivables: ReturnType<typeof createLedgerReceivablesAdapter>;
  let hoje = '2026-12-20';
  const clock = { now: () => new Date(`${hoje}T15:00:00.000Z`) };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'r27b6c', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    for (const member of ['dono-1', 'tecnico-1']) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')", [randomUUID(), tenantId, A.companyId, member]);
    }
    party = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, taxpayer_indicator, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente SINTETICO', 'cnpj', '11444777000161', 'nao_contribuinte', 'dono-1', 'dono-1', 'dono-1')`, [party, tenantId, A.companyId]);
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
    const preview = new FiscalPreviewService({ context, resolver: resolverOf(rules, '2027-01-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
    receivables = createLedgerReceivablesAdapter(database, { now: () => clock.now() });
    sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables, commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: new NoopInventoryPort(),
      today: () => hoje,
      price: createSalePricePort<DatabaseTransaction>({
        sources: postgresFiscalOriginSources(database), drafts: { ...postgresOriginDraftDependencies(database, clock), operationRules: async () => [regra] }, preview, profiles: context,
        compositions: new PostgresPriceCompositionRepository(), read: (scope, work) => database.withTenantScope(scope, work), clock, gates: { ...productionReleaseGates, screen: () => ({ open: true }) },
      }),
    });
    contracts = new ContractsService<DatabaseTransaction>({
      store: postgresContractsStore(database), lookups: postgresContractLookups(database), indexProjection: { latestAccumulated12m: async () => null }, today: () => hoje, now: () => clock.now(),
      charges: salesServiceChargePort(sales, postgresSalesStore(database).repository),
    });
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
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const contexto = (): ContractsContext => ({ scope: A, actorId: 'dono-1', audit: async () => undefined, authorize: () => undefined });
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

  it('contrato sem imposto no preço: 1.500,00 em dezembro e 1.649,62 em janeiro, iguais na cobrança, venda, parcela, título e conta gravada', async () => {
    hoje = '2026-12-01';
    const novo = await contracts.create(contexto(), { idempotencyKey: `chave-${randomUUID()}`, partyId: party, items: [{ itemId: servico, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 150_000 }], priceTaxMode: 'sem',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-12-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0 } });
    await expect(contracts.activate(contexto(), novo.id)).rejects.toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', details: { competence: '2027-01', totalCents: 164_962 } });
    expect(await contracts.activate(contexto(), novo.id, { expectedTotalCents: 164_962 })).toMatchObject({ status: 'ativo', priceTaxMode: 'sem' });
    await rotina('2026-12-10');
    await rotina('2027-01-10');
    await rotina('2027-01-10');
    expect(await cobrancas(novo.id)).toEqual([
      { competencia: '2026-12', cobranca: 150_000, venda: 150_000, por_fora: 0, parcelas: 150_000, composicao: null, titulo: 150_000 },
      { competencia: '2027-01', cobranca: 164_962, venda: 164_962, por_fora: 14_962, parcelas: 164_962, composicao: 164_962, titulo: 164_962 },
    ]);
  });

  it('contrato com imposto no preço cobra os mesmos 1.500,00 em janeiro, e outra empresa não vê nem o contrato nem a conta', async () => {
    hoje = '2026-12-01';
    const novo = await contracts.create(contexto(), { idempotencyKey: `chave-${randomUUID()}`, partyId: party, items: [{ itemId: servico, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 150_000 }],
      billing: { frequency: 'mensal', dayOfMonth: 11, startDate: '2027-01-11', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0 } });
    expect(novo).not.toHaveProperty('priceTaxMode');
    await contracts.activate(contexto(), novo.id);
    await rotina('2027-01-11');
    expect(await cobrancas(novo.id)).toEqual([{ competencia: '2027-01', cobranca: 150_000, venda: 150_000, por_fora: 0, parcelas: 150_000, composicao: 150_000, titulo: 150_000 }]);
    expect(await contracts.get(B, novo.id)).toBeNull();
  });

  it('ordem de serviço: a prévia mostra 200,00 + 19,96, e a venda, o título e a conta gravada saem com 219,96; duas confirmações juntas dão uma venda', async () => {
    hoje = '2027-01-12';
    await database.withTenantScope(A, (tx) => postgresSalesStore(database).repository.saveSettings(tx, A, { priceTaxMode: 'sem' }, 'dono-1'));
    const ctx = () => serviceOrderContext(A, 'dono-1', { audits: [] });
    const now = () => clock.now();
    const module = createServiceOrderModule<DatabaseTransaction>({ backend: postgresServiceOrderBackend(database, { execution: createPostgresServiceOrderExecution({ now }) }), storage: new MemoryServiceOrderStorage(), clock });
    const billing = createServiceOrderBillingService<DatabaseTransaction>({ module, sales: salesServiceBillingPort<DatabaseTransaction>(sales), clock });
    await module.orders.updateSettings(ctx(), { acceptanceRequired: false });
    const { order } = await module.orders.open(ctx(), { customerPartyId: party, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO',
      items: [{ kind: 'servico', productId: servico, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 20_000 }] }, `chave-${randomUUID()}`);
    for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await module.orders.transition(ctx(), order.id, to);
    const previa = await billing.preview(ctx(), order.id);
    expect(previa).toMatchObject({ agreedCents: 20_000, taxesOnTopCents: 1_996, totalCents: 21_996, fiscalBlock: null });
    const [um, dois] = await Promise.all([1, 2].map(() => billing.bill(ctx(), order.id, { previewHash: previa.previewHash, idempotencyKey: `chave-${randomUUID()}` })));
    expect(dois!.sale.id).toBe(um!.sale.id);
    expect((await receivables.statusForSale(A, um!.sale.id)).map((row) => row.amountCents)).toEqual([21_996]);
    const conta = await admin.query("SELECT payable_cents::int AS total, sales_document_id::text AS venda FROM public.fiscal_price_compositions WHERE origin_kind = 'ordem_servico' AND origin_id = $1", [order.id]);
    expect(conta.rows).toEqual([{ total: 21_996, venda: um!.sale.id }]);
  });
});
