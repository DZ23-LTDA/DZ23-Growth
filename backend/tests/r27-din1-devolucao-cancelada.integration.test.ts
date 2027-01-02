import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { FiscalAccountingRecorder, postgresEstablishmentTimeZones } from '../api/src/accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { FinancePeriodService, postgresFinancePeriodBackend } from '../api/src/finance/period-lock/index.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresFiscalFinanceContract, withSettlementEffects } from '../api/src/fiscal/settlement/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { FiscalAccountingPort, FiscalDocumentFact } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';

/*
 * R27 DIN-1 (PEND-216 e PEND-162; regra 1 de MESMO-NUMERO), Postgres real: o cancelamento homologado da nota de devolução desfaz o efeito dela
 * no financeiro pela MESMA porta que a emissão, a reconsulta e o cancelamento usam. O abatimento volta a ficar em aberto; crédito não usado é
 * cancelado; crédito usado não se apaga e vira pendência com o valor. O banco só fecha mês terminado no relógio real: dezembro de 2025 e janeiro
 * de 2026. Dados SINTETICO.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const auditRequest = { id: 'req-din1-devolucao', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const SALE: FinanceActor = { actorId: 'sistema:venda', access: 'system', via: 'venda' };
const PERSON: FinanceActor = { actorId: 'pessoa-1', access: { isOwner: true } as never, via: 'api' };
const CANCELLER = { actorId: 'pessoa-cancelou', actorKind: 'pessoa' as const };
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('R27 DIN-1: nota de devolução cancelada desfaz o efeito no financeiro', () => {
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
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO DIN-1', 'active')", [companyId, tenantId, `din1-dev-${companyId}`]);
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
  const pending = async (scope: Scope) => (await admin.query(`SELECT kind, direction, amount_cents::int AS cents, owner_id, status, posted_on::text AS posted, fact_date::text AS fact FROM fin_late_facts WHERE company_id = $1 ORDER BY kind, amount_cents`, [scope.companyId])).rows;
  const counts = async (scope: Scope) => (await admin.query(`SELECT (SELECT count(*)::int FROM fin_ledger_entries WHERE company_id = $1) AS linhas, (SELECT count(*)::int FROM fin_settlements WHERE company_id = $1) AS baixas,
    (SELECT count(*)::int FROM accounting_events WHERE company_id = $1) AS eventos, (SELECT count(*)::int FROM fin_late_facts WHERE company_id = $1) AS pendencias`, [scope.companyId])).rows[0];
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
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO DIN-1', 'active')", [tenantId, `tenant-din1-dev-${tenantId}`]);
  }, 60_000);
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('exemplo da regra: 100000, devolução de 20000 em dezembro → 80000; cancelada em janeiro → 100000; dezembro -20000 e janeiro +20000', async () => {
    const scope = await company();
    const { title, note } = await returned(scope, [100_000], 20_000);
    expect(await open(title.document.id)).toEqual([[80_000, 'parcial']]);
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000 });
    await cancel(scope, note);
    expect(await open(title.document.id)).toEqual([[100_000, 'aberta']]);
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000, '2026-01': 20_000 });
    expect(await pending(scope)).toEqual([]);
    // Financeiro e contábil contam a mesma história: mesmo valor com sinal trocado, ligado ao original, no mesmo mês.
    const events = (await admin.query(`SELECT e.event_type AS type, e.competence, e.occurred_on::text AS day, e.total_cents::int AS total, o.event_type AS undoes FROM accounting_events e
      LEFT JOIN accounting_events o ON o.id = e.reversal_of WHERE e.company_id = $1 AND (e.event_type LIKE 'finance.settlement.%' OR e.event_type LIKE 'fiscal.%') ORDER BY e.seq`, [scope.companyId])).rows;
    expect(events).toEqual([
      { type: 'fiscal.document.returned', competence: '2025-12', day: '2025-12-20', total: expect.any(Number), undoes: null },
      { type: 'finance.settlement.created', competence: '2025-12', day: '2025-12-20', total: -20_000, undoes: null },
      { type: 'fiscal.document.cancelled', competence: '2026-01', day: '2026-01-08', total: expect.any(Number), undoes: 'fiscal.document.returned' },
      { type: 'finance.settlement.reversed', competence: '2026-01', day: '2026-01-08', total: 20_000, undoes: 'finance.settlement.created' },
    ]);
    expect((await admin.query("SELECT count(*)::int AS total FROM fin_ledger_entries WHERE company_id = $1 AND basis = 'caixa'", [scope.companyId])).rows).toEqual([{ total: 0 }]);
  });

  it('centavos em várias parcelas: cada parcela volta exatamente ao que era', async () => {
    const scope = await company();
    const { title, note } = await returned(scope, [33_334, 33_333, 33_333], 10_001);
    expect((await open(title.document.id)).reduce((sum, [cents]) => sum + (cents as number), 0)).toBe(89_999);
    await cancel(scope, note);
    expect(await open(title.document.id)).toEqual([[33_334, 'aberta'], [33_333, 'aberta'], [33_333, 'aberta']]);
    expect(await byMonth(scope)).toEqual({ '2025-12': -10_001, '2026-01': 10_001 });
  });

  it('repetir o aviso de cancelamento não muda nada, nem com o dono já tendo pago de novo', async () => {
    const scope = await company();
    const { title, note } = await returned(scope, [100_000], 20_000);
    await cancel(scope, note);
    const after = await counts(scope);
    await cancel(scope, note);
    await Promise.all([cancel(scope, note), cancel(scope, note)]);
    expect(await counts(scope)).toEqual(after);
    await pay(scope, title.installments[0]!.id, 100_000);
    await cancel(scope, note);
    expect(await open(title.document.id)).toEqual([[0, 'paga']]);
  });

  it('dois avisos ao mesmo tempo desfazem uma vez só', async () => {
    const scope = await company();
    const { title, note } = await returned(scope, [100_000], 20_000);
    const results = await Promise.allSettled([cancel(scope, note), cancel(scope, note), cancel(scope, note)]);
    expect(results.filter((row) => row.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    expect(await open(title.document.id)).toEqual([[100_000, 'aberta']]);
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000, '2026-01': 20_000 });
  });

  it('crédito não usado é cancelado no dia do cancelamento; o mês da devolução não muda', async () => {
    const scope = await company();
    const { note } = await returned(scope, [15_000], 20_000);
    expect((await credit(scope, note.id)).status).toBe('ativo');
    await cancel(scope, note);
    expect((await credit(scope, note.id)).status).toBe('cancelado');
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000, '2026-01': 20_000 });
    expect(await pending(scope)).toEqual([]);
  });

  it('crédito usado em parte: o resto é abatido e o que foi usado vira pendência com valor e responsável; nada do pago se apaga', async () => {
    const scope = await company();
    const { note } = await returned(scope, [100_000], 20_000, { settle: [0] });
    const before = await credit(scope, note.id);
    await pay(scope, before.installment, 7_001);
    await cancel(scope, note);
    expect(await open(before.id)).toEqual([[0, 'paga']]);
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000, '2026-01': 12_999 });
    const expected = [{ kind: 'credito_usado', direction: 'pagar', cents: 7_001, owner_id: 'dona-da-venda', status: 'aberta', posted: null, fact: '2026-01-08' }];
    expect(await pending(scope)).toEqual(expected);
    const after = await counts(scope);
    await cancel(scope, note);
    expect(await counts(scope)).toEqual(after);
  });

  it('crédito todo pago: nada muda no razão e a pendência leva o valor inteiro', async () => {
    const scope = await company();
    const { note } = await returned(scope, [100_000], 20_000, { settle: [0] });
    await pay(scope, (await credit(scope, note.id)).installment, 20_000);
    await cancel(scope, note);
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000 });
    expect(await pending(scope)).toMatchObject([{ kind: 'credito_usado', cents: 20_000, owner_id: 'dona-da-venda' }]);
  });

  it('parcela renegociada depois do abatimento: o cancelamento da nota segue e a pendência diz quanto falta acertar', async () => {
    const scope = await company();
    const { title, note } = await returned(scope, [100_000], 20_000);
    await inCompany(scope, (tx) => ledger.renegotiate(tx, SALE, scope, { installmentIds: [title.installments[0]!.id], adjustmentCents: 0, reason: 'Acordo', installments: [{ dueDate: '2026-02-10', amountCents: 80_000 }], idempotencyKey: `ren-${randomUUID()}` }));
    await cancel(scope, note);
    expect(await pending(scope)).toEqual([{ kind: 'estorno_pendente', direction: 'receber', cents: 20_000, owner_id: 'dona-da-venda', status: 'aberta', posted: null, fact: '2026-01-08' }]);
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000 });
  });

  it('mês do cancelamento fechado antes de chegar o aviso: entra no dia aberto, com pendência; dezembro e janeiro não mudam', async () => {
    const scope = await company();
    const { title, note } = await returned(scope, [15_000], 20_000);
    now = new Date('2026-02-03T15:00:00.000Z');
    await close(scope, '2026-01-31');
    await cancel(scope, note, '2026-02-01T01:30:00.000Z');
    expect(await open(title.document.id)).toEqual([[15_000, 'aberta']]);
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000, '2026-02': 20_000 });
    // 01/02 às 01:30 em UTC ainda é 31/01 na loja.
    expect(await pending(scope)).toMatchObject([{ kind: 'fato_atrasado', cents: 5_000, fact: '2026-01-31', posted: '2026-02-03' }, { kind: 'fato_atrasado', cents: 15_000, fact: '2026-01-31', posted: '2026-02-03' }]);
    expect((await admin.query("SELECT competence FROM accounting_events WHERE company_id = $1 AND event_type = 'fiscal.document.cancelled'", [scope.companyId])).rows).toEqual([{ competence: '2026-02' }]);
  });

  it('cancelar a devolução e pagar o crédito ao mesmo tempo: ou o crédito some e o pagamento é recusado, ou o pago vira pendência', async () => {
    for (let round = 0; round < 4; round += 1) {
      const scope = await company();
      const { note } = await returned(scope, [100_000], 20_000, { settle: [0] });
      const { id, installment } = await credit(scope, note.id);
      const [cancelled, paid] = await Promise.allSettled([cancel(scope, note), pay(scope, installment, 20_000)]);
      expect(cancelled.status).toBe('fulfilled');
      const facts = await pending(scope);
      if (paid.status === 'fulfilled') {
        expect(facts).toMatchObject([{ kind: 'credito_usado', cents: 20_000 }]);
        expect(await open(id)).toEqual([[0, 'paga']]);
      } else {
        expect(facts).toEqual([]);
        expect((await credit(scope, note.id)).status).toBe('cancelado');
      }
    }
  });

  it('empresas isoladas e homologação sem efeito', async () => {
    const [a, b] = [await company(), await company()];
    const { title, note } = await returned(a, [100_000], 20_000);
    const before = await counts(b);
    const cancelledAt = '2026-01-08T15:00:00.000Z';
    // Estabelecimento de outra empresa: recusa. Com o da própria empresa, a nota alheia não encontra título nenhum.
    await expect(inCompany(b, (tx) => contract.settlement.onCancelled(tx, b, { ...note, cancelledAt } as never))).rejects.toThrow(/Estabelecimento da nota/u);
    await inCompany(b, (tx) => contract.settlement.onCancelled(tx, b, { ...note, establishmentId: b.establishmentId, cancelledAt } as never));
    expect(await counts(b)).toEqual(before);
    expect(await open(title.document.id)).toEqual([[80_000, 'parcial']]);
    const test = await returned(a, [50_000], 5_000, { environment: 'homologacao' });
    await cancel(a, test.note);
    expect(await open(test.title.document.id)).toEqual([[50_000, 'aberta']]);
  });

  it('crédito num pagamento já aprovado: o cancelamento da nota segue, fica pendente; quando o pagamento sai do caminho, o crédito é cancelado e a pendência se resolve', async () => {
    const scope = await company();
    const { note } = await returned(scope, [100_000], 20_000, { settle: [0] });
    const { installment } = await credit(scope, note.id);
    const batch = randomUUID();
    const raw = async (statements: Array<[string, unknown[]]>) => {
      await admin.query('BEGIN');
      try {
        for (const table of ['fin_payment_batches', 'fin_payment_batch_items']) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        for (const [text, values] of statements) await admin.query(text, values);
        for (const table of ['fin_payment_batches', 'fin_payment_batch_items']) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch (error) { await admin.query('ROLLBACK'); throw error; }
    };
    await raw([[`INSERT INTO fin_payment_batches (id, tenant_id, company_id, number, bank_account_id, scheduled_for, total_cents, items_count, items_hash, required_approvals, items_updated_by, idempotency_key, created_by, status)
      VALUES ($1, $2, $3, 1, $4, '2026-01-20', 20000, 1, $5, 1, 'x', $6, 'x', 'aprovado')`, [batch, scope.tenantId, scope.companyId, defaultBankAccountId(scope), 'b'.repeat(64), `lote-${batch}`]],
    [`INSERT INTO fin_payment_batch_items (id, tenant_id, company_id, batch_id, line, installment_id, amount_cents, method, target, created_by)
      VALUES ($1, $2, $3, $4, 1, $5, 20000, 'pix_chave', 'cliente@exemplo.test', 'x')`, [randomUUID(), scope.tenantId, scope.companyId, batch, installment]]]);
    await cancel(scope, note);
    expect((await credit(scope, note.id)).status).toBe('ativo');
    expect(await pending(scope)).toEqual([{ kind: 'estorno_pendente', direction: 'pagar', cents: 20_000, owner_id: 'dona-da-venda', status: 'aberta', posted: null, fact: '2026-01-08' }]);
    // A prévia decide como a gravação: preso em outra operação = vira pendência. E não grava nada.
    const before = await counts(scope);
    expect(await inCompany(scope, (tx) => contract.cancellations.plan(tx, scope, note.id))).toEqual({ reversedCents: 0, cancelledCreditCents: 0, usedCreditCents: 0, blockedCents: 20_000 });
    expect(await counts(scope)).toEqual(before);
    await raw([['DELETE FROM fin_payment_batch_items WHERE batch_id = $1', [batch]], ['DELETE FROM fin_payment_batches WHERE id = $1', [batch]]]);
    await cancel(scope, note);
    expect((await credit(scope, note.id)).status).toBe('cancelado');
    expect(await pending(scope)).toMatchObject([{ kind: 'estorno_pendente', status: 'resolvida' }]);
    expect(await byMonth(scope)).toEqual({ '2025-12': -20_000, '2026-01': 20_000 });
  });

  it('a outra regra de data prevista (volta para o dia da devolução) vale no financeiro e no evento contábil; com o mês fechado, entra no dia do cancelamento', async () => {
    const calculations = { get: async () => ({ result: { items: [{ taxes: [{ taxKind: 'icms' as const, amountCents: 900, informative: false, withheld: false }] }] } }) };
    const record = (event: Parameters<AuditTrailService['recordInTransaction']>[1], tx: DatabaseTransaction, actor: FinanceActor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);
    const other = postgresFiscalFinanceContract({ audit: record, calculations, now: clock, reversalDateRule: 'data_original', titles: { titlesOf: async (_tx, _scope, id) => titles.get(id) ?? [] } });
    const otherPort = withSettlementEffects(new FiscalAccountingRecorder({ calculations, timeZones: postgresEstablishmentTimeZones, now: clock, reversalDateRule: 'data_original' }) as unknown as FiscalAccountingPort, other.settlement as never);
    const run = async (closeDecember: boolean) => {
      const scope = await company();
      const { note } = await returned(scope, [15_000], 20_000);
      if (closeDecember) await close(scope, '2025-12-31');
      await inCompany(scope, (tx) => otherPort.onDocumentCancelled(tx, scope, { ...note, cancelledAt: '2026-01-08T15:00:00.000Z' }, CANCELLER));
      const events = (await admin.query<{ competence: string }>(`SELECT DISTINCT competence FROM accounting_events WHERE company_id = $1
        AND event_type IN ('fiscal.document.cancelled', 'finance.settlement.reversed', 'finance.installment.cancelled')`, [scope.companyId])).rows.map((row) => row.competence);
      return { months: await byMonth(scope), events };
    };
    expect(await run(false)).toEqual({ months: { '2025-12': 0 }, events: ['2025-12'] });
    expect(await run(true)).toEqual({ months: { '2025-12': -20_000, '2026-01': 20_000 }, events: ['2026-01'] });
  });
});
