import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { createSalePricePort, postgresFiscalOriginSources, postgresOriginDraftDependencies } from '../api/src/fiscal/origins/index.js';
import { PostgresPriceCompositionRepository } from '../api/src/fiscal/price-composition/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { postgresBuyersToIdentify } from '../api/src/fiscal/alerts/buyers-to-identify.js';
import { WorkspaceTaskNotices, postgresAdjustmentLocks } from '../api/src/recurring-contracts/adjustment.service.js';
import { postgresRecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { salesServiceChargePort } from '../api/src/recurring-contracts/contract-charges.js';
import { ContractsService, postgresContractLookups, postgresContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import { answerHandCharge, postgresHandCharges } from '../api/src/recurring-contracts/hand-charge.js';
import { chooseWaitedDueDate } from '../api/src/recurring-contracts/waiting-charge.js';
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
  let hoje = '2027-02-20';
  /** A trava da nota de 2027, aberta menos onde o teste a fecha. */
  let travada = false;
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
    const preview = new FiscalPreviewService({ context, resolver: resolverOf(rules, '2027-12-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
    receivables = createLedgerReceivablesAdapter(database, { now: () => clock.now() });
    sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables, commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: new NoopInventoryPort(),
      today: () => hoje,
      price: createSalePricePort<DatabaseTransaction>({
        sources: postgresFiscalOriginSources(database), drafts: { ...postgresOriginDraftDependencies(database, clock), operationRules: async () => [regra] }, preview, profiles: context,
        compositions: new PostgresPriceCompositionRepository(), read: (scope, work) => database.withTenantScope(scope, work), clock, gates: { ...productionReleaseGates, screen: (input) => (travada ? productionReleaseGates.screen(input) : { open: true }) },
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
      for (const table of ['recurring_billing_runs', 'sales_contract_hand_charges', 'sales_contract_held_months', 'sales_contract_billings', 'sales_contract_adjustments', 'sales_contract_items', 'sales_contracts', 'workspace_records']) {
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

  it('contrato sem imposto no preço: 1.500,00 em fevereiro e 1.649,62 em março, iguais na cobrança, venda, parcela, título e conta gravada', async () => {
    hoje = '2027-02-01';
    const novo = await contracts.create(contexto(), { idempotencyKey: `chave-${randomUUID()}`, partyId: party, items: [{ itemId: servico, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 150_000 }], priceTaxMode: 'sem',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0 } });
    await expect(contracts.activate(contexto(), novo.id)).rejects.toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', details: { competence: '2027-03', totalCents: 164_962 } });
    expect(await contracts.activate(contexto(), novo.id, { expectedTotalCents: 164_962 })).toMatchObject({ status: 'ativo', priceTaxMode: 'sem' });
    await rotina('2027-02-10');
    await rotina('2027-03-10');
    await rotina('2027-03-10');
    expect(await cobrancas(novo.id)).toEqual([
      { competencia: '2027-02', cobranca: 150_000, venda: 150_000, por_fora: 0, parcelas: 150_000, composicao: null, titulo: 150_000 },
      { competencia: '2027-03', cobranca: 164_962, venda: 164_962, por_fora: 14_962, parcelas: 164_962, composicao: 164_962, titulo: 164_962 },
    ]);
    await admin.query("UPDATE public.sales_contracts SET status = 'suspenso' WHERE id = $1", [novo.id]);
  });

  it('cliente que ninguém identificou: fevereiro cobra, março e abril ficam à vista numa tarefa só; respondido, saem os dois, cada um na sua competência, uma vez', async () => {
    const responder = (tipo: string | null) => admin.query('UPDATE public.parties SET buyer_type = $2 WHERE id = $1', [party, tipo]);
    const passar = async (dia: string) => {
      hoje = dia;
      const job = postgresRecurringBillingJob({ database, sales, audit: async () => undefined, indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }), companies: { list: async () => [A] }, lease });
      return (await job.run({ now: clock.now() })).companies[0]!;
    };
    hoje = '2027-02-01';
    const novo = await contracts.create(contexto(), { idempotencyKey: `chave-${randomUUID()}`, partyId: party, items: [{ itemId: servico, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 90_000 }],
      billing: { frequency: 'mensal', dayOfMonth: 5, startDate: '2027-02-05', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0 } });
    await contracts.activate(contexto(), novo.id);
    const tarefas = async () => (await admin.query("SELECT data::text AS dados FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data::text LIKE '%' || $2 || '%'", [tenantId, novo.id])).rows as Array<{ dados: string }>;
    await responder(null);
    try {
      expect((await passar('2027-02-05')).errors).toEqual([]);
      for (const dia of ['2027-03-05', '2027-03-05', '2027-04-05']) {
        expect((await passar(dia)).errors).toEqual([expect.objectContaining({ contractId: novo.id, competence: '2027-03', code: 'PUBLIC_BUYER_UNCONFIRMED' })]);
      }
      expect((await cobrancas(novo.id)).map((row) => row.competencia)).toEqual(['2027-02']);
      // Fevereiro foi cobrado e só a nota espera; março em diante espera a resposta, numa tarefa só.
      expect((await tarefas()).map(({ dados }) => { const { kind, competence } = JSON.parse(dados) as Record<string, string>; return [kind, competence, /tipo de comprador/u.test(dados)]; }).sort())
        .toEqual([['cobranca_falhou', '2027-03', true], ['nota_travada', '2027-02', true]]);
    } finally {
      await responder('particular');
    }
    expect((await passar('2027-04-06')).errors).toEqual([]);
    expect((await passar('2027-04-06')).errors).toEqual([]);
    expect((await cobrancas(novo.id)).map((row) => [row.competencia, row.cobranca, row.venda, row.composicao, row.titulo])).toEqual([
      ['2027-02', 90_000, 90_000, null, 90_000], ['2027-03', 90_000, 90_000, 90_000, 90_000], ['2027-04', 90_000, 90_000, 90_000, 90_000],
    ]);
    await admin.query("UPDATE public.sales_contracts SET status = 'suspenso' WHERE id = $1", [novo.id]);
  });

  it.each([
    ['1 dia depois do vencimento', '2027-03-21', null, [['2027-03', '2027-03-26']]],
    ['40 dias depois, com março e abril esperando', '2027-05-01', null, [['2027-03', '2027-05-06'], ['2027-04', '2027-05-06']]],
    ['40 dias depois, com o vencimento escolhido antes da resposta', '2027-05-01', '2027-05-20', [['2027-03', '2027-05-20'], ['2027-04', '2027-05-20']]],
  ] as const)('R-R27-B6-06, resposta %s: a cobrança, a parcela e o título não nascem vencidos, e a competência é a original', async (_caso, dia, escolhido, esperado) => {
    const responder = (tipo: string | null) => admin.query('UPDATE public.parties SET buyer_type = $2 WHERE id = $1', [party, tipo]);
    const job = postgresRecurringBillingJob({ database, sales, audit: async () => undefined, indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }), companies: { list: async () => [A] }, lease });
    const passar = async (data: string) => { hoje = data; return (await job.run({ now: clock.now() })).companies[0]!; };
    const naoUsado = { headOffice: async () => null, profileAt: async () => { throw new Error('não usado'); } };
    const parada = async (scope: EstoqueScope) => (await postgresBuyersToIdentify(database, naoUsado, clock).open(scope)).flatMap((item) => item.waiting ?? []);
    hoje = '2027-02-20';
    const novo = await contracts.create(contexto(), { idempotencyKey: `chave-${randomUUID()}`, partyId: party, items: [{ itemId: servico, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 90_000 }],
      billing: { frequency: 'mensal', dayOfMonth: 20, startDate: '2027-03-20', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5 } });
    await contracts.activate(contexto(), novo.id);
    const tarefa = async () => (await admin.query("SELECT data->>'description' AS texto, updated_by AS por FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data->>'contractId' = $2", [tenantId, novo.id])).rows as Array<{ texto: string; por: string }>;
    await responder(null);
    try {
      expect((await passar('2027-03-15')).errors).toEqual([expect.objectContaining({ contractId: novo.id, code: 'PUBLIC_BUYER_UNCONFIRMED' })]);
      expect((await tarefa())[0]!.texto).toContain('Respondendo hoje (15/03/2027), a cobrança sairá com vencimento em 20/03/2027');
      await passar(dia);
      expect(await parada(A)).toEqual([{ contractId: novo.id, contractNumber: novo.number, competence: '2027-03', dueDate: '2027-03-20', termDays: 5, chosen: null }]);
      expect(await parada(B)).toEqual([]);
      if (escolhido) {
        const escolher = (scope: EstoqueScope) => chooseWaitedDueDate({ store: postgresContractsStore(database), notices: new WorkspaceTaskNotices(), now: () => clock.now() }, { ...contexto(), scope }, novo.id, { competence: '2027-03', dueDate: escolhido });
        await expect(escolher(B)).rejects.toMatchObject({ code: 'CONTRACT_NOT_FOUND' });
        expect(await escolher(A)).toMatchObject({ dueDate: escolhido });
        expect((await parada(A))[0]!.chosen).toBe(escolhido);
        expect(await tarefa()).toEqual([{ texto: expect.stringContaining('a data escolhida'), por: 'dono-1' }]);
      }
    } finally {
      await responder('particular');
    }
    expect((await passar(dia)).errors).toEqual([]);
    expect((await passar(dia)).errors).toEqual([]);
    const { rows } = await admin.query(`SELECT b.competence AS mes, b.due_date::text AS cobranca, i.due_date::text AS parcela, t.due_date::text AS titulo, f.competence_date::text AS competencia
        FROM public.sales_contract_billings b JOIN public.sales_document_installments i ON i.document_id = b.sales_document_id
        JOIN public.fin_documents f ON f.tenant_id = b.tenant_id AND f.idempotency_key = 'venda:' || b.sales_document_id::text JOIN public.fin_installments t ON t.document_id = f.id
       WHERE b.contract_id = $1 ORDER BY b.competence`, [novo.id]);
    expect(rows.map((row: Record<string, string>) => [row.mes, row.cobranca, row.parcela, row.titulo])).toEqual(esperado.map(([mes, data]) => [mes, data, data, data]));
    expect(await parada(A)).toEqual([]);
    expect((await tarefa())[0]!.texto).toContain(`Resolvido: a cobrança saiu em ${dia.split('-').reverse().join('/')}, com vencimento em ${esperado[0][1].split('-').reverse().join('/')}.`);
    expect((await contracts.get(A, novo.id))!.nextBillingDate).toBe(esperado.length === 1 ? '2027-04-20' : '2027-05-20');
    await admin.query("UPDATE public.sales_contracts SET status = 'suspenso' WHERE id = $1", [novo.id]);
  });

  it('espera do próprio DZ23: a tarefa fecha com a ligação para a venda; cobrança à mão do mesmo valor vira pergunta, e a resposta vale por um mês de um contrato até ser cancelada', async () => {
    const job = postgresRecurringBillingJob({ database, sales, audit: async () => undefined, indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }), companies: { list: async () => [A] }, lease });
    const passar = async (dia: string) => { hoje = dia; return (await job.run({ now: clock.now() })).companies[0]!; };
    const preco = { venda: 70_000, igual: 70_000, titulo: 80_000, outra: 90_000, nenhuma: 60_000 };
    const contratos: Record<string, { id: string; number: number }> = {};
    hoje = '2027-02-20';
    for (const [nome, unitPriceCents] of Object.entries(preco)) {
      const novo = await contracts.create(contexto(), { idempotencyKey: `chave-${randomUUID()}`, partyId: party, items: [{ itemId: servico, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents }], priceTaxMode: 'sem',
        billing: { frequency: 'mensal', dayOfMonth: 20, startDate: '2027-03-20', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5 } });
      const total = await contracts.activate(contexto(), novo.id).then(() => unitPriceCents, (error: { details: { totalCents: number } }) => error.details.totalCents);
      if (total !== unitPriceCents) await contracts.activate(contexto(), novo.id, { expectedTotalCents: total });
      contratos[nome] = novo;
    }
    const aMao = async (kind: 'venda' | 'titulo', cents: number): Promise<string> => {
      if (kind === 'venda') {
        return (await sales.create({ scope: A, actorId: 'dono-1', canApprove: true, audit: async () => undefined, authorize: () => undefined },
          { kind: 'venda', idempotencyKey: `mao-${randomUUID()}`, partyId: party, issueDate: '2027-02-28', items: [{ itemId: servico, quantity: '1', unitPriceCents: cents }] })).id;
      }
      const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
      return (await database.withTenantScope(A, (tx) => ledger.createDocument(tx, { actorId: 'dono-1', access: 'system', via: 'api' }, A, { direction: 'receber', description: 'Mensalidade SINTETICO', competenceDate: '2027-03-20', origin: 'manual', partyId: party,
        ownerId: 'dono-1', allocations: [{ categoryId: defaultCategoryId(A, 'servicos'), amountCents: cents }], installments: [{ dueDate: '2027-04-10', amountCents: cents }], idempotencyKey: `mao-${randomUUID()}` }))).document.id;
    };
    // Feita antes da falha: não é a cobrança deste mês.
    await aMao('venda', preco.nenhuma);
    travada = true;
    try {
      expect((await passar('2027-03-15')).errors).toHaveLength(5);
    } finally {
      travada = false;
    }
    const feitas = { venda: await aMao('venda', preco.venda), titulo: await aMao('titulo', preco.titulo), outra: await aMao('venda', preco.outra + 1) };
    const semResposta = ['igual', 'titulo', 'venda'].map((nome) => contratos[nome]!.id).sort();
    for (const vez of [1, 2]) {
      const { errors, failures } = await passar('2027-04-01');
      expect([vez, failures, errors.map(({ contractId, code }) => `${contractId} ${code}`).sort()]).toEqual([vez, 0, semResposta.map((id) => `${id} HAND_CHARGE_UNANSWERED`)]);
    }
    const trilha: string[] = [];
    const responder = (scope: EstoqueScope, nome: string, kind: 'venda' | 'titulo', thisMonth: boolean) => answerHandCharge({ store: postgresContractsStore(database), locks: postgresAdjustmentLocks, notices: new WorkspaceTaskNotices(), handCharges: postgresHandCharges, now: () => clock.now() },
      { ...contexto(), scope, audit: async (event) => { trilha.push(event.action); } }, contratos[nome]!.id, { competence: '2027-03', charge: { kind, id: feitas[kind] }, thisMonth });
    const situacao = async (nome: string) => {
      const { id } = contratos[nome]!;
      const [tarefa] = (await admin.query<{ dados: { status: string; description: string; charge: { kind: string; id: string }; question?: { id: string } } }>("SELECT data AS dados FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data->>'contractId' = $2", [tenantId, id])).rows;
      const { rows } = await admin.query('SELECT competence, due_date::text AS vence, sales_document_id::text AS venda FROM public.sales_contract_billings WHERE contract_id = $1', [id]);
      return { tarefa: tarefa!.dados, rows, proxima: (await contracts.get(A, id))!.nextBillingDate };
    };
    for (const nome of ['venda', 'igual', 'titulo'] as const) {
      const kind = nome === 'titulo' ? 'titulo' : 'venda';
      expect(await situacao(nome), nome).toMatchObject({ rows: [], proxima: '2027-04-20', tarefa: { status: 'open', question: { kind, id: feitas[kind], amountCents: preco[nome] }, description: expect.stringContaining('É a cobrança deste mês?') } });
    }
    // Com mês esperando resposta, a empresa entra na lista da rotina mesmo sem contrato a vencer.
    const aCobrar = async (ate: string) => (await admin.query('SELECT company_id FROM dz23_private.recurring_billing_due_companies($1) WHERE tenant_id = $2', [ate, tenantId])).rows;
    expect(await aCobrar('2027-01-01')).toEqual([{ company_id: A.companyId }]);
    await expect(responder(B, 'venda', 'venda', true)).rejects.toMatchObject({ code: 'CONTRACT_NOT_FOUND' });
    expect(await responder(A, 'venda', 'venda', true)).toMatchObject({ nextBillingDate: '2027-04-20' });
    await expect(responder(A, 'igual', 'venda', true)).rejects.toMatchObject({ code: 'CONTRACT_HAND_CHARGE_UNAVAILABLE' });
    await responder(A, 'igual', 'venda', false);
    await responder(A, 'titulo', 'titulo', true);
    expect(trilha).toEqual(['contract.billing.by_hand', 'contract.billing.hand_charge_refused', 'contract.billing.by_hand']);
    expect((await passar('2027-04-01')).errors).toEqual([]);
    for (const kind of ['venda', 'titulo'] as const) {
      expect(await situacao(kind), kind).toMatchObject({ rows: [], proxima: '2027-04-20', tarefa: { status: 'completed', charge: { kind, id: feitas[kind] }, description: expect.stringMatching(/Resolvido: .* à mão,? vale como a cobrança de março/u) } });
    }
    for (const nome of ['igual', 'outra', 'nenhuma']) {
      const { tarefa, rows, proxima } = await situacao(nome);
      expect({ rows, proxima }, nome).toEqual({ rows: [{ competence: '2027-03', vence: '2027-04-06', venda: tarefa.charge.id }], proxima: '2027-04-20' });
      expect(tarefa).toMatchObject({ status: 'completed', charge: { kind: 'venda' }, description: expect.stringMatching(/não foi gerada porque.*Resolvido: a cobrança saiu em 01\/04\/2027, com vencimento em 06\/04\/2027\.$/su) });
      expect(tarefa.description).not.toContain('Você não precisa cobrar por fora');
    }
    // Canceladas a venda e a conta: a empresa entra na lista da rotina mesmo sem contrato a vencer, e março é cobrado, uma vez.
    expect(await aCobrar('2027-01-01')).toEqual([]);
    await sales.cancel({ scope: A, actorId: 'dono-1', canApprove: true, audit: async () => undefined, authorize: () => undefined }, feitas.venda, { reason: 'Engano SINTETICO' });
    await database.withTenantScope(A, async (tx) => {
      const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
      const parcelas = (await tx.execute(sql`SELECT id::text AS id FROM public.fin_installments WHERE document_id = ${feitas.titulo}::uuid`)).rows as Array<{ id: string }>;
      await ledger.cancelInstallments(tx, { actorId: 'dono-1', access: 'system', via: 'api' }, A, { installmentIds: parcelas.map(({ id }) => id), reason: 'Engano SINTETICO' });
    });
    expect(await aCobrar('2027-01-01')).toEqual([{ company_id: A.companyId }]);
    travada = true;
    try {
      await passar('2027-04-05');
      for (const nome of ['venda', 'titulo']) {
        expect(await situacao(nome), nome).toMatchObject({ rows: [], proxima: '2027-03-20', tarefa: { status: 'open', description: expect.stringMatching(/foi cancelada, e março\/2027 voltou a ficar em aberto/u) } });
      }
    } finally {
      travada = false;
    }
    expect((await passar('2027-04-06')).errors).toEqual([]);
    expect((await passar('2027-04-06')).errors).toEqual([]);
    for (const nome of ['venda', 'titulo']) expect(await situacao(nome), nome).toMatchObject({ rows: [{ competence: '2027-03', vence: '2027-04-11' }], proxima: '2027-04-20', tarefa: { status: 'completed' } });
    expect(await aCobrar('2027-01-01')).toEqual([]);
    await admin.query("UPDATE public.sales_contracts SET status = 'suspenso' WHERE id = ANY ($1)", [Object.values(contratos).map(({ id }) => id)]);
  });

  it('o mês em dúvida espera sozinho: abril e maio saem uma vez cada, a tarefa do mês é repetida, duas respostas juntas dão uma, e a resposta junto com a rotina não cobra duas vezes', async () => {
    const job = () => postgresRecurringBillingJob({ database, sales, audit: async () => undefined, indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }), companies: { list: async () => [A] }, lease });
    const passar = async (dia: string) => { hoje = dia; return (await job().run({ now: clock.now() })).companies[0]!; };
    const preco = { cobrado: 51_000, outraCoisa: 52_000 };
    const ids: Record<string, string> = {};
    const vendas: Record<string, string> = {};
    hoje = '2027-02-20';
    for (const [nome, unitPriceCents] of Object.entries(preco)) {
      const { id } = await contracts.create(contexto(), { idempotencyKey: `chave-${randomUUID()}`, partyId: party, items: [{ itemId: servico, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents }], priceTaxMode: 'sem',
        billing: { frequency: 'mensal', dayOfMonth: 20, startDate: '2027-03-20', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5 } });
      await contracts.activate(contexto(), id).catch((error: { details: { totalCents: number } }) => contracts.activate(contexto(), id, { expectedTotalCents: error.details.totalCents }));
      ids[nome] = id;
    }
    travada = true;
    try {
      expect((await passar('2027-03-15')).errors).toHaveLength(2);
    } finally {
      travada = false;
    }
    for (const [nome, unitPriceCents] of Object.entries(preco)) {
      vendas[nome] = (await sales.create({ scope: A, actorId: 'dono-1', canApprove: true, audit: async () => undefined, authorize: () => undefined },
        { kind: 'venda', idempotencyKey: `mao-${randomUUID()}`, partyId: party, issueDate: '2027-03-16', items: [{ itemId: servico, quantity: '1', unitPriceCents }] })).id;
    }
    for (const dia of ['2027-03-16', '2027-04-15', '2027-04-15', '2027-05-15']) {
      expect((await passar(dia)).errors.map(({ contractId, competence, code }) => `${contractId} ${competence} ${code}`).sort(), dia).toEqual(Object.values(ids).map((id) => `${id} 2027-03 HAND_CHARGE_UNANSWERED`).sort());
    }
    const meses = async (nome: string) => (await admin.query<{ mes: string }>('SELECT competence AS mes FROM public.sales_contract_billings WHERE contract_id = $1 ORDER BY competence', [ids[nome]])).rows.map(({ mes }) => mes);
    const tarefas = async (nome: string) => (await admin.query<{ status: string }>("SELECT data->>'status' AS status FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data->>'contractId' = $2 AND data->>'competence' = '2027-03' AND data->>'kind' = 'cobranca_falhou'", [tenantId, ids[nome]])).rows.map(({ status }) => status);
    const parados = (scope: EstoqueScope) => database.withTenantScope(scope, (tx) => postgresHandCharges.held(tx, scope));
    for (const nome of Object.keys(ids)) {
      expect(await meses(nome), nome).toEqual(['2027-04', '2027-05']);
      expect(await tarefas(nome), nome).toEqual(['open', 'open', 'open']);
    }
    expect((await parados(A)).map(({ contractId, competence, dueDate, heldOn }) => [contractId, competence, dueDate, heldOn]).sort()).toEqual(Object.values(ids).map((id) => [id, '2027-03', '2027-03-20', '2027-03-16']).sort());
    expect(await parados(B)).toEqual([]);

    const responder = (nome: string, thisMonth: boolean) => answerHandCharge({ store: postgresContractsStore(database), locks: postgresAdjustmentLocks, notices: new WorkspaceTaskNotices(), handCharges: postgresHandCharges, now: () => clock.now() },
      contexto(), ids[nome]!, { competence: '2027-03', charge: { kind: 'venda', id: vendas[nome]! }, thisMonth });
    const duas = await Promise.allSettled([responder('cobrado', true), responder('cobrado', true)]);
    expect(duas.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    await Promise.all([responder('outraCoisa', false), job().run({ now: clock.now() })]);
    expect((await passar('2027-05-16')).errors).toEqual([]);
    expect((await passar('2027-05-16')).errors).toEqual([]);
    expect(await meses('cobrado')).toEqual(['2027-04', '2027-05']);
    expect(await meses('outraCoisa')).toEqual(['2027-03', '2027-04', '2027-05']);
    for (const nome of Object.keys(ids)) {
      expect(new Set(await tarefas(nome)), nome).toEqual(new Set(['completed']));
      expect((await contracts.get(A, ids[nome]!))!, nome).toMatchObject({ nextBillingDate: '2027-06-20', billingsGenerated: 3 });
    }
    expect(await parados(A)).toEqual([]);
    await admin.query("UPDATE public.sales_contracts SET status = 'suspenso' WHERE id = ANY ($1)", [Object.values(ids)]);
  });

  it('contrato com imposto no preço cobra os mesmos 1.500,00 em março, e outra empresa não vê nem o contrato nem a conta', async () => {
    hoje = '2027-02-01';
    const novo = await contracts.create(contexto(), { idempotencyKey: `chave-${randomUUID()}`, partyId: party, items: [{ itemId: servico, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 150_000 }],
      billing: { frequency: 'mensal', dayOfMonth: 11, startDate: '2027-03-11', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0 } });
    expect(novo).not.toHaveProperty('priceTaxMode');
    await contracts.activate(contexto(), novo.id);
    await rotina('2027-03-11');
    expect(await cobrancas(novo.id)).toEqual([{ competencia: '2027-03', cobranca: 150_000, venda: 150_000, por_fora: 0, parcelas: 150_000, composicao: 150_000, titulo: 150_000 }]);
    expect(await contracts.get(B, novo.id)).toBeNull();
  });

  it('ordem de serviço: a prévia mostra 200,00 + 19,96, e a venda, o título e a conta gravada saem com 219,96; duas confirmações juntas dão uma venda', async () => {
    hoje = '2027-03-12';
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
