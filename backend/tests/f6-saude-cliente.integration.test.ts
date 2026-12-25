import { randomInt, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/ledger.repository.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor, reportRunContextOf, reportScopeOf } from '../api/src/reports/engine/index.js';
import { postgresCustomerHealthReader } from '../api/src/reports/indicators/customer-health.reader.js';
import { HEALTH_SOURCES, customerHealth } from '../api/src/reports/indicators/customer-health.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { CustomerHealthQuery, CustomerHealthResult, HealthSource } from '../api/src/reports/indicators/customer-health.service.js';

/*
 * F6-I2 no Postgres real (banco descartável dz23_f6_i2, todas as migrações), como dz23_app com RLS forçado, na transação
 * READ ONLY REPEATABLE READ do motor. Dados SINTETICOS; agora = 21/12/2026 12:00 em Brasília; pesos padrão 30/30/20/20.
 *   Ávila (da Ana): negócio ganho + conversa resolvida há 10 dias → 100; 3 parcelas (1 vencida, 2 pagas) → 65; atendimento 85;
 *     recência 80 − 10 (tarefa de 20/12) = 70 → 8050 ÷ 100 = 80,5 → 80 (par).
 *   Bruna: nada além do cadastro de 80 dias atrás → recência 90 − 40 = 50; o resto sem dado → 50.
 *   Caio: 1 parcela vencida (→ 55) e 1 a vencer; cadastro há 10 dias → 85 → (1500+1650+1000+1700) ÷ 100 = 58,5 → 58 (par).
 *   Fornecedor, demonstração e apagado não entram; a conta a PAGAR do Caio não conta. Empresa B (mesmo inquilino) tem a dela.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string };
const NOW = new Date('2026-12-21T15:00:00.000Z');
const ANA = 'u-ana';
const OTHER = 'u-outro';
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

const profile = (grants: Array<[string, boolean]>, isOwner = false): EffectiveAccess => ({
  profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner,
  grants: grants.map(([resource, ownOnly]) => ({ resource, actions: ['view'], ownOnly })) as EffectiveAccess['grants'],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER = profile([], true);
const SELLER = profile([['customers', true], ['reports', false], ['sales', true], ['inbox', true], ['tasks', true]]);
const ledgerActor: FinanceActor = { actorId: ANA, access: 'system', via: 'api' };

describeWithDatabase('F6-I2: saúde do cliente no PostgreSQL (RLS, razão financeiro e configuração da empresa)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: Scope;
  let B: Scope;
  let avila = '';
  let bruna = '';
  let caio = '';
  let clienteB = '';

  async function party(scope: Scope, name: string, createdAt: string, options: { roles?: string[]; ownerId?: string; isDemo?: boolean; deleted?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, is_demo, created_at, updated_at, created_by, updated_by, deleted_at)
       VALUES ($1, $2, $3, 'pj', $4, $5, 'cnpj', $6, $7, $8, $9, $9, 'teste:f6i2', 'teste:f6i2', $10)`,
      [id, scope.tenantId, scope.companyId, options.roles ?? ['customer'], `${name} SINTETICO`, `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`,
        options.ownerId ?? OTHER, options.isDemo ?? false, createdAt, options.deleted ? createdAt : null],
    );
    return id;
  }

  async function wonDeal(scope: Scope, partyId: string, ownerId: string): Promise<void> {
    const [pipeline, stage] = [randomUUID(), randomUUID()];
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, 'Funil SINTETICO', 'teste:f6i2')`, [pipeline, scope.tenantId, scope.companyId]);
    await admin.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, position, kind, created_by) VALUES ($1, $2, $3, $4, 'Contrato assinado SINTETICO', 0, 'ganha', 'teste:f6i2')`,
      [stage, scope.tenantId, scope.companyId, pipeline]);
    await admin.query(
      `INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, party_id, title, value, owner_id, status, won_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'Oportunidade SINTETICO', 100, $7, 'ganha', '2026-12-10T12:00:00Z', 'teste:f6i2')`,
      [randomUUID(), scope.tenantId, scope.companyId, pipeline, stage, partyId, ownerId]);
  }

  async function record(scope: Scope, resource: string, data: Record<string, unknown>, updatedAt = NOW.toISOString()): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'teste:f6i2', 'teste:f6i2', $6, $6)`,
      [id, scope.tenantId, scope.companyId, resource, JSON.stringify(data), updatedAt]);
    return id;
  }

  const run = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const tenant = await createTenantWithCompanies(admin, 'f6i2', 2);
    [A, B] = tenant.scopes as [Scope, Scope];

    avila = await party(A, 'Ávila', daysAgo(300), { ownerId: ANA });
    bruna = await party(A, 'Bruna', daysAgo(80));
    caio = await party(A, 'Caio', daysAgo(10));
    await party(A, 'Fornecedor', daysAgo(10), { roles: ['supplier'] });
    await party(A, 'Demonstração', daysAgo(10), { isDemo: true });
    await party(A, 'Apagado', daysAgo(10), { deleted: true });
    clienteB = await party(B, 'Cliente da B', daysAgo(10));

    await wonDeal(A, avila, ANA);
    await record(A, 'whatsapp', { recordType: 'inbox_thread', clientId: avila, status: 'Resolvida', ownerId: ANA, slaDueAt: daysAgo(9) }, daysAgo(10));
    await record(A, 'whatsapp', { recordType: 'inbox_thread', clientId: bruna, status: 'Aberta', ownerId: OTHER, __demo: true });
    await record(A, 'whatsapp', { recordType: 'connection', status: 'open' });
    await record(A, 'tasks', { title: 'Tarefa SINTETICO', clientId: avila, status: 'Aberta', dueAt: '2026-12-20', ownerId: ANA });
    await record(A, 'tasks', { title: 'Tarefa SINTETICO', contactId: avila, status: 'Aberta', dueDate: '2026-12-21', ownerId: ANA });
    // Registro da B com o id do cliente da A: nunca pode contar na A.
    await record(B, 'tasks', { title: 'Tarefa SINTETICO', clientId: avila, status: 'Aberta', dueAt: '2026-01-01', ownerId: ANA });

    for (const scope of [A, B]) await run(scope, (tx) => provisionFinanceDefaults(tx, scope));
    const service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const account = (await run(A, (tx) => new DrizzleFinanceSetupRepository().saveBankAccount(tx, A, { name: 'Conta SINTETICO', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, ANA))).id;
    const title = (partyId: string, dueDate: string, direction: 'receber' | 'pagar' = 'receber') => run(A, (tx) => service.createDocument(tx, ledgerActor, A, {
      direction, partyId, description: 'Título SINTETICO', competenceDate: '2026-11-01', origin: 'manual', ownerId: ANA,
      allocations: [{ categoryId: defaultCategoryId(A, direction === 'receber' ? 'servicos' : 'aluguel'), amountCents: 10_000 }], installments: [{ dueDate, amountCents: 10_000 }], idempotencyKey: `i2-${randomUUID()}`,
    }));
    for (const due of ['2026-11-05', '2026-11-06']) {
      const paid = await title(avila, due);
      await run(A, (tx) => service.settle(tx, ledgerActor, A, { installmentId: paid.installments[0]!.id, paidOn: due, bankAccountId: account, method: 'pix', source: 'manual', idempotencyKey: `i2-baixa-${randomUUID()}` }));
    }
    await title(avila, '2026-11-20');
    await title(caio, '2026-12-01');
    await title(caio, '2026-12-28');
    await title(caio, '2026-12-01', 'pagar');
  }, 180_000);

  // Sem limpeza linha a linha: o razão é só-inserção; o banco descartável é apagado no fim da tarefa (limpar.ps1).
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  async function healthOf(scope: Scope, access: EffectiveAccess, query: Partial<CustomerHealthQuery> = {}): Promise<CustomerHealthResult> {
    const timeZone = await postgresCompanyTimeZone(database)(scope);
    const reportScope = reportScopeOf({ ...scope, actorId: ANA, access, memberBusinessUnitIds: [], timeZone, now: NOW });
    return postgresReportReadExecutor(database).run({ ...scope, businessUnitIds: reportScope.businessUnitIds, statementTimeoutMs: 15_000 }, (snapshot) =>
      customerHealth({ ctx: reportRunContextOf(reportScope, snapshot, NOW), query: { page: 1, pageSize: 50, ...query }, enabledSources: new Set<HealthSource>(HEALTH_SOURCES), reader: postgresCustomerHealthReader }));
  }
  const values = (result: CustomerHealthResult, id: string) => result.items.find((item) => item.customerId === id)?.factors.map((factor) => factor.value);

  it('dono: os três clientes com a conta feita à mão, do pior para o melhor', async () => {
    const result = await healthOf(A, OWNER);
    expect(result.items.map((item) => [item.customerId, item.score])).toEqual([[bruna, 50], [caio, 58], [avila, 80]]);
    expect(values(result, avila)).toEqual([100, 65, 85, 70]);
    expect(values(result, bruna)).toEqual([50, 50, 50, 50]);
    expect(values(result, caio)).toEqual([50, 55, 50, 85]);
    expect(result.summary).toEqual({ customerCount: 3, averageScore: 63, faixas: { critico: 0, em_risco: 0, neutro: 2, saudavel: 1, promotor: 0 } });
    expect(result).toMatchObject({ estimate: true, restricted: [], partial: false });
  });

  it('parcelas vencidas por cliente = as da lista de títulos (mesmo corte de vencida)', async () => {
    const facts = await run(A, (tx) => postgresCustomerHealthReader.receivables(tx, { ...A, today: '2026-12-21' }));
    for (const partyId of [avila, caio]) {
      const titles = await run(A, (tx) => new DrizzleFinanceLedgerRepository().listTitles(tx, A, { direction: 'receber', partyId, today: '2026-12-21', page: 1, pageSize: 50 }, { costCenterIds: 'all', bankAccountIds: 'all' }));
      expect(facts.find((row) => row.customerId === partyId)).toEqual({
        customerId: partyId, titleCount: titles.total, overdueCount: titles.items.filter((item) => item.overdue).length, paidCount: titles.items.filter((item) => item.status === 'paga').length,
      });
    }
  });

  it('vendedor com "só os seus" e sem financeiro: só o cliente dele, financeiro neutro e restricted, parcial', async () => {
    const result = await healthOf(A, SELLER);
    expect(result.items.map((item) => item.customerId)).toEqual([avila]);
    expect(values(result, avila)).toEqual([100, 50, 85, 70]);
    // (3000 + 1500 + 1700 + 1400) ÷ 100 = 76.
    expect(result.items[0]).toMatchObject({ score: 76 });
    expect(result).toMatchObject({ restricted: ['financeiro'], partial: true });
  });

  it('empresa B vê só o cliente dela; nada da A', async () => {
    const result = await healthOf(B, OWNER);
    expect(result.items.map((item) => item.customerId)).toEqual([clienteB]);
    expect(values(result, clienteB)).toEqual([50, 50, 50, 85]);
  });

  it('pesos e ajuste manual vêm da configuração gravada da empresa, e a da B não vale na A', async () => {
    const thresholds = { critical: 25, atRisk: 50, neutral: 70, healthy: 85 };
    await record(B, 'health-score-settings', { recordType: 'health_score_settings', weights: { engajamento: 0, financeiro: 0, suporte: 0, recencia: 1 }, thresholds, overrides: { [avila]: 1 } });
    expect((await healthOf(A, OWNER)).items.find((item) => item.customerId === avila)?.score).toBe(80);
    await record(A, 'health-score-settings', { recordType: 'health_score_settings', weights: { engajamento: 0.25, financeiro: 0.25, suporte: 0.25, recencia: 0.25 }, thresholds, overrides: { [bruna]: 10 } });
    const result = await healthOf(A, OWNER);
    // Ávila: (100+65+85+70) × 25 = 8000 → 80; Caio: (50+55+50+85) × 25 = 6000 → 60.
    expect(result.items.map((item) => [item.customerId, item.score])).toEqual([[bruna, 10], [caio, 60], [avila, 80]]);
    expect(result.items[0]).toMatchObject({ faixa: 'critico', calculatedScore: 50, manualOverride: 10 });
    expect((await healthOf(A, OWNER, { faixa: 'critico' })).total).toBe(1);
    expect((await healthOf(A, OWNER, { busca: 'AVILA' })).items.map((item) => item.customerId)).toEqual([avila]);
  });
});
