import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { createAppointmentService, postgresAppointmentBackend } from '../api/src/appointments/index.js';
import { AuditTrailService, DrizzleAuditTrailQueryRepository, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { DrizzleFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { PostgresFiscalDocumentRepository, toFiscalDocumentView } from '../api/src/fiscal/issuance/index.js';
import { postgresReceivedPayableBackend } from '../api/src/fiscal/received/payable-suggestion.repository.js';
import { ReceivedPayableService } from '../api/src/fiscal/received/payable-suggestion.service.js';
import { PostgresFiscalReceivedRepository, toReceivedView } from '../api/src/fiscal/received/received.repository.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/index.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { postgresReconciliationApiBackend, registerBankingReconciliationRoutes } from '../api/src/plugins/banking-reconciliation.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { DrizzlePrivacySubjectsStore, PrivacySubjectsService } from '../api/src/privacy/subject-requests/index.js';
import { postgresRecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { ContractsService, postgresContractLookups, postgresContractsStore, postgresIndexProjection } from '../api/src/recurring-contracts/contracts.service.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { assinaturaEmDia } from './helpers/generation-gate.js';
import { adminCompanyScope } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FiscalDocumentRow } from '../api/src/fiscal/issuance/index.js';
import type { ContractsContext } from '../api/src/recurring-contracts/contracts.service.js';
import '../api/src/plugins/auth.js';

/*
 * FUSO-3 (P-F6-06 e P-F6-01) no Postgres REAL, como dz23_app com RLS: contratos recorrentes, conciliação sem extrato, filtro da
 * trilha, LGPD, competência da nota recebida sem emissão e o que está gravado na agenda.
 *
 * A mesma história em quatro empresas: `antes` = 23h30 de 09/12 e `depois` = 00h30 de 10/12 no relógio da EMPRESA. São Paulo é o
 * controle: os valores são os de sempre. O relógio é injetado em cada serviço. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const ONTEM = '2026-12-09';
const HOJE = '2026-12-10';
const ZONES = [
  { zone: 'America/Noronha', antes: '2026-12-10T01:30:00.000Z', depois: '2026-12-10T02:30:00.000Z', viradaAntes: '2027-01-01T01:30:00.000Z', viradaDepois: '2027-01-01T02:30:00.000Z', hora: '10:00' },
  { zone: 'America/Sao_Paulo', antes: '2026-12-10T02:30:00.000Z', depois: '2026-12-10T03:30:00.000Z', viradaAntes: '2027-01-01T02:30:00.000Z', viradaDepois: '2027-01-01T03:30:00.000Z', hora: '09:00' },
  { zone: 'America/Manaus', antes: '2026-12-10T03:30:00.000Z', depois: '2026-12-10T04:30:00.000Z', viradaAntes: '2027-01-01T03:30:00.000Z', viradaDepois: '2027-01-01T04:30:00.000Z', hora: '08:00' },
  { zone: 'America/Rio_Branco', antes: '2026-12-10T04:30:00.000Z', depois: '2026-12-10T05:30:00.000Z', viradaAntes: '2027-01-01T04:30:00.000Z', viradaDepois: '2027-01-01T05:30:00.000Z', hora: '07:00' },
] as const;
const OWNER = 'dono-1';
type Scope = { tenantId: string; companyId: string };

describeWithDatabase('FUSO-3: o dia de negócio da empresa no que faltava do servidor (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const tenantId = randomUUID();
  const scopes = new Map<string, Scope>(ZONES.map(({ zone }) => [zone, { tenantId, companyId: randomUUID() }]));
  const apps: FastifyInstance[] = [];
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    await createLedgerTestCompanies(admin, tenantId, [...scopes.values()].map((scope) => scope.companyId), 'fuso3');
    for (const [zone, scope] of scopes) await admin.query('UPDATE public.companies SET timezone = $3 WHERE tenant_id = $1 AND id::text = $2', [tenantId, scope.companyId, zone]);
  }, 60_000);

  afterEach(() => { vi.useRealTimers(); });

  afterAll(async () => {
    while (apps.length) await apps.pop()!.close();
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  describe.each(ZONES)('$zone', ({ zone, antes, depois, viradaAntes, viradaDepois, hora }) => {
    const scope = scopes.get(zone)!;
    const party = randomUUID();
    const item = randomUUID();
    let establishment = '';
    let contractNumber = 0;
    const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);

    beforeAll(async () => {
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente SINTETICO', $4, $4, $4)`, [party, tenantId, scope.companyId, OWNER]);
      await admin.query("INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Assinatura SINTETICO', $4, 100.00, $5)",
        [item, tenantId, scope.companyId, `SKU-${item}`, OWNER]);
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')", [randomUUID(), tenantId, scope.companyId, OWNER]);
      establishment = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
        VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', $3, 'teste:fuso3') RETURNING id::text AS id`, [tenantId, scope.companyId, zone])).rows[0]!.id;
    });

    /** Contrato mensal no dia `day`, vencendo em `next`. */
    async function contract(status: 'ativo' | 'suspenso', day: number, next: string): Promise<string> {
      await adminCompanyScope(admin, scope);
      await admin.query("UPDATE public.sales_contracts SET status = 'encerrado', next_billing_date = NULL WHERE tenant_id = $1 AND company_id = $2 AND status IN ('ativo', 'suspenso')", [tenantId, scope.companyId]);
      contractNumber += 1;
      const id = randomUUID();
      await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode, payment_method, generate_days_before,
          billings_generated, next_billing_date, activated_at, suspended_at, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, $4, $5, $6, 'mensal', $7, '2026-11-01', 'sem_fim', 'pix', 0, 0, $8, now(), CASE WHEN $6 = 'suspenso' THEN now() END, $9, $9, $9)`,
      [id, tenantId, scope.companyId, contractNumber, party, status, day, next, OWNER]);
      await admin.query(`INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
        VALUES ($1, $2, $3, 1, $4, 'Assinatura SINTETICO', 1, 100.00)`, [tenantId, scope.companyId, id, item]);
      return id;
    }

    const billingJob = () => postgresRecurringBillingJob({
      database, generation: assinaturaEmDia, audit: async () => undefined, indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }), companies: { list: async () => [scope] },
      lease: { run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }) },
      sales: new SalesService<DatabaseTransaction>({ store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database),
        commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: new NoopInventoryPort<DatabaseTransaction>() }),
    });
    /** O serviço como a rota monta (relógio padrão): só o `Date` é trocado. */
    const contracts = (now: string) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      return new ContractsService({ store: postgresContractsStore(database), lookups: postgresContractLookups(database), indexProjection: postgresIndexProjection(database) });
    };
    const contractCtx: ContractsContext = { scope, actorId: OWNER, audit: async () => undefined, authorize: () => undefined };

    it('contrato que vence em 10/12: às 23h30 de 09/12 ainda não gera; às 00h30 gera a venda com emissão e execução em 10/12', async () => {
      const id = await contract('ativo', 10, HOJE);
      const early = await billingJob().run({ now: new Date(antes) });
      expect(early.companies[0]).toMatchObject({ generated: 0, failures: 0 });
      const due = await billingJob().run({ now: new Date(depois) });
      expect(due.companies[0]).toMatchObject({ generated: 1, failures: 0 });
      await adminCompanyScope(admin, scope);
      const sale = await admin.query('SELECT issue_date::text AS emissao FROM public.sales_documents WHERE tenant_id = $1 AND contract_id = $2', [tenantId, id]);
      expect(sale.rows).toEqual([{ emissao: HOJE }]);
      const runs = await admin.query('SELECT run_date::text AS dia FROM public.recurring_billing_runs WHERE tenant_id = $1 AND company_id = $2 ORDER BY created_at', [tenantId, scope.companyId]);
      expect(runs.rows).toEqual([{ dia: ONTEM }, { dia: HOJE }]);
    }, 60_000);

    it('retomar e encerrar contrato: o "hoje" é o da empresa', async () => {
      const first = await contract('suspenso', 9, ONTEM);
      expect((await contracts(antes).resume(contractCtx, first)).nextBillingDate).toBe(ONTEM);
      const second = await contract('suspenso', 9, ONTEM);
      expect((await contracts(depois).resume(contractCtx, second)).nextBillingDate).toBe('2027-01-09');
      const third = await contract('ativo', 10, HOJE);
      expect((await contracts(antes).end(contractCtx, third, { date: HOJE })).status).toBe('ativo');
      const fourth = await contract('ativo', 10, HOJE);
      expect((await contracts(depois).end(contractCtx, fourth, { date: HOJE })).status).toBe('encerrado');
    }, 60_000);

    async function httpApp(now: () => Date): Promise<FastifyInstance> {
      const access = new InMemoryAccessRepository();
      const presets = access.seedPresets(scope);
      access.addMember(scope, { userId: OWNER, companyRole: 'company_owner', tenantRole: 'operator', accessProfileId: presets.dono });
      const app = Fastify();
      apps.push(app);
      for (const name of ['actor', 'membershipContext', 'authContext']) app.decorateRequest(name, undefined);
      app.decorateRequest('authenticated', false);
      app.decorate('access', new AccessService(access));
      app.decorate('config', ConfigService.fromEnv(validEnv()));
      app.decorate('database', database);
      app.addHook('onRequest', async (request) => {
        request.authenticated = true;
        request.actor = { id: OWNER, role: 'operator', tenantId, companyId: scope.companyId, companyIds: [scope.companyId] } as FastifyRequest['actor'];
        request.membershipContext = {
          actorId: OWNER, tenantId, companyId: scope.companyId, tenantMembership: { tenantId, actorId: OWNER, role: 'operator', status: 'active' },
          companyMembership: { tenantId, companyId: scope.companyId, actorId: OWNER, role: 'company_owner', status: 'active' },
          tenantRole: 'operator', companyRole: 'company_owner', status: 'active', allowedCompanyIds: [scope.companyId], allowedBusinessUnitIds: [], roles: ['company_owner'],
        } as unknown as FastifyRequest['membershipContext'];
      });
      await registerErrorHandlerPlugin(app);
      const repository = new DrizzleAuditTrailRepository(database);
      await registerAuditTrailRoutes(app, ConfigService.fromEnv(validEnv()), {
        auditTrail: new AuditTrailService({ repository, nodeEnv: 'test' }), repository, queryRepository: new DrizzleAuditTrailQueryRepository(database), now,
      });
      await registerBankingReconciliationRoutes(app, { backend: postgresReconciliationApiBackend(database), now });
      await app.ready();
      return app;
    }

    it('conciliação de conta sem extrato: o saldo de "hoje" é o do dia da empresa', async () => {
      const setup = new DrizzleFinanceSetupRepository();
      const account = await inTx((tx) => setup.saveBankAccount(tx, scope, { name: 'Banco SINTETICO', kind: 'corrente', openingDate: HOJE, openingBalanceCents: 12_300 }, OWNER));
      const summary = async (now: string) => {
        const response = await (await httpApp(() => new Date(now))).inject({ method: 'GET', url: `/api/finance/reconciliation/summary?bankAccountId=${account.id}` });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().data as { ledgerBalanceOn: string; ledgerBalanceCents: number };
      };
      expect((await summary(antes)).ledgerBalanceOn).toBe(ONTEM);
      expect(await summary(depois)).toMatchObject({ ledgerBalanceOn: HOJE, ledgerBalanceCents: 12_300 });
    }, 60_000);

    it('trilha: o filtro de um dia, o nome do arquivo e o resumo da exportação valem no dia da empresa', async () => {
      const record = async (instant: string, summary: string) => {
        await adminCompanyScope(admin, scope);
        await admin.query(`INSERT INTO public.audit_trail (tenant_id, company_id, occurred_at, actor_id, actor_kind, action, resource, record_id, summary)
          VALUES ($1, $2, $3, $4, 'user', 'record.update', 'customers', 'fuso3', $5)`, [tenantId, scope.companyId, instant, OWNER, summary]);
      };
      await record(antes, 'evento das 23h30 SINTETICO');
      await record(depois, 'evento da 00h30 SINTETICO');
      const app = await httpApp(() => new Date('2026-12-20T15:00:00.000Z'));
      const day = async (date: string) => {
        const response = await app.inject({ method: 'GET', url: `/api/audit?from=${date}&to=${date}&recordId=fuso3` });
        expect(response.statusCode, response.body).toBe(200);
        return (response.json().data.items as Array<{ summary: string }>).map((row) => row.summary);
      };
      expect(await day(ONTEM)).toEqual(['evento das 23h30 SINTETICO']);
      expect(await day(HOJE)).toEqual(['evento da 00h30 SINTETICO']);
      const csv = await app.inject({ method: 'GET', url: `/api/audit/export.csv?from=${ONTEM}&to=${ONTEM}&recordId=fuso3` });
      expect(csv.headers['content-disposition']).toContain('auditoria-2026-12-09-a-2026-12-09.csv');
      expect(csv.body).toContain('evento das 23h30');
      expect(csv.body).not.toContain('evento da 00h30');
      await adminCompanyScope(admin, scope);
      const exported = await admin.query("SELECT summary FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action = 'audit.export'", [tenantId, scope.companyId]);
      expect(exported.rows).toEqual([{ summary: 'Exportou a auditoria de 09/12/2026 a 09/12/2026' }]);
    }, 60_000);

    it('LGPD: o ano do protocolo e o dia da autorização do Pix Automático são os da empresa', async () => {
      const store = new DrizzlePrivacySubjectsStore(database);
      const open = async (now: string) => (await new PrivacySubjectsService(store, () => new Date(now)).open(
        { scope, actorId: OWNER, audit: async () => undefined, authorizeParty: () => undefined }, { requesterName: 'Titular SINTETICO', channel: 'email', type: 'acesso' })).request.protocol;
      expect(await open(viradaAntes)).toBe('LGPD-2026-000001');
      expect(await open(viradaDepois)).toBe('LGPD-2027-000001');
      const mandate = async (instant: string) => {
        const contractId = await contract('ativo', 10, HOJE);
        const id = randomUUID();
        await admin.query(`INSERT INTO public.fin_pix_mandates (id, tenant_id, company_id, contract_id, party_id, provider, frequency, start_date, idempotency_key, created_by)
          VALUES ($1, $2, $3, $4, $5, 'pix_bcb', 'mensal', '2026-11-01', $6, $7)`, [id, tenantId, scope.companyId, contractId, party, `fuso3-${id}`, OWNER]);
        await admin.query("UPDATE public.fin_pix_mandates SET status = 'aguardando_autorizacao', provider_mandate_id = $2, authorization_payload = 'br-code-SINTETICO' WHERE id = $1", [id, `RR${id.replaceAll('-', '').slice(0, 20)}`]);
        await admin.query("UPDATE public.fin_pix_mandates SET status = 'ativa', authorized_at = $2 WHERE id = $1", [id, instant]);
        return (await inTx((tx) => store.financeOf(tx, scope, party))).pixMandates.find((row) => row.id === id)!.factDate;
      };
      expect(await mandate(antes)).toBe(ONTEM);
      expect(await mandate(depois)).toBe(HOJE);
    }, 60_000);

    it('LGPD: a guarda da nota conta do dia da autorização no relógio do estabelecimento emitente', async () => {
      const store = new DrizzlePrivacySubjectsStore(database);
      const documents = new PostgresFiscalDocumentRepository();
      const authorized = async (instant: string, number: number) => {
        const line = { taxKind: 'icms' as const, cst: '00', baseCents: 10_000, ratePpm: 180_000, amountCents: 1_800, ruleId: 'regra-icms-sintetico', ruleVersion: 1, informative: false, withheld: false };
        const calculation = await inTx((tx) => new PostgresTaxCalculationRepository().insert(tx, {
          tenantId, companyId: scope.companyId, establishmentId: establishment, input: { marca: 'SINTETICO', id: randomUUID() }, factDate: '2026-12-05', knownAt: new Date('2026-12-05T12:00:00.000Z'),
          engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE, rules: [{ id: line.ruleId, version: 1 }],
          result: { items: [{ itemId: '1', taxes: [line] }], totals: { icms: { baseCents: 10_000, amountCents: 1_800 } } }, totalCents: 1_800, createdBy: OWNER,
        }));
        const row = {
          id: randomUUID(), tenantId, companyId: scope.companyId, establishmentId: establishment, providerId: 'open_notas_br', environment: 'simulacao', authority: 'simulador', type: 'nfe', purpose: 'normal',
          origin: { kind: 'manual', id: randomUUID() }, originOwnerId: OWNER, attempt: 1, reference: `FUSO3${randomUUID().replace(/-/gu, '').slice(0, 20)}`, replacesReference: null, replacesDocumentId: null,
          status: 'enviando', providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, accessKey: null, number: null, series: null, verificationCode: null, protocol: null, authorizedAt: null,
          processedAt: null, authorityStatusCode: null, authorityEnvironment: null, factDate: '2026-12-05', calculationId: calculation.id, previewHash: 'a'.repeat(64),
          totals: { documentCents: 10_000, withheldCents: 0, expectedNetCents: 10_000 }, recipientPartyId: party, referencedDocumentId: null, standingApprovalId: null, rejection: null,
          recheck: { pendingSince: '2026-12-05T12:00:00.000Z', nextCheckAt: '2026-12-05T12:05:00.000Z', checkCount: 0, alertAt: null, lastCheckedAt: null },
          issueIdempotencyKeyHash: `${randomUUID()}${randomUUID()}`.replace(/-/gu, ''), issueRequestHash: 'b'.repeat(64), rowVersion: 0, createdBy: OWNER, createdAt: '2026-12-05T12:00:00.000Z',
          updatedAt: '2026-12-05T12:00:00.000Z', providerConnectionRef: null, providerRequest: null,
        } as unknown as FiscalDocumentRow;
        expect(await inTx((tx) => documents.insertReservation(tx, row))).toBe(true);
        const saved = (await inTx((tx) => documents.findById(tx, scope, row.id)))!;
        // FIX-F6-FINAL (ponto 4): a nota emitida leva o fuso do próprio estabelecimento, sem a tela precisar da configuração fiscal.
        expect(toFiscalDocumentView(saved)).toMatchObject({ timeZone: zone });
        await inTx((tx) => documents.applyOutcome(tx, scope, saved.id, saved.rowVersion, {
          status: 'autorizada', providerStatus: 'autorizado', providerHttpStatus: 200, providerResponse: { estado: 'autorizado' }, accessKey: accessKey(number), number: String(number), series: '1',
          verificationCode: null, protocol: '135260000000001', authorizedAt: instant, processedAt: instant, authorityStatusCode: '100', authorityEnvironment: '2', rejection: null, pendingSince: null,
          nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null,
        }, new Date(instant)));
        return (await inTx((tx) => store.fiscalOf(tx, scope, party))).documents.find((document) => document.id === row.id)!.factDate;
      };
      expect(await authorized(antes, 11)).toBe(ONTEM);
      expect(await authorized(depois, 12)).toBe(HOJE);
    }, 60_000);

    it('nota recebida sem data de emissão: a competência sugerida é o dia do estabelecimento destinatário', async () => {
      const id = randomUUID();
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj, issuer_name, total_cents, issued_at,
          provider_status, payload_kind, created_by) VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, '99888777000166', 'Fornecedor SINTETICO', 55000, NULL, 'autorizada', 'resumo', 'teste')`,
      [id, tenantId, scope.companyId, establishment, accessKey(77)]);
      const suggest = async (now: string) => (await new ReceivedPayableService({ backend: postgresReceivedPayableBackend(database), now: () => new Date(now) })
        .suggestPayable({ ...scope, actorId: OWNER, access: { profileId: 'preset:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } }, audit: async () => undefined }, id));
      expect(await suggest(antes)).toMatchObject({ competenceDate: ONTEM, installments: [{ dueDate: ONTEM, amountCents: 55_000 }] });
      expect(await suggest(depois)).toMatchObject({ competenceDate: HOJE, installments: [{ dueDate: HOJE, amountCents: 55_000 }] });
      // FIX-F6-FINAL (ponto 4): a nota recebida leva o fuso do próprio estabelecimento, na lista e no detalhe.
      const received = new PostgresFiscalReceivedRepository();
      expect((await inTx((tx) => received.list(tx, scope, { limit: 10, offset: 0 }, depois))).items.find((note) => note.id === id)).toMatchObject({ timeZone: zone });
      expect(toReceivedView((await inTx((tx) => received.findById(tx, scope, id)))!)).toMatchObject({ timeZone: zone });
    }, 60_000);

    it('fila de atendimento nova sem fuso informado: o horário de atendimento nasce no fuso da empresa', async () => {
      const inbox = new InboxService(new DrizzleInboxRepository(database));
      const queue = { ...scope, actorId: OWNER, routingMode: 'manual' as const, maxConcurrentPerAgent: 5 };
      expect((await inbox.createQueue({ ...queue, name: 'Suporte SINTETICO' })).timezone).toBe(zone);
      expect((await inbox.createQueue({ ...queue, name: 'Escolhida SINTETICO', timezone: 'America/Belem' })).timezone).toBe('America/Belem');
    });

    it('FIX-F6-FINAL (ponto 5): trocar o fuso da fila é um pedido de alguém, guarda o antes e o depois na trilha e não mexe em mais nada; ler e editar outra coisa não troca', async () => {
      const inbox = new InboxService(new DrizzleInboxRepository(database));
      const old = await inbox.createQueue({ ...scope, actorId: OWNER, name: 'Antiga SINTETICO', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'America/Sao_Paulo' });
      await inbox.updateQueue({ ...scope, actorId: OWNER, id: old.id, maxConcurrentPerAgent: 7 });
      const read = async () => (await inbox.listQueues(scope)).find((queue) => queue.id === old.id);
      expect(await read()).toMatchObject({ timezone: 'America/Sao_Paulo', maxConcurrentPerAgent: 7 });
      await inbox.updateQueue({ ...scope, actorId: 'gestora-1', id: old.id, timezone: zone });
      expect(await read()).toEqual({ ...old, maxConcurrentPerAgent: 7, timezone: zone });
      const events = (await inbox.listAudit(scope, { action: 'queue.updated', limit: 10 })).filter((event) => event.metadata.queueId === old.id);
      expect(events.map((event) => [event.actorId, event.metadata])).toEqual([
        ['gestora-1', { queueId: old.id, timezoneBefore: 'America/Sao_Paulo', timezoneAfter: zone }], [OWNER, { queueId: old.id }],
      ]);
    });

    it('agenda: está gravado o INSTANTE; ler, listar e pedir horários não muda o que está gravado', async () => {
      const service = createAppointmentService({ backend: postgresAppointmentBackend(database), clock: { now: () => new Date('2026-12-14T09:00:00.000Z') } });
      const ctx = { ...scope, actorId: OWNER, ownOnly: false, unitIds: null, audit: async () => undefined };
      const { appointment } = await service.create(ctx, { professionalMemberId: OWNER, startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, type: 'visita', title: 'Visita SINTETICO' }, `fuso3-${randomUUID()}`);
      const stored = async () => (await admin.query("SELECT to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS inicio, version, updated_at::text AS alterado FROM public.appointments WHERE id = $1", [appointment.id])).rows[0];
      await adminCompanyScope(admin, scope);
      const before = await stored();
      expect(before).toMatchObject({ inicio: '2026-12-15T12:00:00Z', version: 1 });
      expect((await service.get(ctx, appointment.id)).startsAt).toBe('2026-12-15T12:00:00.000Z');
      expect((await service.list(ctx, { from: '2026-12-15T00:00:00Z', to: '2026-12-16T12:00:00Z' })).map((row) => row.startsAt)).toEqual(['2026-12-15T12:00:00.000Z']);
      const free = await service.availability(ctx, { professionalMemberId: OWNER, date: '2026-12-15', durationMin: 60 });
      expect(free.timeZone).toBe(zone);
      expect(free.slots.some((slot) => slot.startsAt === '2026-12-15T12:00:00.000Z')).toBe(false);
      expect(await stored()).toEqual(before);
      // O mesmo instante no relógio de cada empresa: 09:00 em Brasília.
      expect(new Intl.DateTimeFormat('pt-BR', { timeZone: zone, hour: '2-digit', minute: '2-digit' }).format(new Date(appointment.startsAt))).toBe(hora);
    }, 60_000);
  });
});

function accessKey(number: number): string {
  const base = `35261212345678000195${'55001'}${String(number).padStart(9, '0')}1${String(number).padStart(8, '0')}`;
  let sum = 0;
  let weight = 2;
  for (let index = base.length - 1; index >= 0; index -= 1) {
    sum += Number(base[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  return `${base}${remainder < 2 ? 0 : 11 - remainder}`;
}
