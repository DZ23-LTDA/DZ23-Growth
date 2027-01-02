import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { FiscalAccountingRecorder, postgresEstablishmentTimeZones } from '../api/src/accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { FinancePeriodService, postgresFinancePeriodBackend } from '../api/src/finance/period-lock/index.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresFiscalFinanceContract, withSettlementEffects } from '../api/src/fiscal/settlement/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { metricLookupOf, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { renderReportExport } from '../api/src/reports/export/export-files.js';
import { cashFlowReport } from '../api/src/reports/library/cash-flow.report.js';
import { dreReport } from '../api/src/reports/library/dre.report.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { FiscalAccountingPort, FiscalDocumentFact } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';

/*
 * R27 DIN-1, Postgres real: o mês fechado visto por fora. Rotas HTTP (quem pode fechar e reabrir, e o registro com a pessoa da sessão), fluxo de
 * caixa, DRE e o arquivo exportado iguais antes e depois do estorno, e lançamentos antigos sem evento contábil nem ligação com a nota.
 * O banco só fecha mês terminado no relógio real: dezembro de 2025. Dados SINTETICO.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const auditRequest = { id: 'req-din1-caminhos', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const SALE: FinanceActor = { actorId: 'sistema:venda', access: 'system', via: 'venda' };
const PERSON: FinanceActor = { actorId: 'pessoa-1', access: { isOwner: true } as never, via: 'api' };
const CANCELLER = { actorId: 'pessoa-cancelou', actorKind: 'pessoa' as const };
const ACTOR_ID = 'pessoa-da-sessao';
const ALL_SCOPES = { bankAccountIds: 'all', costCenterIds: 'all' } as const;
const setupAccess = (...actions: string[]) => ({ profileId: 'p', profileName: 'Perfil SINTETICO', isOwner: false, scopes: ALL_SCOPES,
  grants: actions.length === 0 ? [] : [{ resource: 'finance_setup', actions, ownOnly: false }] }) as unknown as EffectiveAccess;
const OWNER = { ...setupAccess(), isOwner: true };
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('R27 DIN-1: rotas, fluxo de caixa, exportação e dado antigo', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const tenantId = randomUUID();
  let database: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let contract: ReturnType<typeof postgresFiscalFinanceContract>;
  let port: FiscalAccountingPort;
  let audit: AuditTrailService;
  let now = new Date('2026-01-10T15:00:00.000Z');
  const clock = () => now;
  const inCompany = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);

  async function company(): Promise<Scope> {
    now = new Date('2026-01-10T15:00:00.000Z');
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO DIN-1', 'active')", [companyId, tenantId, `din1-cam-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(`INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste') RETURNING id::text AS id`, [tenantId, companyId]);
    const scope = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    await inCompany(scope, (tx) => provisionFinanceDefaults(tx, scope));
    await admin.query("UPDATE fin_bank_accounts SET opening_date = '2025-01-01' WHERE tenant_id = $1 AND company_id = $2", [tenantId, companyId]);
    return scope;
  }

  const fact = (scope: Scope, values: Partial<FiscalDocumentFact> = {}): FiscalDocumentFact => ({ id: randomUUID(), establishmentId: scope.establishmentId, environment: 'simulacao', type: 'nfe', purpose: 'normal',
    origin: { kind: 'manual', id: randomUUID() }, accessKey: null, factDate: '2025-12-10', calculationId: randomUUID(), totals: { documentCents: 100_000 }, referencedDocumentId: null, ...values });

  /** Venda de dezembro com título, nota original e a devolução já autorizada e lançada (as parcelas do título são de quem chama). */
  async function returned(scope: Scope, installments: number[], returnCents: number, options: { on?: string; environment?: FiscalDocumentFact['environment'] } = {}) {
    const total = installments.reduce((sum, value) => sum + value, 0);
    const title = await inCompany(scope, (tx) => ledger.createDocument(tx, SALE, scope, { direction: 'receber', description: 'Venda SINTETICO', competenceDate: '2025-12-10', origin: 'venda', originRef: randomUUID(),
      ownerId: 'dona-da-venda', allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: total }],
      installments: installments.map((amountCents, index) => ({ dueDate: `2026-0${index + 1}-10`, amountCents })), idempotencyKey: `venda-${randomUUID()}` }));
    const original = fact(scope);
    const environment = options.environment ?? 'simulacao';
    const note = fact(scope, { purpose: 'devolucao', origin: { kind: 'devolucao', id: randomUUID() }, factDate: options.on ?? '2025-12-20', totals: { documentCents: returnCents }, referencedDocumentId: original.id, environment });
    titles.set(original.id.toLowerCase(), [title.document.id]);
    await inCompany(scope, async (tx) => {
      await port.onDocumentAuthorized(tx, scope, note, CANCELLER);
      if (environment !== 'homologacao') await contract.returns.recordReturn(tx, scope, { fiscalDocumentId: note.id, originalDocumentId: original.id, amountCents: returnCents, factDate: note.factDate });
    });
    return { title, original, note };
  }
  /** Títulos da nota original (na produção, o leitor fiscal acha a venda da nota; aqui a nota é sintética). */
  const titles = new Map<string, string[]>();

  const cancel = (scope: Scope, note: FiscalDocumentFact, cancelledAt = '2026-01-08T15:00:00.000Z') =>
    inCompany(scope, (tx) => port.onDocumentCancelled(tx, scope, { ...note, cancelledAt }, CANCELLER));
  const byMonth = async (scope: Scope) => Object.fromEntries((await admin.query<{ month: string; cents: string }>(`SELECT e.competence AS month, sum(e.amount_cents)::text AS cents FROM fin_ledger_entries e
    JOIN fin_categories c ON c.id = e.category_id WHERE e.company_id = $1 AND e.basis = 'competencia' AND c.system_key = 'devolucoes_notas' GROUP BY 1 ORDER BY 1`, [scope.companyId])).rows.map((row) => [row.month, Number(row.cents)]));
  const close = async (scope: Scope, to: string) => {
    const periods = new FinancePeriodService(postgresFinancePeriodBackend(database), clock);
    const { previewHash } = await periods.preview(scope, 'fechar', to);
    await periods.change({ scope, actorId: 'gestora', audit: async () => undefined }, 'fechar', { closedThrough: to, previewHash, idempotencyKey: `per-${randomUUID()}` });
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const record = (event: Parameters<AuditTrailService['recordInTransaction']>[1], tx: DatabaseTransaction, actor: FinanceActor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: record, now: clock }));
    const calculations = { get: async () => ({ result: { items: [{ taxes: [{ taxKind: 'icms' as const, amountCents: 900, informative: false, withheld: false }] }] } }) };
    contract = postgresFiscalFinanceContract({ audit: record, calculations, now: clock, titles: { titlesOf: async (_tx, _scope, id) => titles.get(id) ?? [] } });
    port = withSettlementEffects(new FiscalAccountingRecorder({ calculations, timeZones: postgresEstablishmentTimeZones, now: clock }) as unknown as FiscalAccountingPort, contract.settlement as never);
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO DIN-1', 'active')", [tenantId, `tenant-din1-cam-${tenantId}`]);
  }, 60_000);
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const byBasis = async (scope: Scope, basis: 'caixa' | 'competencia') => Object.fromEntries((await admin.query<{ competence: string; cents: number }>(`SELECT competence, sum(amount_cents)::int AS cents
    FROM fin_ledger_entries WHERE company_id = $1 AND basis = $2 GROUP BY 1 ORDER BY 1`, [scope.companyId, basis])).rows.map((row) => [row.competence, row.cents]));
  async function paidInDecember(scope: Scope, cents: number) {
    const title = await inCompany(scope, (tx) => ledger.createDocument(tx, PERSON, scope, { direction: 'receber', description: 'Titulo SINTETICO', competenceDate: '2025-12-10', origin: 'manual', ownerId: 'dono',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: cents }], installments: [{ dueDate: '2025-12-20', amountCents: cents }], idempotencyKey: `cam-${randomUUID()}` }));
    return inCompany(scope, (tx) => ledger.settle(tx, PERSON, scope, { installmentId: title.installments[0]!.id, paidOn: '2025-12-20', bankAccountId: defaultBankAccountId(scope), method: 'pix', source: 'manual',
      idempotencyKey: `cam-${randomUUID()}` }));
  }
  const undo = (scope: Scope, settlementId: string) => inCompany(scope, (tx) => ledger.reverseSettlement(tx, PERSON, scope, { settlementId, reason: 'Devolvido', idempotencyKey: `cam-${randomUUID()}` }));

  it('rotas: só quem edita fecha, só quem aprova reabre, com motivo; o banco guarda a pessoa da sessão e passa a recusar o mês', async () => {
    const scope = await company();
    const stamp = '2025-12-01T00:00:00.000Z';
    const context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      usersFallbackData: { users: [{ id: ACTOR_ID, email: 'pessoa-din1@exemplo.test', status: 'active', profile: { displayName: 'Pessoa SINTETICO' }, createdAt: stamp, updatedAt: stamp }] },
      companiesFallbackData: { companies: [{ id: scope.companyId, tenantId, slug: `din1-${scope.companyId.slice(0, 8)}`, name: 'Empresa SINTETICO', status: 'active', type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: { tenantMemberships: [{ actorId: ACTOR_ID, tenantId, role: 'operator', status: 'active' }], companyMemberships: [{ actorId: ACTOR_ID, tenantId, companyId: scope.companyId, role: 'manager', status: 'active' }] },
      financePeriodLock: { backend: postgresFinancePeriodBackend(database) as never, audit, now: clock },
    });
    try {
      await context.app.ready();
      let current: EffectiveAccess = setupAccess();
      vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => current);
      const issued = Math.floor(Date.now() / 1_000);
      const token = await new SignJWT({ tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId, companyId: scope.companyId }] }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test')
        .setAudience('dz23-api-test').setSubject(ACTOR_ID).setIssuedAt(issued).setExpirationTime(issued + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
      const call = async (method: 'GET' | 'POST', path: string, payload?: object, signed = true) => {
        const response = await context.app.inject({ method, url: `/api/finance/${path}`, ...(signed ? { headers: { authorization: `Bearer ${token}` } } : {}), ...(payload ? { payload } : {}) });
        return { status: response.statusCode, body: JSON.parse(response.body) as { data: { preview: { previewHash: string }; closedThrough: string | null } } };
      };
      const hashOf = async (action: string, closedThrough: string | null) => (await call('POST', 'period-lock/preview', { action, closedThrough })).body.data.preview.previewHash;
      const input = (closedThrough: string | null, previewHash: string, reason?: string) => ({ closedThrough, previewHash, idempotencyKey: `rota-${randomUUID()}`, ...(reason ? { reason } : {}) });
      const blank = 'a'.repeat(64);

      expect((await call('GET', 'period-lock', undefined, false)).status).toBe(401);
      // Quem pode passa pela porta e recebe a recusa da regra: prévia velha (409) ou nenhum mês fechado para reabrir (422).
      for (const [profile, close, reopen] of [[setupAccess(), 403, 403], [setupAccess('view'), 403, 403], [setupAccess('view', 'approve'), 403, 422], [setupAccess('view', 'edit'), 409, 403]] as const) {
        current = profile;
        expect((await call('POST', 'period-lock/close', input('2025-12-31', blank))).status).toBe(close);
        expect((await call('POST', 'period-lock/reopen', input(null, blank, 'Conferir'))).status).toBe(reopen);
      }
      current = setupAccess('view', 'edit');
      const closing = input('2025-12-31', await hashOf('fechar', '2025-12-31'));
      expect((await call('POST', 'period-lock/close', closing)).status).toBe(201);
      expect((await call('POST', 'period-lock/close', closing)).status).toBe(200);
      expect((await call('GET', 'period-lock')).body.data.closedThrough).toBe('2025-12-31');
      await expect(paidInDecember(scope, 100)).rejects.toMatchObject({ code: 'FINANCE_PERIOD_CLOSED' });
      current = setupAccess('view', 'approve');
      const hash = await hashOf('reabrir', null);
      expect((await call('POST', 'period-lock/reopen', input(null, hash))).status).toBe(400);
      expect((await call('POST', 'period-lock/reopen', input(null, hash, 'Corrigir um lançamento'))).status).toBe(201);
      await paidInDecember(scope, 100);
      expect((await admin.query('SELECT action, created_by, reason FROM fin_period_lock_events WHERE company_id = $1 ORDER BY created_at', [scope.companyId])).rows)
        .toEqual([{ action: 'fechar', created_by: ACTOR_ID, reason: null }, { action: 'reabrir', created_by: ACTOR_ID, reason: 'Corrigir um lançamento' }]);
    } finally {
      vi.restoreAllMocks();
      await context.close();
    }
  }, 120_000);

  it('fluxo de caixa, DRE por caixa e o arquivo exportado de dezembro ficam iguais depois do estorno; janeiro recebe a diferença', async () => {
    const scope = await company();
    const paid = await paidInDecember(scope, 100_001);
    await paidInDecember(scope, 2_000);
    await close(scope, '2025-12-31');
    const run = async (report: typeof dreReport | typeof cashFlowReport, month: string, query: Record<string, unknown>) => {
      const result = await runReport(report as typeof dreReport, reportScopeOf({ ...scope, actorId: 'dono', access: OWNER, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now }),
        { preset: 'personalizado', from: `${month}-01`, to: `${month}-31`, ...query }, { executor: postgresReportReadExecutor(database), now: clock, metricLookup: metricLookupOf([...METRIC_CATALOG]) });
      for (const line of result.reconciliation) expect(line.differenceCents).toBe(0);
      const file = await renderReportExport('csv', { ...result, generatedAt: '2026-01-10T15:00:00.000Z', dataAsOf: '2026-01-10T15:00:00.000Z', restricted: [...result.restricted], columns: [...result.columns], rows: result.rows as never,
        totals: result.totals, reconciliation: [...result.reconciliation], limitations: [...result.limitations] });
      return { totals: result.totals, rows: result.rows, csv: Buffer.from(file.body).toString('utf8') };
    };
    const both = async (month: string) => [await run(cashFlowReport, month, { granularity: 'mes' }), await run(cashFlowReport, month, { granularity: 'dia', pageSize: '100' }), await run(dreReport, month, { basis: 'caixa' })];
    const before = await both('2025-12');
    expect(before[0]!.totals).toMatchObject({ fluxo_entradas_realizadas: 102_001, fluxo_saidas_realizadas: 0 });
    expect(before[0]!.csv).toContain('1020,01');
    await undo(scope, paid.settlement.id);
    expect((await both('2025-12')).map((item) => [item.totals, item.csv])).toEqual(before.map((item) => [item.totals, item.csv]));
    const january = await both('2026-01');
    const net = (totals: Record<string, number | null>) => totals.fluxo_entradas_realizadas! - totals.fluxo_saidas_realizadas!;
    expect(net(january[0]!.totals)).toBe(-100_001);
    expect(january[2]!.totals.dre_resultado).toBe(-100_001);
    expect(january[0]!.csv).toContain('1000,01');
  }, 120_000);

  /** Como os lançamentos de antes do registro contábil e da ligação com a nota: só o razão existe. */
  async function forgetLinks(scope: Scope) {
    for (const table of ['fiscal_settlement_links', 'accounting_events']) {
      await admin.query('BEGIN');
      await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(`DELETE FROM public.${table} WHERE company_id = $1`, [scope.companyId]);
      await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    }
  }

  it('dado antigo, sem evento contábil nem ligação: a baixa estorna em janeiro e a devolução cancelada é desfeita uma vez', async () => {
    const scope = await company();
    const paid = await paidInDecember(scope, 40_001);
    const { note } = await returned(scope, [100_000], 20_000);
    await forgetLinks(scope);
    await close(scope, '2025-12-31');
    const december = [await byBasis(scope, 'caixa'), await byBasis(scope, 'competencia')].map((months) => months['2025-12']);
    await undo(scope, paid.settlement.id);
    await cancel(scope, note);
    await cancel(scope, note);
    expect(await byBasis(scope, 'caixa')).toEqual({ '2025-12': december[0], '2026-01': -40_001 });
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000, '2026-01': 20_000 });
    expect((await byBasis(scope, 'competencia'))['2025-12']).toBe(december[1]);
    expect((await admin.query("SELECT DISTINCT competence FROM accounting_events WHERE company_id = $1 AND event_type LIKE '%reversed'", [scope.companyId])).rows).toEqual([{ competence: '2026-01' }]);
  });
});
