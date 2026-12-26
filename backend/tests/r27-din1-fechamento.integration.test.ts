import { createHash, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { FiscalAccountingRecorder, postgresEstablishmentTimeZones } from '../api/src/accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { DrizzleReconciliationRepository } from '../api/src/banking/reconciliation/reconciliation.repository.js';
import { ReconciliationService, postgresReconciliationDeps } from '../api/src/banking/reconciliation/reconciliation.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DreService, postgresDreBackend } from '../api/src/finance/dre/dre.service.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { FinancePeriodService, postgresFinancePeriodBackend } from '../api/src/finance/period-lock/index.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { postgresFiscalFinanceContract, withSettlementEffects } from '../api/src/fiscal/settlement/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { metricLookupOf, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { dreReport } from '../api/src/reports/library/dre.report.js';
import { REPORT_CHECKS } from '../api/src/reports/reconciliation/raw-totals.reader.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { cancelRegistered } from './helpers/fiscal-cancellation-fakes.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { FiscalAccountingPort, FiscalDocumentFact } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { DreLayout, DreLineDraft } from '../api/src/finance/dre/dre.types.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';

/*
 * R27 DIN-1, Postgres real: imposto retido da nota cancelada na mesma data do título e da nota (também pela rota HTTP do cancelamento da
 * NFS-e), uma pendência por fato, linha do extrato que volta para a lista e modelo de DRE com vigência. O banco só fecha mês terminado no
 * relógio real: dezembro de 2025. Dados SINTETICO.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const auditRequest = { id: 'req-din1-fechamento', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const SALE: FinanceActor = { actorId: 'sistema:venda', access: 'system', via: 'venda' };
const PERSON: FinanceActor = { actorId: 'pessoa-1', access: { isOwner: true } as never, via: 'api' };
const CANCELLER = { actorId: 'pessoa-cancelou', actorKind: 'pessoa' as const };
const ACTOR_ID = 'pessoa-da-sessao';
const EVERY = { costCenterIds: 'all', bankAccountIds: 'all' } as const;
const OWNER = { profileId: 'p', profileName: 'Perfil SINTETICO', isOwner: true, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, grants: [] } as unknown as EffectiveAccess;
type Scope = { tenantId: string; companyId: string; establishmentId: string };
type AuditInput = Parameters<AuditTrailService['recordInTransaction']>[1];

describeWithDatabase('R27 DIN-1: retenção cancelada, pendências e modelo de DRE com mês fechado', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const tenantId = randomUUID();
  let database: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let contract: ReturnType<typeof postgresFiscalFinanceContract>;
  let recorder: FiscalAccountingPort;
  let port: FiscalAccountingPort;
  let audit: AuditTrailService;
  let now = new Date('2026-01-10T15:00:00.000Z');
  const clock = () => now;
  const inCompany = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const record = (event: AuditInput, tx: DatabaseTransaction, actor: FinanceActor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);

  async function company(): Promise<Scope> {
    now = new Date('2026-01-10T15:00:00.000Z');
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO DIN-1', 'active')", [companyId, tenantId, `din1-fec-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(`INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste') RETURNING id::text AS id`, [tenantId, companyId]);
    const scope = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    await inCompany(scope, (tx) => provisionFinanceDefaults(tx, scope));
    await admin.query("UPDATE fin_bank_accounts SET opening_date = '2025-01-01' WHERE tenant_id = $1 AND company_id = $2", [tenantId, companyId]);
    return scope;
  }
  const change = async (scope: Scope, action: 'fechar' | 'reabrir', to: string | null) => {
    const periods = new FinancePeriodService(postgresFinancePeriodBackend(database), clock);
    const { previewHash } = await periods.preview(scope, action, to);
    await periods.change({ scope, actorId: 'gestora', audit: async () => undefined }, action, { closedThrough: to, previewHash, idempotencyKey: `per-${randomUUID()}`, ...(action === 'reabrir' ? { reason: 'Ajuste SINTETICO' } : {}) });
  };
  const title = (scope: Scope, cents: number, extra: Record<string, unknown> = {}, actor: FinanceActor = PERSON) => inCompany(scope, (tx) => ledger.createDocument(tx, actor, scope, {
    direction: 'receber', description: 'Titulo SINTETICO', competenceDate: '2025-12-10', origin: 'manual', ownerId: 'dono', allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: cents }],
    installments: [{ dueDate: '2025-12-20', amountCents: cents }], idempotencyKey: `fec-${randomUUID()}`, ...extra } as never));
  const byMonth = async (scope: Scope) => Object.fromEntries((await admin.query<{ month: string; cents: number }>(`SELECT competence AS month, sum(amount_cents)::int AS cents FROM fin_ledger_entries
    WHERE company_id = $1 AND basis = 'competencia' GROUP BY 1 ORDER BY 1`, [scope.companyId])).rows.map((row) => [row.month, row.cents]));
  /** O mês contábil de cada evento (o dia do registro do cancelamento fica em `occurredOn`). */
  const eventMonths = async (scope: Scope) => Object.fromEntries((await admin.query<{ type: string; month: string }>(`SELECT event_type AS type, competence AS month FROM accounting_events
    WHERE company_id = $1 AND event_type IN ('fiscal.document.cancelled', 'finance.withholding.reversed')`, [scope.companyId])).rows.map((row) => [row.type, row.month]));
  const openFacts = async (scope: Scope) => (await admin.query<{ subject: string; cents: number }>(`SELECT subject_kind AS subject, amount_cents::int AS cents FROM fin_late_facts
    WHERE company_id = $1 AND status = 'aberta' ORDER BY 1, 2`, [scope.companyId])).rows.map((row) => [row.subject, row.cents]);

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: record, now: clock }));
    const calculations = { get: async () => ({ result: { items: [] } }) };
    contract = postgresFiscalFinanceContract({ audit: record, calculations, now: clock });
    recorder = new FiscalAccountingRecorder({ calculations, timeZones: postgresEstablishmentTimeZones, now: clock }) as unknown as FiscalAccountingPort;
    port = withSettlementEffects(recorder, contract.settlement as never);
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO DIN-1', 'active')", [tenantId, `tenant-din1-fec-${tenantId}`]);
  }, 60_000);
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  describe('imposto retido de nota cancelada', () => {
    const saleTitle = (scope: Scope) => title(scope, 10_000, { origin: 'venda', originRef: randomUUID() }, SALE);
    /** O ISS que o cliente retém, como a autorização da nota grava (a nota é sintética e não aponta para a venda). */
    const withhold = async (scope: Scope, noteId: string, installmentId: string) => {
      await inCompany(scope, (tx) => contract.withholding.recordWithholdings(tx, scope, [{ fiscalDocumentId: noteId.toLowerCase(), installmentId, kind: 'iss', amountCents: 500, factDate: '2025-12-10', fiscalEnvironment: 'simulacao' }]));
      expect(await byMonth(scope)).toEqual({ '2025-12': 9_500 });
    };
    const cancelSale = (scope: Scope, installmentId: string) => inCompany(scope, (tx) => ledger.cancelInstallments(tx, SALE, scope, { installmentIds: [installmentId], reason: 'Venda cancelada' }));
    /** Título de 10000, 500 de ISS retido. Mês aberto: dezembro zera e janeiro não recebe nada. Fechado: dezembro fica e janeiro desfaz tudo. */
    const settledIn = async (scope: Scope, closed: boolean) => {
      expect(await byMonth(scope)).toEqual(closed ? { '2025-12': 9_500, '2026-01': -9_500 } : { '2025-12': 0 });
      const month = closed ? '2026-01' : '2025-12';
      expect(await eventMonths(scope)).toEqual({ 'fiscal.document.cancelled': month, 'finance.withholding.reversed': month });
      expect(await openFacts(scope)).toEqual([]);
    };

    it.each([['aberto', false], ['fechado', true]] as const)('dezembro %s: título, nota e retenção saem no mesmo mês', async (_name, closed) => {
      const scope = await company();
      const view = await saleTitle(scope);
      const note: FiscalDocumentFact = { id: randomUUID(), establishmentId: scope.establishmentId, environment: 'simulacao', type: 'nfse', purpose: 'normal', origin: { kind: 'manual', id: randomUUID() }, accessKey: null,
        factDate: '2025-12-10', calculationId: randomUUID(), totals: { documentCents: 10_000 }, referencedDocumentId: null };
      await inCompany(scope, (tx) => port.onDocumentAuthorized(tx, scope, note, CANCELLER));
      await withhold(scope, note.id, view.installments[0]!.id);
      if (closed) await change(scope, 'fechar', '2025-12-31');
      await inCompany(scope, (tx) => port.onDocumentCancelled(tx, scope, { ...note, cancelledAt: '2026-01-08T15:00:00.000Z' }, CANCELLER));
      await inCompany(scope, (tx) => port.onDocumentCancelled(tx, scope, { ...note, cancelledAt: '2026-01-08T15:00:00.000Z' }, CANCELLER));
      await cancelSale(scope, view.installments[0]!.id);
      await settledIn(scope, closed);
    }, 60_000);

    it.each([['aberto', false], ['fechado', true]] as const)('venda de novembro, nota e retenção de dezembro, novembro %s: uma data só quando a venda é de mês fechado', async (_name, closed) => {
      const scope = await company();
      const view = await title(scope, 100_000, { origin: 'venda', originRef: randomUUID(), competenceDate: '2025-11-28' }, SALE);
      const note: FiscalDocumentFact = { id: randomUUID(), establishmentId: scope.establishmentId, environment: 'simulacao', type: 'nfse', purpose: 'normal', origin: { kind: 'manual', id: randomUUID() }, accessKey: null,
        factDate: '2025-12-05', calculationId: randomUUID(), totals: { documentCents: 100_000 }, referencedDocumentId: null };
      await inCompany(scope, (tx) => port.onDocumentAuthorized(tx, scope, note, CANCELLER));
      const installmentId = view.installments[0]!.id;
      await inCompany(scope, (tx) => contract.withholding.recordWithholdings(tx, scope, [{ fiscalDocumentId: note.id, installmentId, kind: 'iss', amountCents: 6_500, factDate: '2025-12-05', fiscalEnvironment: 'simulacao' }]));
      if (closed) await change(scope, 'fechar', '2025-11-30');
      await inCompany(scope, (tx) => port.onDocumentCancelled(tx, scope, { ...note, cancelledAt: '2026-01-08T15:00:00.000Z' }, CANCELLER));
      await cancelSale(scope, installmentId);
      // Novembro fechado: título, retenção e nota saem juntos em janeiro. Tudo aberto: cada um corrige o próprio mês, que fica zerado.
      expect(await byMonth(scope)).toEqual(closed ? { '2025-11': 100_000, '2025-12': -6_500, '2026-01': -93_500 } : { '2025-11': 0, '2025-12': 0 });
      const month = closed ? '2026-01' : '2025-12';
      expect(await eventMonths(scope)).toEqual({ 'fiscal.document.cancelled': month, 'finance.withholding.reversed': month });
      expect(await openFacts(scope)).toEqual([]);
    }, 60_000);

    it('nota e retenção de novembro, fechado, com venda de dezembro, aberto: título, retenção e nota saem juntos em dezembro', async () => {
      const scope = await company();
      const view = await title(scope, 100_000, { origin: 'venda', originRef: randomUUID(), competenceDate: '2025-12-05' }, SALE);
      const note: FiscalDocumentFact = { id: randomUUID(), establishmentId: scope.establishmentId, environment: 'simulacao', type: 'nfse', purpose: 'normal', origin: { kind: 'manual', id: randomUUID() }, accessKey: null,
        factDate: '2025-11-28', calculationId: randomUUID(), totals: { documentCents: 100_000 }, referencedDocumentId: null };
      await inCompany(scope, (tx) => port.onDocumentAuthorized(tx, scope, note, CANCELLER));
      const installmentId = view.installments[0]!.id;
      await inCompany(scope, (tx) => contract.withholding.recordWithholdings(tx, scope, [{ fiscalDocumentId: note.id, installmentId, kind: 'iss', amountCents: 6_500, factDate: '2025-11-28', fiscalEnvironment: 'simulacao' }]));
      await change(scope, 'fechar', '2025-11-30');
      await inCompany(scope, (tx) => port.onDocumentCancelled(tx, scope, { ...note, cancelledAt: '2026-01-08T15:00:00.000Z' }, CANCELLER));
      await cancelSale(scope, installmentId);
      // Novembro não muda (fechado). Dezembro devolve a retenção e zera a venda; janeiro, o dia de hoje, não recebe nada.
      expect(await byMonth(scope)).toEqual({ '2025-11': -6_500, '2025-12': 6_500 });
      expect(await eventMonths(scope)).toEqual({ 'fiscal.document.cancelled': '2025-12', 'finance.withholding.reversed': '2025-12' });
      expect(await openFacts(scope)).toEqual([]);
    }, 60_000);

    it.each([['aberto', false], ['fechado', true]] as const)('rota do cancelamento da NFS-e, dezembro %s: a nota homologada desfaz tudo na mesma gravação', async (_name, closed) => {
      const scope = await company();
      const stamp = '2025-12-01T00:00:00.000Z';
      const provider = new FakeFiscalProvider();
      const at = '2026-01-08T15:00:00.000Z';
      provider.issueScript = (_reference, type) => authorizedOutcome(type, 1, { authorizedAt: '2025-12-10T15:00:00.000Z', verificationCode: 'SINTETICO-1' });
      provider.cancelScript = (_reference, type) => cancelRegistered(type, 1, { registeredAt: at });
      const backend = postgresFiscalIssuanceBackend(database);
      const providers = fakeResolver(provider);
      const composer = fakeComposer();
      const reader = fakeOrigins();
      const origins = { read: async (...args: Parameters<typeof reader.read>) => ({ ...await reader.read(...args), factDate: '2025-12-10' }) };
      const calculations = new PostgresTaxCalculationRepository();
      const tick = { now: clock };
      const view = await saleTitle(scope);
      now = new Date('2025-12-10T15:00:00.000Z');
      const issuance = new FiscalIssuanceService({ backend, origins, composer, calculations, providers, quota: fakeQuota(), clock: tick, accounting: port as never });
      const { document } = await issuance.issue({ ...scope, actorId: ACTOR_ID, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, { origin: { kind: 'manual', id: randomUUID() }, type: 'nfse',
        establishmentId: scope.establishmentId, previewHash: composer.previewHash(), idempotencyKey: `chave-din1-${randomUUID()}` });
      expect(document.status).toBe('autorizada');
      await withhold(scope, document.id, view.installments[0]!.id);
      now = new Date('2026-01-10T15:00:00.000Z');
      if (closed) await change(scope, 'fechar', '2025-12-31');
      const context = await buildTestApp({}, {
        moduleAccess: new InMemoryWorkspaceModuleAccessService(),
        usersFallbackData: { users: [{ id: ACTOR_ID, email: 'pessoa-din1@exemplo.test', status: 'active', profile: { displayName: 'Pessoa SINTETICO' }, createdAt: stamp, updatedAt: stamp }] },
        companiesFallbackData: { companies: [{ id: scope.companyId, tenantId, slug: `din1-${scope.companyId.slice(0, 8)}`, name: 'Empresa SINTETICO', status: 'active', type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
        membershipFallbackData: { tenantMemberships: [{ actorId: ACTOR_ID, tenantId, role: 'operator', status: 'active' }], companyMemberships: [{ actorId: ACTOR_ID, tenantId, companyId: scope.companyId, role: 'manager', status: 'active' }] },
        // A montagem é a do servidor: a rota do cancelamento recebe a porta contábil embrulhada pelo contrato do financeiro.
        fiscalDocuments: { backend, calculations, accounting: recorder, clock: tick },
        fiscalReceivedPayables: { contract },
        fiscalCancellation: { backend, providers, clock: tick, audit },
      } as unknown as Parameters<typeof buildTestApp>[1]);
      try {
        await context.app.ready();
        vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => OWNER);
        const issued = Math.floor(Date.now() / 1_000);
        const token = await new SignJWT({ tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId, companyId: scope.companyId }] }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test')
          .setAudience('dz23-api-test').setSubject(ACTOR_ID).setIssuedAt(issued).setExpirationTime(issued + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
        const headers = { authorization: `Bearer ${token}` };
        const url = `/api/fiscal/v2/documents/${document.id}`;
        const preview = await context.app.inject({ method: 'GET', url: `${url}/cancellation`, headers });
        expect(preview.statusCode).toBe(200);
        const payload = { justification: 'Servico SINTETICO cancelado a pedido do cliente', previewHash: (JSON.parse(preview.body) as { data: { preview: { previewHash: string } } }).data.preview.previewHash, idempotencyKey: `chave-din1-cancela-${randomUUID()}` };
        for (const _attempt of [1, 2]) {
          const done = await context.app.inject({ method: 'POST', url: `${url}/cancel`, headers, payload });
          expect([done.statusCode, done.body]).toEqual([200, expect.stringContaining('"cancelada"')]);
        }
      } finally {
        vi.restoreAllMocks();
        await context.close();
      }
      await cancelSale(scope, view.installments[0]!.id);
      await settledIn(scope, closed);
    }, 120_000);
  });

  describe('pendências', () => {
    const SYSTEM: FinanceActor = { actorId: 'sistema:recorrencias', access: 'system', via: 'recorrencia' };

    it('título atrasado baixado em partes: uma pendência só, a do título; desfazer uma parte não cria outra', async () => {
      const scope = await company();
      await change(scope, 'fechar', '2025-12-31');
      const view = await title(scope, 1_000, { origin: 'recorrencia', originRef: randomUUID() }, SYSTEM);
      const settle = (principalCents: number, interestCents = 0) => inCompany(scope, (tx) => ledger.settle(tx, SYSTEM, scope, { installmentId: view.installments[0]!.id, paidOn: '2025-12-10', bankAccountId: defaultBankAccountId(scope),
        method: 'pix', principalCents, fineCents: 0, interestCents, discountCents: 0, source: 'cobranca', sourceRef: randomUUID(), idempotencyKey: `fec-${randomUUID()}` } as never));
      const first = await settle(400);
      expect(await openFacts(scope)).toEqual([['titulo', 1_000]]);
      await settle(600);
      expect(await openFacts(scope)).toEqual([['titulo', 1_000]]);
      await inCompany(scope, (tx) => ledger.reverseSettlement(tx, PERSON, scope, { settlementId: first.settlement.id, reason: 'Devolvido', idempotencyKey: `fec-${randomUUID()}` }));
      expect(await openFacts(scope)).toEqual([['titulo', 1_000]]);
      // Juros não estão no título: aparecem à parte, só o que passa dele.
      await settle(400, 37);
      expect(await openFacts(scope)).toEqual([['baixa', 437], ['titulo', 1_000]]);
    }, 60_000);

    it('linha do extrato de mês fechado: desfazer a conciliação devolve a pendência; a que a pessoa conferiu não volta', async () => {
      const scope = await company();
      const store = new DrizzleReconciliationRepository();
      const service = new ReconciliationService(postgresReconciliationDeps({ database, ledger, audit: record, now: clock } as never));
      const me = { actorId: 'pessoa-1', access: { isOwner: true } } as never;
      const sha = (value: string) => createHash('sha256').update(value).digest('hex');
      const line = async (on: string, cents: number) => {
        const [batch, id] = [randomUUID(), randomUUID()];
        await admin.query(`INSERT INTO fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to, total_lines, new_lines, duplicate_lines, created_by)
          VALUES ($1, $2, $3, $4, 'ofx', 't.ofx', $5, $6, $6, 1, 1, 0, 't')`, [batch, tenantId, scope.companyId, defaultBankAccountId(scope), sha(batch), on]);
        await admin.query(`INSERT INTO fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, created_by)
          VALUES ($1, $2, $3, $4, $5, $6, $7, 'TARIFA PACOTE SERVICOS', $8, 't')`, [id, tenantId, scope.companyId, defaultBankAccountId(scope), batch, on, cents, `hash:${sha(id)}`]);
        return id;
      };
      const create = (transactionId: string, extra: object = {}) => inCompany(scope, (tx) => service.createTitleAndReconcile(tx, me, scope, { transactionId, categoryId: defaultCategoryId(scope, 'tarifas'), description: 'Tarifa',
        idempotencyKey: `fec-${randomUUID()}`, ...extra } as never));
      const undo = async (transactionId: string) => {
        const { id } = (await admin.query<{ id: string }>('SELECT id::text AS id FROM fin_reconciliations WHERE bank_transaction_id = $1 ORDER BY created_at DESC LIMIT 1', [transactionId])).rows[0]!;
        await inCompany(scope, (tx) => service.undo(tx, me, scope, { reconciliationId: id, reason: 'Lançado errado' }));
      };
      const auto = (ids: string[]) => inCompany(scope, (tx) => service.autoReconcile(tx, scope, ids));
      await create(await line('2026-01-02', -1_590), { learnRule: true, rememberRule: true });
      const [rule] = await inCompany(scope, (tx) => store.listRules(tx, scope));
      await inCompany(scope, (tx) => store.updateRule(tx, scope, rule!.id, { action: 'conciliar_automatico', updatedBy: 'pessoa-1' } as never));
      await change(scope, 'fechar', '2025-12-31');
      const late = await line('2025-12-30', -1_590);
      await auto([late]);
      await create(late);
      expect(await openFacts(scope)).toEqual([['titulo', 1_590]]);
      await undo(late);
      expect(await openFacts(scope)).toEqual([['linha_extrato', 1_590]]);
      expect(await auto([late])).toEqual({ reconciled: 0 });
      expect(await openFacts(scope)).toEqual([['linha_extrato', 1_590]]);
      await create(late);
      expect(await openFacts(scope)).toEqual([['titulo', 1_590]]);
      // Conferida por uma pessoa: a regra rodar de novo não a reabre.
      const seen = await line('2025-12-29', -2_222);
      await auto([seen]);
      await admin.query("UPDATE fin_late_facts SET status = 'resolvida', resolved_by = 'pessoa-1', resolved_at = now(), resolution_note = 'Conferi no banco' WHERE subject_id = $1", [seen]);
      await auto([seen]);
      expect(await openFacts(scope)).toEqual([['titulo', 1_590]]);
      // Mês reaberto: a linha desfeita é uma linha comum, sem pendência.
      await change(scope, 'reabrir', null);
      await undo(late);
      expect(await openFacts(scope)).toEqual([]);
    }, 120_000);
  });

  describe('modelo de DRE (R-DIN-05)', () => {
    const service = () => new DreService(postgresDreBackend(database));
    const context = (scope: Scope) => ({ scope, actorId: 'gestora', audit: async () => undefined });
    const report = async (scope: Scope, from: string, to = from, layoutId?: string) => {
      const result = await service().report(scope, EVERY as never, { from, to, basis: 'competencia', ...(layoutId ? { layoutId } : {}) });
      expect(result.ledgerCheck.differenceCents).toBe(0);
      return result;
    };
    const drafts = (layout: DreLayout): DreLineDraft[] => layout.lines.map(({ id: _id, position: _position, ...line }) => line);
    /** Modelo em que serviços saem da receita bruta e ganham linha própria (muda a receita bruta, não o lucro). */
    const split = (scope: Scope, layout: DreLayout): DreLineDraft[] => {
      const own: DreLineDraft = { key: 'servicos_a_parte', label: 'Serviços à parte', kind: 'categorias', dreGroups: null, categoryIds: [defaultCategoryId(scope, 'servicos')], formula: null, showPercent: false };
      const lines = drafts(layout).map((line) => (line.key === 'lucro_liquido' ? { ...line, formula: { op: 'soma' as const, terms: [...line.formula!.terms, { key: own.key, sign: 1 as const }] } } : line));
      return [...lines.filter((line) => line.key !== 'lucro_liquido'), own, ...lines.filter((line) => line.key === 'lucro_liquido')];
    };
    const setup = async () => {
      const scope = await company();
      await title(scope, 70_001);
      await title(scope, 20_002, { competenceDate: '2026-01-05', installments: [{ dueDate: '2026-01-20', amountCents: 20_002 }] });
      const [standard] = await service().listLayouts(scope);
      const { record: other } = await service().duplicateLayout(context(scope), standard!.id, { idempotencyKey: `mod-${randomUUID()}`, name: 'Modelo SINTETICO' });
      return { scope, standard: standard!, other };
    };
    const library = async (scope: Scope, month: string) => {
      const result = await runReport(dreReport, reportScopeOf({ ...scope, actorId: 'dono', access: OWNER, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now }), { preset: 'personalizado', from: `${month}-01`, to: `${month}-31` },
        { executor: postgresReportReadExecutor(database), now: clock, metricLookup: metricLookupOf([...METRIC_CATALOG]) });
      const variant = REPORT_CHECKS.find((check) => check.reportKey === 'dre_gerencial')!.variants[0]!;
      const raw = await inCompany(scope, (tx) => variant.read(tx, { ...scope, timeZone: 'America/Sao_Paulo', today: '2026-01-10', now: clock().toISOString(), from: `${month}-01`, to: `${month}-31` } as never));
      expect(raw).toEqual(result.totals);
      return result.totals;
    };

    it('editar as linhas com dezembro fechado: dezembro continua igual, janeiro usa o modelo novo e o período junto soma os dois', async () => {
      const { scope, other } = await setup();
      await change(scope, 'fechar', '2025-12-31');
      const before = await report(scope, '2025-12', '2025-12', other.id);
      await service().updateLayout(context(scope), other.id, { lines: split(scope, other) });
      expect((await report(scope, '2025-12', '2025-12', other.id)).lines).toEqual(before.lines);
      const january = await report(scope, '2026-01', '2026-01', other.id);
      const line = (result: typeof january, key: string) => result.lines.find((item) => item.key === key);
      expect([line(january, 'receita_bruta')!.totalCents, line(january, 'servicos_a_parte')!.totalCents]).toEqual([0, 20_002]);
      const both = await report(scope, '2025-12', '2026-01', other.id);
      expect(line(both, 'receita_bruta')!.months).toEqual({ '2025-12': 70_001, '2026-01': 0 });
      expect(line(both, 'servicos_a_parte')!.months).toEqual({ '2025-12': 0, '2026-01': 20_002 });
      expect(line(both, 'lucro_liquido')!.totalCents).toBe(90_003);
      // Outra edição não troca o que já ficou guardado.
      await service().updateLayout(context(scope), other.id, { lines: drafts(other).filter((item) => item.kind !== 'titulo') });
      expect((await report(scope, '2025-12', '2025-12', other.id)).lines).toEqual(before.lines);
    }, 60_000);

    it('trocar o padrão, editar o novo padrão e apagar o antigo: dezembro fechado não muda em nenhuma tela, na biblioteca nem na conferência', async () => {
      const { scope, standard, other } = await setup();
      await change(scope, 'fechar', '2025-12-31');
      const before = await report(scope, '2025-12');
      const totals = await library(scope, '2025-12');
      expect(totals).toMatchObject({ dre_receita_bruta: 70_001, dre_resultado: 70_001 });
      await service().updateLayout(context(scope), other.id, { isDefault: true, lines: split(scope, other) });
      expect(await report(scope, '2025-12')).toMatchObject({ lines: before.lines, ledgerCheck: before.ledgerCheck, closedLayoutMonths: ['2025-12'] });
      expect(await library(scope, '2025-12')).toEqual(totals);
      expect(await library(scope, '2026-01')).toMatchObject({ dre_receita_bruta: 0, dre_resultado: 20_002 });
      await service().deleteLayout(context(scope), standard.id);
      expect((await report(scope, '2025-12')).lines).toEqual(before.lines);
      expect(await library(scope, '2025-12')).toEqual(totals);
      expect((await library(scope, '2026-01')).dre_receita_bruta).toBe(0);
    }, 60_000);

    it('só trocar o padrão entre dois modelos que já eram diferentes: dezembro fechado fica com o de antes; janeiro usa o novo', async () => {
      const { scope, other } = await setup();
      await service().updateLayout(context(scope), other.id, { lines: split(scope, other) });
      await change(scope, 'fechar', '2025-12-31');
      const before = await report(scope, '2025-12');
      const totals = await library(scope, '2025-12');
      expect(totals.dre_receita_bruta).toBe(70_001);
      await service().updateLayout(context(scope), other.id, { isDefault: true });
      expect((await report(scope, '2025-12')).lines).toEqual(before.lines);
      expect(await library(scope, '2025-12')).toEqual(totals);
      expect((await library(scope, '2026-01')).dre_receita_bruta).toBe(0);
    }, 60_000);

    it('sem mês fechado o modelo vale para todos os meses; reaberto, o mês guarda o antigo até o modelo ser salvo de novo', async () => {
      const { scope, other } = await setup();
      const revenue = async (month: string) => (await report(scope, month, month, other.id)).lines.find((item) => item.key === 'receita_bruta')!.totalCents;
      const changed = split(scope, other);
      await service().updateLayout(context(scope), other.id, { lines: changed });
      expect([await revenue('2025-12'), await revenue('2026-01')]).toEqual([0, 0]);
      await change(scope, 'fechar', '2025-12-31');
      await service().updateLayout(context(scope), other.id, { lines: drafts(other) });
      expect([await revenue('2025-12'), await revenue('2026-01')]).toEqual([0, 20_002]);
      await change(scope, 'reabrir', null);
      expect(await revenue('2025-12')).toBe(0);
      await service().updateLayout(context(scope), other.id, { lines: drafts(other) });
      expect(await revenue('2025-12')).toBe(70_001);
    }, 60_000);

    it('o aplicativo só lê o que o fechamento guardou, e só o da própria empresa', async () => {
      const { scope, other } = await setup();
      const neighbour = await company();
      await change(scope, 'fechar', '2025-12-31');
      await service().updateLayout(context(scope), other.id, { lines: split(scope, other) });
      const count = (at: Scope) => inCompany(at, async (tx) => Number(((await tx.execute(`SELECT count(*) AS n FROM public.fin_dre_closed_layouts WHERE company_id = '${scope.companyId}'` as never)).rows[0] as { n: string }).n));
      expect([await count(scope), await count(neighbour)]).toEqual([1, 0]);
      for (const statement of ['DELETE FROM public.fin_dre_closed_layouts', "UPDATE public.fin_dre_closed_layouts SET through_month = '2030-01'"]) {
        await expect(inCompany(scope, (tx) => tx.execute(statement as never))).rejects.toMatchObject({ cause: { code: '42501' } });
      }
    }, 60_000);
  });
});