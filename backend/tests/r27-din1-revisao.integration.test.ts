import { createHash, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FiscalAccountingRecorder, postgresEstablishmentTimeZones } from '../api/src/accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ReconciliationService, postgresReconciliationDeps } from '../api/src/banking/reconciliation/reconciliation.service.js';
import { DrizzleReconciliationRepository } from '../api/src/banking/reconciliation/reconciliation.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { PostgresDashboardSettled } from '../api/src/dashboard/dashboard-finance.source.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DreService, postgresDreBackend } from '../api/src/finance/dre/dre.service.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { FinancePeriodService, postgresFinancePeriodBackend } from '../api/src/finance/period-lock/index.js';
import { DrizzleFinanceSetupRepository, defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresFiscalFinanceContract, withSettlementEffects } from '../api/src/fiscal/settlement/index.js';
import { postgresKpisReader } from '../api/src/reports/library/kpis.reader.js';
import { REPORT_CHECKS } from '../api/src/reports/reconciliation/raw-totals.reader.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { FiscalAccountingPort, FiscalDocumentFact } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';

/*
 * R27 DIN-1, revisão (R-DIN-05 a R-DIN-07), Postgres real: o que a pessoa vê de um mês fechado não muda depois. O grupo do DRE vale do primeiro
 * mês aberto em diante; indicadores seguem o dinheiro (a diferença do estorno aparece no mês dele); há uma pendência por fato, que se encerra
 * quando o fato é desfeito; o financeiro e o evento contábil do cancelamento usam a mesma data. O banco só fecha mês terminado no relógio
 * real: dezembro de 2025 e janeiro de 2026. Dados SINTETICO.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const auditRequest = { id: 'req-din1-revisao', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const SALE: FinanceActor = { actorId: 'sistema:venda', access: 'system', via: 'venda' };
const PERSON: FinanceActor = { actorId: 'pessoa-1', access: { isOwner: true } as never, via: 'api' };
const CANCELLER = { actorId: 'pessoa-cancelou', actorKind: 'pessoa' as const };
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('R27 DIN-1: mês fechado não muda, pendência única e mesma data', () => {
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
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO DIN-1', 'active')", [companyId, tenantId, `din1-rev-${companyId}`]);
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
  async function returned(scope: Scope, installments: number[], returnCents: number, options: { on?: string; settle?: number[]; environment?: FiscalDocumentFact['environment'] } = {}) {
    const total = installments.reduce((sum, value) => sum + value, 0);
    const title = await inCompany(scope, (tx) => ledger.createDocument(tx, SALE, scope, { direction: 'receber', description: 'Venda SINTETICO', competenceDate: '2025-12-10', origin: 'venda', originRef: randomUUID(),
      ownerId: 'dona-da-venda', allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: total }],
      installments: installments.map((amountCents, index) => ({ dueDate: `2026-0${index + 1}-10`, amountCents })), idempotencyKey: `venda-${randomUUID()}` }));
    for (const index of options.settle ?? []) await pay(scope, title.installments[index]!.id, installments[index]!, '2025-12-12');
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

  const pay = (scope: Scope, installmentId: string, principalCents: number, paidOn = '2026-01-05') => inCompany(scope, (tx) => ledger.settle(tx, PERSON, scope, { installmentId, paidOn,
    bankAccountId: defaultBankAccountId(scope), method: 'pix', principalCents, fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `din1-${randomUUID()}` }));
  const cancel = (scope: Scope, note: FiscalDocumentFact, cancelledAt = '2026-01-08T15:00:00.000Z') =>
    inCompany(scope, (tx) => port.onDocumentCancelled(tx, scope, { ...note, cancelledAt }, CANCELLER));
  const open = async (documentId: string) => (await admin.query<{ open: number; status: string }>(`SELECT (amount_cents - paid_cents)::int AS open, status FROM fin_installments WHERE document_id = $1 ORDER BY number`, [documentId])).rows.map((row) => [row.open, row.status]);
  const credit = async (scope: Scope, noteId: string) => (await admin.query<{ id: string; status: string; installment: string }>(`SELECT d.id::text AS id, d.status, i.id::text AS installment FROM fin_documents d JOIN fin_installments i ON i.document_id = d.id
    WHERE d.company_id = $1 AND d.origin = 'nota_fiscal' AND d.origin_ref = $2`, [scope.companyId, noteId])).rows[0]!;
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
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO DIN-1', 'active')", [tenantId, `tenant-din1-rev-${tenantId}`]);
  }, 60_000);
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });


  const EVERY = { costCenterIds: 'all', bankAccountIds: 'all' } as const;
  const record = (event: Parameters<AuditTrailService['recordInTransaction']>[1], tx: DatabaseTransaction, actor: FinanceActor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);
  const byBasis = async (scope: Scope, basis: 'caixa' | 'competencia') => Object.fromEntries((await admin.query<{ competence: string; cents: number }>(`SELECT competence, sum(amount_cents)::int AS cents
    FROM fin_ledger_entries WHERE company_id = $1 AND basis = $2 GROUP BY 1 ORDER BY 1`, [scope.companyId, basis])).rows.map((row) => [row.competence, row.cents]));
  const facts = async (scope: Scope) => (await admin.query<{ kind: string; subject: string; cents: number; status: string }>(`SELECT kind, subject_kind AS subject, amount_cents::int AS cents, status
    FROM fin_late_facts WHERE company_id = $1 ORDER BY status, kind, subject_kind, amount_cents`, [scope.companyId])).rows;
  const openFacts = async (scope: Scope) => (await facts(scope)).filter((row) => row.status === 'aberta').map(({ status: _status, ...row }) => row);
  const title = (scope: Scope, cents: number, extra: Record<string, unknown> = {}, actor: FinanceActor = PERSON) => inCompany(scope, (tx) => ledger.createDocument(tx, actor, scope, {
    direction: 'receber', description: 'Titulo SINTETICO', competenceDate: '2025-12-10', origin: 'manual', ownerId: 'dono', allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: cents }],
    installments: [{ dueDate: '2025-12-20', amountCents: cents }], idempotencyKey: `rev-${randomUUID()}`, ...extra } as never));
  const undoPay = (scope: Scope, settlementId: string) => inCompany(scope, (tx) => ledger.reverseSettlement(tx, PERSON, scope, { settlementId, reason: 'Devolvido', idempotencyKey: `rev-${randomUUID()}` }));
  const reopen = async (scope: Scope, to: string | null) => {
    const periods = new FinancePeriodService(postgresFinancePeriodBackend(database), clock);
    const { previewHash } = await periods.preview(scope, 'reabrir', to);
    await periods.change({ scope, actorId: 'gestora', audit: async () => undefined }, 'reabrir', { closedThrough: to, previewHash, reason: 'Ajuste SINTETICO', idempotencyKey: `per-${randomUUID()}` });
  };
  /** A conferência dos relatórios, refeita da fonte bruta. */
  const raw = async (scope: Scope, key: string, month: string, last: string, name?: string) => {
    const variant = REPORT_CHECKS.find((check) => check.reportKey === key)!.variants.find((item) => name === undefined || item.name === name)!;
    return inCompany(scope, (tx) => variant.read(tx, { ...scope, timeZone: 'America/Sao_Paulo', today: '2026-01-10', now: clock().toISOString(), from: `${month}-01`, to: `${month}-${last}` } as never));
  };

  describe('grupo do DRE (R-DIN-05)', () => {
    const saveGroup = (scope: Scope, id: string, dreGroup: string) => inCompany(scope, (tx) => new DrizzleFinanceSetupRepository().saveCategory(tx, scope, { id, dreGroup } as never, 'gestora'));
    const newCategory = async (scope: Scope) => (await inCompany(scope, (tx) => new DrizzleFinanceSetupRepository().saveCategory(tx, scope, { name: 'Despesa SINTETICO', kind: 'despesa', dreGroup: 'despesas_operacionais' } as never, 'gestora'))).id;
    const result = async (scope: Scope, month: string, basis: 'caixa' | 'competencia' = 'competencia') => {
      const report = await new DreService(postgresDreBackend(database)).report(scope, EVERY as never, { from: month, to: month, basis });
      expect(report.ledgerCheck.differenceCents).toBe(0);
      return { lucro: report.lines.find((line) => line.key === 'lucro_liquido')!.totalCents, fora: report.lines.filter((line) => /retirad|investi/u.test(line.key)).reduce((sum, line) => sum + line.totalCents, 0) };
    };
    const expense = (scope: Scope, categoryId: string, on: string, cents: number) => title(scope, cents, { direction: 'pagar', competenceDate: on, allocations: [{ categoryId, amountCents: cents }], installments: [{ dueDate: on, amountCents: cents }] });

    it('trocar o grupo com dezembro fechado: dezembro mantém o lucro; janeiro já usa o grupo novo; a conferência concorda', async () => {
      const scope = await company();
      const category = await newCategory(scope);
      await title(scope, 100_000);
      await expense(scope, category, '2025-12-10', 10_000);
      await close(scope, '2025-12-31');
      const before = await result(scope, '2025-12');
      expect(before.lucro).toBe(90_000);
      await saveGroup(scope, category, 'retiradas');
      await expense(scope, category, '2026-01-05', 3_000);
      expect(await result(scope, '2025-12')).toEqual(before);
      expect((await result(scope, '2026-01')).lucro).toBe(0);
      const checks = REPORT_CHECKS.find((check) => check.reportKey === 'dre_gerencial')!.variants;
      for (const variant of checks) {
        if (!/compet/u.test(variant.name)) continue;
        expect(await raw(scope, 'dre_gerencial', '2025-12', '31', variant.name)).toMatchObject({ dre_resultado: 90_000 });
        expect(await raw(scope, 'dre_gerencial', '2026-01', '31', variant.name)).toMatchObject({ dre_resultado: 0 });
      }
    });

    it('sem mês fechado, vale para tudo, como sempre; duas trocas e a reabertura guardam o que cada mês fechado mostrava', async () => {
      const scope = await company();
      const category = await newCategory(scope);
      await expense(scope, category, '2025-11-10', 1_000);
      await expense(scope, category, '2025-12-10', 2_000);
      await saveGroup(scope, category, 'retiradas');
      expect([(await result(scope, '2025-11')).lucro, (await result(scope, '2025-12')).lucro]).toEqual([0, 0]);
      await saveGroup(scope, category, 'despesas_operacionais');
      await close(scope, '2025-11-30');
      await saveGroup(scope, category, 'retiradas');
      expect([(await result(scope, '2025-11')).lucro, (await result(scope, '2025-12')).lucro]).toEqual([-1_000, 0]);
      await close(scope, '2025-12-31');
      await saveGroup(scope, category, 'despesas_operacionais');
      expect([(await result(scope, '2025-11')).lucro, (await result(scope, '2025-12')).lucro]).toEqual([-1_000, 0]);
      // Reabrir sozinho não muda número; a troca seguinte vale do primeiro mês aberto em diante.
      await reopen(scope, '2025-11-30');
      expect((await result(scope, '2025-12')).lucro).toBe(0);
      await saveGroup(scope, category, 'deducoes');
      expect([(await result(scope, '2025-11')).lucro, (await result(scope, '2025-12')).lucro]).toEqual([-1_000, -2_000]);
    });

    it('outra empresa não enxerga nem altera a vigência; o tipo da categoria usada continua travado', async () => {
      const scope = await company();
      const other = await company();
      const category = await newCategory(scope);
      await expense(scope, category, '2025-12-10', 2_000);
      await close(scope, '2025-12-31');
      await saveGroup(scope, category, 'retiradas');
      const count = (on: Scope) => inCompany(on, async (tx) => (await tx.execute('SELECT count(*)::int AS n FROM fin_category_closed_groups' as never)).rows[0]);
      expect([await count(scope), await count(other)]).toEqual([{ n: 1 }, { n: 0 }]);
      await expect(inCompany(scope, (tx) => tx.execute(`UPDATE fin_category_closed_groups SET dre_group = 'custos'` as never))).rejects.toThrow();
      await expect(inCompany(scope, (tx) => tx.execute(`UPDATE fin_categories SET kind = 'receita' WHERE id = '${category}'` as never))).rejects.toThrow();
    });
  });

  it('indicadores: estorno em janeiro não muda o prazo, a base nem a contagem de dezembro; a diferença entra em janeiro', async () => {
    const scope = await company();
    const first = await title(scope, 100_000);
    const second = await title(scope, 100_000);
    const paid = await pay(scope, first.installments[0]!.id, 100_000, '2025-12-15');
    await pay(scope, second.installments[0]!.id, 100_000, '2025-12-30');
    await close(scope, '2025-12-31');
    const read = (from: string, to: string) => inCompany(scope, async (tx) => {
      const days = await new PostgresDashboardSettled().settledByDay(tx, scope, 'receber', EVERY, { from, to });
      return { dinheiro: days.reduce((sum, day) => sum + day.cents, 0), recebimentos: days.reduce((sum, day) => sum + day.settlements, 0),
        prazo: await postgresKpisReader.settlements(tx, { ...scope, from, to, direction: 'receber' } as never) };
    });
    const december = await read('2025-12-01', '2025-12-31');
    expect(december).toMatchObject({ dinheiro: 200_000, recebimentos: 2, prazo: { byDays: [{ days: 5, valueCents: 100_000 }, { days: 20, valueCents: 100_000 }], totalCents: 200_000 } });
    const kpis = await raw(scope, 'indicadores', '2025-12', '31');
    expect(kpis.pmr_dias).toBe(12);
    await undoPay(scope, paid.settlement.id);
    expect(await read('2025-12-01', '2025-12-31')).toEqual(december);
    expect(await raw(scope, 'indicadores', '2025-12', '31')).toMatchObject({ pmr_dias: 12 });
    expect(await read('2026-01-01', '2026-01-31')).toMatchObject({ dinheiro: -100_000, recebimentos: 0, prazo: { byDays: [{ days: 5, valueCents: -100_000 }], totalCents: -100_000 } });
    expect((await raw(scope, 'indicadores', '2026-01', '31')).pmr_dias).toBeNull();
    // No período que tem a baixa e o estorno, os dois se anulam.
    expect(await read('2025-12-01', '2026-01-31')).toMatchObject({ dinheiro: 100_000, recebimentos: 1, prazo: { byDays: [{ days: 20, valueCents: 100_000 }], totalCents: 100_000 } });
  });

  describe('uma pendência por fato, que se encerra quando o fato é desfeito', () => {
    it('crédito usado: o pagamento é estornado, a pendência dele se encerra e o crédito volta a poder ser cancelado por inteiro', async () => {
      const scope = await company();
      const { note } = await returned(scope, [100_000], 20_000, { settle: [0] });
      const { installment } = await credit(scope, note.id);
      const used = await pay(scope, installment, 3_001);
      await cancel(scope, note);
      expect(await openFacts(scope)).toEqual([{ kind: 'credito_usado', subject: 'baixa', cents: 3_001 }]);
      await undoPay(scope, used.settlement.id);
      expect(await openFacts(scope)).toEqual([]);
      await cancel(scope, note);
      expect(await openFacts(scope)).toEqual([]);
      expect(await byMonth(scope)).toEqual({ '2025-12': -20_000, '2026-01': 20_000 });
    });

    const SYSTEM: FinanceActor = { actorId: 'sistema:cobranca', access: 'system', via: 'conciliacao' as never, lateFacts: 'data_aberta' } as FinanceActor;

    it('título lançado e baixado de uma vez: uma pendência só; repetir o pedido reconhece; cancelar o título a encerra', async () => {
      const scope = await company();
      await close(scope, '2025-12-31');
      const key = `rev-${randomUUID()}`;
      const make = () => title(scope, 1_590, { origin: 'conciliacao', idempotencyKey: key, settleNow: { paidOn: '2025-12-12', bankAccountId: defaultBankAccountId(scope), method: 'pix' } }, SYSTEM);
      const created = await make();
      expect(await openFacts(scope)).toEqual([{ kind: 'fato_atrasado', subject: 'titulo', cents: 1_590 }]);
      expect((await make()).replayed).toBe(true);
      await inCompany(scope, (tx) => ledger.reverseSettlement(tx, SYSTEM, scope, { settlementId: created.settlements[0]!.id, reason: 'errado', idempotencyKey: `rev-${randomUUID()}` }));
      await inCompany(scope, (tx) => ledger.cancelInstallments(tx, SYSTEM, scope, { installmentIds: [created.installments[0]!.id], reason: 'errado' }));
      expect(await openFacts(scope)).toEqual([]);
      expect(await byBasis(scope, 'caixa')).toEqual({ '2026-01': 0 });
    });

    it('baixa e transferência atrasadas: estornar encerra a pendência de cada uma', async () => {
      const scope = await company();
      const sale = await title(scope, 1_000);
      const second = randomUUID();
      await admin.query(`INSERT INTO fin_bank_accounts SELECT (jsonb_populate_record(b, jsonb_build_object('id', $2::text, 'name', 'Outra conta SINTETICO', 'is_default', false, 'system_key', null))).* FROM fin_bank_accounts b WHERE company_id = $1 AND id = $3`, [scope.companyId, second, defaultBankAccountId(scope)]);
      await close(scope, '2025-12-31');
      const paid = await inCompany(scope, (tx) => ledger.settle(tx, SYSTEM, scope, { installmentId: sale.installments[0]!.id, paidOn: '2025-12-30', bankAccountId: defaultBankAccountId(scope), method: 'pix',
        principalCents: 250, fineCents: 0, interestCents: 0, discountCents: 0, source: 'conciliacao', sourceRef: randomUUID(), idempotencyKey: `rev-${randomUUID()}` }));
      const moved = await inCompany(scope, (tx) => ledger.transfer(tx, SYSTEM, scope, { fromAccountId: defaultBankAccountId(scope), toAccountId: second, amountCents: 700, transferDate: '2025-12-29', description: 'Entre contas', idempotencyKey: `rev-${randomUUID()}` }));
      expect(await openFacts(scope)).toEqual([{ kind: 'fato_atrasado', subject: 'baixa', cents: 250 }, { kind: 'fato_atrasado', subject: 'transferencia', cents: 700 }]);
      await undoPay(scope, paid.settlement.id);
      await inCompany(scope, (tx) => ledger.reverseTransfer(tx, PERSON, scope, { transferId: moved.transfer.id, reason: 'errado' }));
      expect(await openFacts(scope)).toEqual([]);
    });

    it('linha do extrato de dezembro: a pendência da linha dá lugar à do lançamento, com o mesmo valor; ignorar encerra e desfazer devolve a da linha', async () => {
      const scope = await company();
      const store = new DrizzleReconciliationRepository();
      const service = new ReconciliationService(postgresReconciliationDeps({ database, ledger, audit: record, now: clock } as never));
      const account = defaultBankAccountId(scope);
      const me = { actorId: 'pessoa-1', access: { isOwner: true } } as never;
      const sha = (value: string) => createHash('sha256').update(value).digest('hex');
      const line = async (on: string, cents: number) => {
        const [batch, id] = [randomUUID(), randomUUID()];
        await admin.query(`INSERT INTO fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to, total_lines, new_lines, duplicate_lines, created_by)
          VALUES ($1, $2, $3, $4, 'ofx', 't.ofx', $5, $6, $6, 1, 1, 0, 't')`, [batch, tenantId, scope.companyId, account, sha(batch), on]);
        await admin.query(`INSERT INTO fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, created_by)
          VALUES ($1, $2, $3, $4, $5, $6, $7, 'TARIFA PACOTE SERVICOS', $8, 't')`, [id, tenantId, scope.companyId, account, batch, on, cents, `hash:${sha(id)}`]);
        return id;
      };
      const create = (transactionId: string, extra: object = {}) => inCompany(scope, (tx) => service.createTitleAndReconcile(tx, me, scope, { transactionId, categoryId: defaultCategoryId(scope, 'tarifas'), description: 'Tarifa',
        idempotencyKey: `rev-${randomUUID()}`, ...extra } as never));
      await create(await line('2026-01-02', -1_590), { learnRule: true, rememberRule: true });
      const [rule] = await inCompany(scope, (tx) => store.listRules(tx, scope));
      await inCompany(scope, (tx) => store.updateRule(tx, scope, rule!.id, { action: 'conciliar_automatico', updatedBy: 'pessoa-1' } as never));
      await close(scope, '2025-12-31');
      const late = await line('2025-12-30', -1_590);
      const ignored = await line('2025-12-29', -2_222);
      expect(await inCompany(scope, (tx) => service.autoReconcile(tx, scope, [late, ignored]))).toEqual({ reconciled: 0 });
      expect(await openFacts(scope)).toEqual([{ kind: 'fato_atrasado', subject: 'linha_extrato', cents: 1_590 }, { kind: 'fato_atrasado', subject: 'linha_extrato', cents: 2_222 }]);
      await inCompany(scope, (tx) => service.ignore(tx, me, scope, { transactionId: ignored, reason: 'Não é da empresa' }));
      const done = await create(late);
      expect(await openFacts(scope)).toEqual([{ kind: 'fato_atrasado', subject: 'titulo', cents: 1_590 }]);
      await inCompany(scope, (tx) => service.undo(tx, me, scope, { reconciliationId: done.id, reason: 'errado' }));
      expect(await openFacts(scope)).toEqual([{ kind: 'fato_atrasado', subject: 'linha_extrato', cents: 1_590 }]);
      expect(await byBasis(scope, 'caixa')).toEqual({ '2026-01': -1_590 });
    });
  });

  describe('cancelamento: financeiro e evento contábil na mesma data (R-DIN-06 e R-DIN-07)', () => {
    async function soldAndCancelled(closeDecember: boolean, ledgerOf: () => FinanceLedgerService<DatabaseTransaction>, portOf: () => FiscalAccountingPort) {
      const scope = await company();
      const sale = await title(scope, 100_000, { origin: 'venda', originRef: randomUUID() }, SALE);
      const note = fact(scope);
      await inCompany(scope, (tx) => portOf().onDocumentAuthorized(tx, scope, note, CANCELLER));
      if (closeDecember) await close(scope, '2025-12-31');
      await inCompany(scope, async (tx) => {
        await portOf().onDocumentCancelled(tx, scope, { ...note, cancelledAt: '2026-01-08T15:00:00.000Z' }, CANCELLER);
        await ledgerOf().cancelInstallments(tx, SALE, scope, { installmentIds: [sale.installments[0]!.id], reason: 'Venda cancelada' });
      });
      const events = (await admin.query<{ type: string; competence: string }>(`SELECT event_type AS type, competence FROM accounting_events WHERE company_id = $1 AND event_type LIKE '%cancelled' ORDER BY 1`, [scope.companyId])).rows;
      return { razao: await byBasis(scope, 'competencia'), eventos: events.map((row) => [row.type, row.competence]) };
    }
    const both = (month: string) => [['finance.installment.cancelled', month], ['fiscal.document.cancelled', month]];

    it('mês da venda aberto: os dois corrigem o próprio mês', async () => {
      expect(await soldAndCancelled(false, () => ledger, () => port)).toEqual({ razao: { '2025-12': 0 }, eventos: both('2025-12') });
    });
    it('mês da venda fechado: os dois entram no mês aberto', async () => {
      expect(await soldAndCancelled(true, () => ledger, () => port)).toEqual({ razao: { '2025-12': 100_000, '2026-01': -100_000 }, eventos: both('2026-01') });
    });
    it('a outra regra prevista (sempre no dia em que acontece) troca os dois juntos', async () => {
      const calculations = { get: async () => ({ result: { items: [{ taxes: [{ taxKind: 'icms' as const, amountCents: 900, informative: false, withheld: false }] }] } }) };
      const other = new FinanceLedgerService<DatabaseTransaction>({ ...postgresFinanceLedgerDeps({ audit: record, now: clock }), cancellationDateRule: 'dia_em_que_acontece' });
      const otherPort = new FiscalAccountingRecorder({ calculations, timeZones: postgresEstablishmentTimeZones, now: clock, cancellationDateRule: 'dia_em_que_acontece' }) as unknown as FiscalAccountingPort;
      expect(await soldAndCancelled(false, () => other, () => otherPort)).toEqual({ razao: { '2025-12': 100_000, '2026-01': -100_000 }, eventos: both('2026-01') });
    });
  });

  it('abatimento desfeito depois do vencimento, com a parcela quitada: vence no dia em que volta a ser devido, sem multa por atraso que o cliente não teve', async () => {
    const scope = await company();
    const { title: sale, note } = await returned(scope, [100_000], 20_000);
    await pay(scope, sale.installments[0]!.id, 80_000, '2026-01-09');
    const late = await returned(scope, [50_000], 10_000);
    now = new Date('2026-01-25T15:00:00.000Z');
    await cancel(scope, note, '2026-01-25T12:00:00.000Z');
    await cancel(scope, late.note, '2026-01-25T12:00:00.000Z');
    const due = async (id: string) => (await admin.query('SELECT due_date::text AS due, status, (amount_cents - paid_cents)::int AS open FROM fin_installments WHERE document_id = $1', [id])).rows;
    expect(await due(sale.document.id)).toEqual([{ due: '2026-01-25', status: 'parcial', open: 20_000 }]);
    // Já devia uma parte e atrasou: o vencimento combinado não muda.
    expect(await due(late.title.document.id)).toEqual([{ due: '2026-01-10', status: 'aberta', open: 50_000 }]);
  });

  it('aviso de cancelamento antes do efeito: a devolução já cancelada não entra no financeiro', async () => {
    const scope = await company();
    const first = await returned(scope, [100_000], 10_000);
    const late = fact(scope, { purpose: 'devolucao', origin: { kind: 'devolucao', id: randomUUID() }, factDate: '2025-12-22', totals: { documentCents: 5_000 }, referencedDocumentId: first.original.id });
    await cancel(scope, late);
    await inCompany(scope, (tx) => contract.returns.recordReturn(tx, scope, { fiscalDocumentId: late.id, originalDocumentId: first.original.id, amountCents: 5_000, factDate: '2025-12-22' }));
    expect(await open(first.title.document.id)).toEqual([[90_000, 'parcial']]);
  });

  it('o registro de fechar e reabrir leva a pessoa da sessão: outro autor é recusado pelo banco', async () => {
    const scope = await company();
    const insert = (createdBy: string, actorId?: string) => database.withTenantScope({ ...scope, ...(actorId === undefined ? {} : { actorId }) } as never, (tx) => tx.execute(`INSERT INTO fin_period_lock_events
      (id, tenant_id, company_id, action, to_through, preview_hash, idempotency_key, created_by) VALUES ('${randomUUID()}', '${scope.tenantId}', '${scope.companyId}', 'fechar', '2025-12-31', '${'a'.repeat(64)}', 'per-${randomUUID()}', '${createdBy}')` as never));
    await expect(insert('outra-pessoa')).rejects.toThrow();
    await expect(insert('outra-pessoa', 'gestora')).rejects.toThrow();
    await insert('gestora', 'gestora');
    expect((await admin.query('SELECT closed_through::text AS day, updated_by FROM fin_period_locks WHERE company_id = $1', [scope.companyId])).rows).toEqual([{ day: '2025-12-31', updated_by: 'gestora' }]);
  });
});
