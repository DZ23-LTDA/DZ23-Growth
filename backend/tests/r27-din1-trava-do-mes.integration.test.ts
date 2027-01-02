import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { FinancePeriodService, postgresFinancePeriodBackend } from '../api/src/finance/period-lock/index.js';
import { DrizzleFinanceSetupRepository, defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { documentosDaEmpresa } from './helpers/documentos-da-empresa.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { LateFactViews, PeriodAction, ReversalDateRule } from '../api/src/finance/period-lock/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * R27 DIN-1 (REQ-F8-140) no Postgres real (dz23_app, RLS forçado): fechar e reabrir o mês, recusa do banco por qualquer caminho, estorno e
 * fato atrasado no dia aberto, isolamento entre empresas e fechar contra baixar em duas conexões. Usa dez/2025 (o banco confere com o relógio
 * dele que o mês já terminou). Dados SINTETICOS.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const MIGRATION = '20261228000200_r27_trava_do_mes.sql';
/** As que vieram depois e dependem dela, na ordem. */
const NEXT_MIGRATIONS = ['20261228000210_r27_devolucao_cancelada.sql', '20261228000220_r27_vigencia_do_grupo_do_dre.sql',
  '20261228000230_r27_vigencia_do_modelo_de_dre.sql', '20261228000240_r27_fuso_com_mes_fechado.sql'];
const auditRequest = { id: 'req-din1-trava', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const PERSON: FinanceActor = { actorId: 'pessoa-1', access: { isOwner: true } as never, via: 'api' };
const SYSTEM: FinanceActor = { actorId: 'sistema:cobranca', access: 'system', via: 'cobranca' };
const IMPORT: FinanceActor = { actorId: 'sistema:importacao', access: 'system', via: 'migracao' };
const ALL: LateFactViews = { receber: 'all', pagar: 'all', other: 'all' };
const DEC = '2025-12-31';
type PgError = Error & { code?: string; hint?: string; detail?: string; cause?: PgError };

describeWithDatabase('R27 DIN-1: trava do mês no financeiro', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const tenantId = randomUUID();
  let database: DatabaseService;
  let audit: AuditTrailService;
  let now = new Date('2026-01-10T15:00:00.000Z');

  const ledgerWith = (rule?: ReversalDateRule) => new FinanceLedgerService({ ...postgresFinanceLedgerDeps({ now: () => now,
    audit: (event, tx, actor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx) }), ...(rule ? { reversalDateRule: rule } : {}) });
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let periods: FinancePeriodService<DatabaseTransaction>;
  const inCompany = <T>(scope: FinanceScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const context = (scope: FinanceScope) => ({ scope, actorId: 'gestora-1', audit: async (event: Parameters<AuditTrailService['recordInTransaction']>[1], tx: DatabaseTransaction | undefined) => {
    await audit.recordInTransaction(auditRequest, { ...event, actorId: 'gestora-1' }, tx!);
  } });

  async function company(): Promise<FinanceScope> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO DIN-1', 'active')", [scope.companyId, tenantId, `din1-${scope.companyId}`]);
    await inCompany(scope, (tx) => provisionFinanceDefaults(tx, scope));
    await admin.query("UPDATE fin_bank_accounts SET opening_date = '2025-01-01' WHERE tenant_id = $1 AND company_id = $2", [tenantId, scope.companyId]);
    return scope;
  }
  async function change(scope: FinanceScope, action: PeriodAction, to: string | null, reason?: string, key = `per-${randomUUID()}`) {
    const preview = await periods.preview(scope, action, to);
    return periods.change(context(scope), action, { closedThrough: to, previewHash: preview.previewHash, idempotencyKey: key, ...(reason ? { reason } : {}) });
  }
  const close = (scope: FinanceScope, to = DEC) => change(scope, 'fechar', to);
  const title = (scope: FinanceScope, amountCents: number, competenceDate = '2025-12-01', actor = PERSON, key = `din1-${randomUUID()}`) => inCompany(scope, (tx) => ledger.createDocument(tx, actor, scope, {
    direction: 'receber', description: 'Título SINTETICO', competenceDate, origin: 'manual', ownerId: 'dono-1', allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents }],
    installments: [{ dueDate: competenceDate, amountCents }], fineBp: 0, interestMonthlyBp: 0, idempotencyKey: key }));
  const settle = (scope: FinanceScope, installmentId: string, paidOn: string, actor = PERSON, key = `din1-${randomUUID()}`, use = ledger) => inCompany(scope, (tx) => use.settle(tx, actor, scope, {
    installmentId, paidOn, bankAccountId: defaultBankAccountId(scope), method: 'pix', source: actor.via === 'cobranca' ? 'cobranca' : 'manual', idempotencyKey: key }));
  const byMonth = async (scope: FinanceScope, basis: 'caixa' | 'competencia') => Object.fromEntries((await admin.query<{ competence: string; cents: string }>(`SELECT competence, sum(amount_cents)::text AS cents
    FROM fin_ledger_entries WHERE tenant_id = $1 AND company_id = $2 AND basis = $3 GROUP BY competence ORDER BY competence`, [scope.tenantId, scope.companyId, basis])).rows.map((row) => [row.competence, Number(row.cents)]));
  const openFacts = (scope: FinanceScope) => periods.lateFacts(scope, ALL, { status: 'aberta', page: 1, pageSize: 100 });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    ledger = ledgerWith();
    periods = new FinancePeriodService(postgresFinancePeriodBackend(database), () => now);
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO DIN-1', 'active')", [tenantId, `tenant-din1-${tenantId}`]);
  }, 60_000);
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it.each<ReversalDateRule>(['dia_em_que_acontece', 'data_original'])('regra %s: baixa de 100000 em 20/12, dezembro fechado, estorno em 10/01 → dezembro 100000 e janeiro -100000', async (rule) => {
    const scope = await company();
    const doc = await title(scope, 100_000);
    const paid = await settle(scope, doc.installments[0]!.id, '2025-12-20');
    await close(scope);
    now = new Date('2026-01-10T15:00:00.000Z');
    const reversed = await inCompany(scope, (tx) => ledgerWith(rule).reverseSettlement(tx, PERSON, scope, { settlementId: paid.settlement.id, reason: 'Pagamento devolvido', idempotencyKey: `din1-${randomUUID()}` }));
    expect(await byMonth(scope, 'caixa')).toEqual({ '2025-12': 100_000, '2026-01': -100_000 });
    expect(reversed.settlement).toMatchObject({ paidOn: '2026-01-10', reversalOf: paid.settlement.id });
    // A data da baixa original fica à vista, e o evento contábil diz o mesmo mês do razão.
    const lines = await admin.query("SELECT description FROM fin_ledger_entries WHERE settlement_id = $1 AND basis = 'caixa'", [reversed.settlement.id]);
    expect(lines.rows[0].description).toBe('Estorno do dia 20/12/2025: Pagamento devolvido');
    expect((await admin.query('SELECT competence FROM accounting_events WHERE source_event_id = $1', [reversed.settlement.id])).rows).toEqual([{ competence: '2026-01' }]);
    expect((await openFacts(scope)).total).toBe(0);
  });

  it('com o mês da baixa aberto, a opção "data original" volta ao dia da baixa; a que vale hoje fica no dia em que acontece', async () => {
    const scope = await company();
    now = new Date('2026-01-10T15:00:00.000Z');
    for (const [rule, expected] of [['data_original', '2025-12-20'], [undefined, '2026-01-10']] as const) {
      const doc = await title(scope, 777);
      const paid = await settle(scope, doc.installments[0]!.id, '2025-12-20');
      const back = await inCompany(scope, (tx) => ledgerWith(rule).reverseSettlement(tx, PERSON, scope, { settlementId: paid.settlement.id, reason: 'Teste', idempotencyKey: `din1-${randomUUID()}` }));
      expect(back.settlement.paidOn).toBe(expected);
    }
    expect(await byMonth(scope, 'caixa')).toEqual({ '2025-12': 777, '2026-01': -777 });
  });

  it('o banco recusa gravar, alterar e apagar com data de mês fechado, mesmo em gravação direta, e nada muda', async () => {
    const scope = await company();
    const doc = await title(scope, 10_001);
    const paid = await settle(scope, doc.installments[0]!.id, '2025-12-20');
    const account = randomUUID();
    await admin.query("INSERT INTO fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_balance_cents, opening_date, created_by) VALUES ($1, $2, $3, 'Conta com saldo', 'corrente', 500, '2025-12-15', 'teste')",
      [account, tenantId, scope.companyId]);
    const [pos, sale, register, terminal] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await admin.query("INSERT INTO pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, 'Caixa DIN-1', 'DIN1', 'dono', 'dono')", [terminal, tenantId, scope.companyId]);
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [tenantId, scope.companyId]);
    await admin.query(`INSERT INTO pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, initial_amount_cents, status, opened_at) VALUES ($1, $2, $3, '${terminal}', 'Operadora', 0, 'aberto', now())`, [register, tenantId, scope.companyId]);
    await admin.query(`INSERT INTO pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, status) VALUES ($1, $2, $3, $4, 0, 1000, 1000, 'concluida')`, [sale, tenantId, scope.companyId, register]);
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");
    const posTitle = await inCompany(scope, (tx) => ledger.createDocument(tx, { ...PERSON, access: 'system', via: 'pdv' }, scope, { direction: 'receber', description: 'Venda SINTETICO', competenceDate: '2025-12-20',
      origin: 'pdv', originRef: `${sale}:0`, ownerId: 'dono-1', allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 1_000 }], installments: [{ dueDate: '2025-12-20', amountCents: 1_000 }],
      idempotencyKey: `pdv-${sale}` }));
    const posSql = `INSERT INTO pos_finance_ledger_entries (id, tenant_id, company_id, sale_id, movement_type, payment_index, payment_method, amount, status, effect_key, created_by, created_at, fin_installment_id)
      VALUES ($1, $2, $3, '${sale}', 'pos_sale', 0, 'dinheiro', 10, 'paid', $4, 'teste', $5, '${posTitle.installments[0]!.id}')`;
    await admin.query(posSql, [pos, tenantId, scope.companyId, `pos-${pos}`, '2025-12-20T15:00:00Z']);
    await close(scope);
    const snapshot = async () => (await admin.query(`SELECT md5(string_agg(linha, '|' ORDER BY linha)) AS md5 FROM (
      SELECT to_jsonb(t)::text AS linha FROM fin_ledger_entries t WHERE company_id = $1 UNION ALL SELECT to_jsonb(t)::text FROM fin_documents t WHERE company_id = $1
      UNION ALL SELECT to_jsonb(t)::text FROM fin_settlements t WHERE company_id = $1 UNION ALL SELECT to_jsonb(t)::text FROM fin_allocations t WHERE company_id = $1
      UNION ALL SELECT to_jsonb(t)::text FROM fin_bank_accounts t WHERE company_id = $1 UNION ALL SELECT to_jsonb(t)::text FROM pos_finance_ledger_entries t WHERE company_id = $1) AS tudo`, [scope.companyId])).rows[0].md5;
    const before = await snapshot();
    const s = [tenantId, scope.companyId];
    const copyOf = (table: string, id: string, changes: string) => `INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, to_jsonb(t) || ${changes})).* FROM ${table} t WHERE id = '${id}'`;
    const attempts: Array<[string, string, unknown[]]> = [
      ['título', copyOf('fin_documents', doc.document.id, "jsonb_build_object('id', gen_random_uuid(), 'idempotency_key', gen_random_uuid()::text)"), []],
      ['título: trazer para o mês fechado', "UPDATE fin_documents SET competence_date = '2025-11-30' WHERE id = $1", [doc.document.id]],
      ['título: tirar do mês fechado', "UPDATE fin_documents SET competence_date = '2026-01-05' WHERE id = $1", [doc.document.id]],
      ['rateio', 'UPDATE fin_allocations SET amount_cents = amount_cents - 1 WHERE document_id = $1', [doc.document.id]],
      ['rateio: apagar', 'DELETE FROM fin_allocations WHERE document_id = $1', [doc.document.id]],
      ['transferência', `INSERT INTO fin_transfers (id, tenant_id, company_id, from_account_id, to_account_id, amount_cents, transfer_date, description, idempotency_key, created_by)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, 100, '2025-12-31', 'T', gen_random_uuid()::text, 'teste')`, [...s, account, defaultBankAccountId(scope)]],
      ['baixa', copyOf('fin_settlements', paid.settlement.id, "jsonb_build_object('id', gen_random_uuid(), 'idempotency_key', gen_random_uuid()::text)"), []],
      ['saldo de abertura novo', "INSERT INTO fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_balance_cents, opening_date, created_by) VALUES (gen_random_uuid(), $1, $2, 'X', 'corrente', 1, '2025-12-31', 'teste')", s],
      ['saldo de abertura alterado', 'UPDATE fin_bank_accounts SET opening_balance_cents = 501 WHERE id = $1', [account]],
      ['caixa da loja', posSql, [randomUUID(), ...s, `pos-${randomUUID()}`, '2025-12-31T23:00:00Z']],
      ['caixa da loja: valor', 'UPDATE pos_finance_ledger_entries SET amount = 11 WHERE id = $1', [pos]],
      ['caixa da loja: autor', "UPDATE pos_finance_ledger_entries SET created_by = 'outra-pessoa' WHERE id = $1", [pos]],
      ['caixa da loja: apagar', 'DELETE FROM pos_finance_ledger_entries WHERE id = $1', [pos]],
    ];
    for (const [name, text, values] of attempts) {
      const failure = await admin.query(text, values).then(() => null, (error: PgError) => error);
      expect(failure, name).toMatchObject({ hint: 'DZ23_FINANCE_PERIOD_CLOSED' });
      expect(failure!.detail, name).toBe('O financeiro está fechado até 31/12/2025. Use uma data depois desse dia ou reabra o mês em Configurações do financeiro.');
    }
    // Linha do razão direto, como o papel da aplicação.
    const direct = await inCompany(scope, (tx) => tx.execute(`INSERT INTO public.fin_ledger_entries SELECT (jsonb_populate_record(NULL::public.fin_ledger_entries, to_jsonb(t) || jsonb_build_object('id', gen_random_uuid()))).*
      FROM (SELECT * FROM public.fin_ledger_entries WHERE company_id = '${scope.companyId}' LIMIT 1) t`)).then(() => null, (error: PgError) => error.cause ?? error);
    expect(direct).not.toBeNull();
    expect(await snapshot()).toBe(before);
    // Fora do mês fechado e o que não é valor nem data seguem livres.
    await expect(title(scope, 1, '2026-01-01')).resolves.toBeTruthy();
    await admin.query("UPDATE fin_documents SET description = 'Outro nome' WHERE id = $1", [doc.document.id]);
    await admin.query("UPDATE pos_finance_ledger_entries SET status = 'reversed' WHERE id = $1", [pos]);
  });

  it('pessoa com data de mês fechado recebe 409 com a data do fechamento; importação também, sem mudar a data sozinha', async () => {
    const scope = await company();
    const doc = await title(scope, 5_000);
    await close(scope);
    const message = 'O financeiro está fechado até 31/12/2025. Use uma data depois desse dia ou reabra o mês em Configurações do financeiro.';
    await expect(settle(scope, doc.installments[0]!.id, '2025-12-31')).rejects.toMatchObject({ code: 'FINANCE_PERIOD_CLOSED', statusCode: 409, message });
    await expect(title(scope, 100, '2025-12-31')).rejects.toMatchObject({ code: 'FINANCE_PERIOD_CLOSED', message });
    await expect(title(scope, 100, '2025-12-31', IMPORT)).rejects.toMatchObject({ code: 'FINANCE_PERIOD_CLOSED', message });
    await expect(inCompany(scope, (tx) => ledger.updateDocument(tx, PERSON, scope, doc.document.id, { competenceDate: '2026-01-02' }))).rejects.toMatchObject({ code: 'FINANCE_PERIOD_CLOSED' });
    const setup = new DrizzleFinanceSetupRepository();
    await expect(inCompany(scope, (tx) => setup.saveBankAccount(tx, scope, { id: defaultBankAccountId(scope), openingBalanceCents: 900 }, 'pessoa-1'))).rejects.toMatchObject({ code: 'FINANCE_PERIOD_CLOSED' });
    expect((await openFacts(scope)).total).toBe(0);
    expect(await byMonth(scope, 'competencia')).toEqual({ '2025-12': 5_000 });
  });

  it('fato atrasado que chega sozinho entra no dia aberto, com pendência de valor e responsável; repetir o aviso não cria outro', async () => {
    const scope = await company();
    const doc = await title(scope, 10_003);
    await close(scope);
    now = new Date('2026-01-05T15:00:00.000Z');
    const key = `cobranca:${randomUUID()}`;
    const paid = await settle(scope, doc.installments[0]!.id, '2025-12-30', SYSTEM, key);
    expect(paid.settlement.paidOn).toBe('2026-01-05');
    now = new Date('2026-01-08T15:00:00.000Z');
    expect(await settle(scope, doc.installments[0]!.id, '2025-12-30', SYSTEM, key)).toMatchObject({ replayed: true, settlement: { id: paid.settlement.id } });
    const lateKey = `din1-${randomUUID()}`;
    const late = await title(scope, 33, '2025-12-10', SYSTEM, lateKey);
    expect(await title(scope, 33, '2025-12-10', SYSTEM, lateKey)).toMatchObject({ replayed: true, document: { id: late.document.id } });
    const facts = await openFacts(scope);
    expect(facts.total).toBe(2);
    expect(facts.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ subjectKind: 'baixa', subjectId: paid.settlement.id, factDate: '2025-12-30', postedOn: '2026-01-05', amountCents: 10_003, ownerId: 'dono-1', direction: 'receber', source: 'cobranca', description: 'Título SINTETICO' }),
      expect.objectContaining({ subjectKind: 'titulo', subjectId: late.document.id, factDate: '2025-12-10', postedOn: '2026-01-08', amountCents: 33 }),
    ]));
    expect(await byMonth(scope, 'caixa')).toEqual({ '2026-01': 10_003 });
    expect((await admin.query('SELECT competence FROM accounting_events WHERE source_event_id = $1', [paid.settlement.id])).rows).toEqual([{ competence: '2026-01' }]);
    // Resolver registra quem e o que concluiu; segunda vez avisa. "Só os seus" de outra pessoa não vê.
    const fact = facts.items.find((row) => row.subjectKind === 'titulo')!;
    const other: LateFactViews = { receber: { ownerId: 'outra' }, pagar: null, other: null };
    expect((await periods.lateFacts(scope, other, { status: 'aberta', page: 1, pageSize: 10 })).total).toBe(0);
    await expect(periods.resolveLateFact(context(scope), other, fact.id, 'Conferido')).rejects.toMatchObject({ code: 'FINANCE_LATE_FACT_NOT_FOUND' });
    const documentos = await documentosDaEmpresa(admin, scope);
    expect(documentos).toMatchObject({ fin_documents: 2, fin_installments: 2 });
    expect(await periods.resolveLateFact(context(scope), ALL, fact.id, 'Conferido')).toMatchObject({ status: 'resolvida', resolvedBy: 'gestora-1', resolutionNote: 'Conferido' });
    // Resolver só registra a conferência: nenhuma venda, nota, título ou cobrança nova.
    expect(await documentosDaEmpresa(admin, scope)).toEqual(documentos);
    await expect(periods.resolveLateFact(context(scope), ALL, fact.id, 'De novo')).rejects.toMatchObject({ code: 'FINANCE_LATE_FACT_RESOLVED' });
    await expect(admin.query('DELETE FROM fin_late_facts WHERE id = $1', [fact.id])).rejects.toThrow();
  });

  it('cancelar parcela de título de mês fechado tira a competência hoje; dezembro não muda', async () => {
    const scope = await company();
    const doc = await title(scope, 4_321);
    await close(scope);
    now = new Date('2026-01-10T15:00:00.000Z');
    await inCompany(scope, (tx) => ledger.cancelInstallments(tx, PERSON, scope, { installmentIds: [doc.installments[0]!.id], reason: 'Desistência' }));
    expect(await byMonth(scope, 'competencia')).toEqual({ '2025-12': 4_321, '2026-01': -4_321 });
  });

  it('reabrir pede motivo, volta a aceitar a data e fica no histórico, que não se altera; mês não terminado não fecha', async () => {
    const scope = await company();
    const doc = await title(scope, 900);
    const key = `per-${randomUUID()}`;
    const preview = await periods.preview(scope, 'fechar', DEC);
    expect(preview.summary).toMatchObject({ entries: 1, cashInCents: 0, cashOutCents: 0 });
    const input = { closedThrough: DEC, previewHash: preview.previewHash, idempotencyKey: key };
    const first = await periods.change(context(scope), 'fechar', input);
    expect(await periods.change(context(scope), 'fechar', input)).toEqual({ event: first.event, replayed: true });
    await expect(periods.preview(scope, 'fechar', DEC)).rejects.toMatchObject({ code: 'FINANCE_PERIOD_INVALID' });
    await expect(periods.preview(scope, 'fechar', '2026-01-31')).rejects.toMatchObject({ code: 'FINANCE_PERIOD_INVALID' });
    await expect(change(scope, 'reabrir', null)).rejects.toMatchObject({ cause: { constraint: 'fin_period_lock_events_reason_check' } });
    await change(scope, 'reabrir', '2025-11-30', 'Faltou uma nota de dezembro');
    await settle(scope, doc.installments[0]!.id, '2025-12-20');
    const state = await periods.state(scope);
    expect(state).toMatchObject({ closedThrough: '2025-11-30', nextMonthEnd: DEC });
    expect(state.history.map((event) => [event.action, event.fromThrough, event.toThrough, event.reason, event.createdBy])).toEqual([
      ['reabrir', DEC, '2025-11-30', 'Faltou uma nota de dezembro', 'gestora-1'], ['fechar', null, DEC, null, 'gestora-1']]);
    await expect(admin.query("UPDATE fin_period_lock_events SET reason = 'x' WHERE id = $1", [first.event.id])).rejects.toThrow();
    await expect(admin.query('DELETE FROM fin_period_lock_events WHERE id = $1', [first.event.id])).rejects.toThrow();
    // A aplicação não muda "fechado até" sem passar pelo histórico.
    await expect(inCompany(scope, (tx) => tx.execute(`UPDATE public.fin_period_locks SET closed_through = NULL WHERE company_id = '${scope.companyId}'`))).rejects.toThrow();
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_trail WHERE company_id = $1 AND action LIKE 'finance.period.%'", [scope.companyId])).rows[0].n).toBe(2);
  });

  it('prévia velha não fecha: um lançamento no meio pede conferir de novo', async () => {
    const scope = await company();
    const preview = await periods.preview(scope, 'fechar', DEC);
    await title(scope, 1);
    await expect(periods.change(context(scope), 'fechar', { closedThrough: DEC, previewHash: preview.previewHash, idempotencyKey: `per-${randomUUID()}` })).rejects.toMatchObject({ code: 'FINANCE_PERIOD_CHANGED' });
    expect((await periods.state(scope)).closedThrough).toBeNull();
  });

  it('empresas isoladas: fechar a A não trava a B, e a B não vê nem resolve nada da A', async () => {
    const [a, b] = [await company(), await company()];
    const doc = await title(a, 100);
    await close(a);
    await settle(a, doc.installments[0]!.id, '2025-12-30', SYSTEM);
    const other = await title(b, 200);
    await settle(b, other.installments[0]!.id, '2025-12-30');
    expect(await periods.state(b)).toMatchObject({ closedThrough: null, history: [] });
    expect((await openFacts(b)).total).toBe(0);
    const [fact] = (await openFacts(a)).items;
    await expect(periods.resolveLateFact(context(b), ALL, fact!.id, 'De outra empresa')).rejects.toMatchObject({ code: 'FINANCE_LATE_FACT_NOT_FOUND' });
    const forged = await inCompany(b, (tx) => tx.execute(`INSERT INTO public.fin_period_lock_events (id, tenant_id, company_id, action, from_through, to_through, reason, preview_hash, idempotency_key, created_by)
      VALUES (gen_random_uuid(), '${tenantId}', '${a.companyId}', 'reabrir', '2025-12-31', NULL, 'x', repeat('a', 64), 'chave-forjada', 'b')`)).then(() => null, (error: PgError) => error);
    expect(forged).not.toBeNull();
    expect((await periods.state(a)).closedThrough).toBe(DEC);
  });

  it('fechar contra baixar ao mesmo tempo: quem grava primeiro entra e a prévia muda; quem chega depois do fechamento é recusado', async () => {
    const scope = await company();
    const [one, two] = [await title(scope, 1_111), await title(scope, 2_222)];
    // 1. A baixa está aberta noutra conexão: o fechamento espera ela terminar e pede conferir de novo.
    const preview = await periods.preview(scope, 'fechar', DEC);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let written!: () => void;
    const wrote = new Promise<void>((resolve) => { written = resolve; });
    const slow = inCompany(scope, async (tx) => {
      await ledger.settle(tx, PERSON, scope, { installmentId: one.installments[0]!.id, paidOn: '2025-12-20', bankAccountId: defaultBankAccountId(scope), method: 'pix', source: 'manual', idempotencyKey: `din1-${randomUUID()}` });
      written();
      await hold;
    });
    await wrote;
    let settled = false;
    const closing = periods.change(context(scope), 'fechar', { closedThrough: DEC, previewHash: preview.previewHash, idempotencyKey: `per-${randomUUID()}` })
      .then(() => null, (error: unknown) => error).finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(settled).toBe(false);
    release();
    await slow;
    expect(await closing).toMatchObject({ code: 'FINANCE_PERIOD_CHANGED' });
    // 2. Vinte baixas e o fechamento juntos: nada com data de dezembro entra depois de fechado.
    const docs = await Promise.all(Array.from({ length: 20 }, () => title(scope, 7)));
    const results = await Promise.all([
      ...docs.map((doc) => settle(scope, doc.installments[0]!.id, '2025-12-21').then(() => 'gravou', (error: { code?: string }) => error.code)),
      (async () => { for (;;) { try { await close(scope); return 'fechou'; } catch (error) { if ((error as { code?: string }).code !== 'FINANCE_PERIOD_CHANGED') throw error; } } })(),
    ]);
    expect(results.at(-1)).toBe('fechou');
    const inside = results.filter((result) => result === 'gravou').length;
    expect(results.slice(0, 20).every((result) => result === 'gravou' || result === 'FINANCE_PERIOD_CLOSED')).toBe(true);
    const closedAt = (await admin.query("SELECT created_at FROM fin_period_lock_events WHERE company_id = $1", [scope.companyId])).rows;
    expect(closedAt).toHaveLength(1);
    expect(await byMonth(scope, 'caixa')).toEqual({ '2025-12': 1_111 + inside * 7 });
    await expect(settle(scope, two.installments[0]!.id, '2025-12-20')).rejects.toMatchObject({ code: 'FINANCE_PERIOD_CLOSED' });
  });

  it('quem grava demora mais que a espera: o fechamento desiste com aviso claro e nada muda', async () => {
    const scope = await company();
    const preview = await periods.preview(scope, 'fechar', DEC);
    const writer = new Client({ connectionString: migrationUrl });
    await writer.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT dz23_private.fin_period_closed_through($1, $2)', [tenantId, scope.companyId]);
      await expect(periods.change(context(scope), 'fechar', { closedThrough: DEC, previewHash: preview.previewHash, idempotencyKey: `per-${randomUUID()}` })).rejects.toMatchObject({ code: 'FINANCE_PERIOD_BUSY' });
    } finally {
      await writer.query('ROLLBACK');
      await writer.end();
    }
    expect((await periods.state(scope)).closedThrough).toBeNull();
  }, 20_000);

  it('volta: recusa com histórico gravado; vazia, down → up devolve a mesma estrutura sem mexer nos lançamentos', async () => {
    const read = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8');
    const structure = async () => (await admin.query(`SELECT c.relname AS a, a.attname AS b, pg_catalog.format_type(a.atttypid, a.atttypmod) AS c FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      UNION ALL SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
      UNION ALL SELECT tgrelid::regclass::text, tgname, pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
      UNION ALL SELECT 'função', proname, prosrc FROM pg_proc WHERE pronamespace = 'dz23_private'::regnamespace ORDER BY 1, 2, 3`)).rows;
    const money = async () => (await admin.query('SELECT count(*)::text AS n, sum(amount_cents)::text AS cents, md5(string_agg(to_jsonb(t)::text, \'|\' ORDER BY id)) AS md5 FROM fin_ledger_entries t')).rows;
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT cheia');
      await expect(admin.query(read(`down/${MIGRATION}`))).rejects.toThrow(/DOWN_COM_DADOS/u);
      await admin.query('ROLLBACK TO SAVEPOINT cheia');
      for (const table of ['fin_category_closed_groups', 'fin_dre_closed_layouts', 'fin_late_facts', 'fin_period_lock_events', 'fin_period_locks']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        await admin.query(`DELETE FROM public.${table}`);
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
      const [full, cents] = [await structure(), await money()];
      // Na ordem inversa: antes voltam as migrações seguintes, que mexem nas mesmas tabelas.
      for (const name of [...NEXT_MIGRATIONS].reverse()) await admin.query(read(`down/${name}`));
      await admin.query(read(`down/${MIGRATION}`));
      const down = await structure();
      expect(down.length).toBeLessThan(full.length);
      expect(JSON.stringify(down)).not.toContain('fin_period');
      await admin.query(read(MIGRATION));
      for (const name of NEXT_MIGRATIONS) await admin.query(read(name));
      expect(await structure()).toEqual(full);
      expect(await money()).toEqual(cents);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
