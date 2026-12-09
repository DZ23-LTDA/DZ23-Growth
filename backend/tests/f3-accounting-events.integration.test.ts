import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  PostgresAccountingEventRepository,
  accountingEventId,
  accountingPayloadSha256,
  buildAccountingEvent,
} from '../api/src/accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FinanceSetupService, postgresFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { validEnv } from './helpers/env.js';
import { apiActor, receivable, serviceFixture } from './helpers/finance-ledger-service-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { AccountingEvent, AccountingEventSink } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceLedgerAuditWriter } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { FinanceLedgerServiceHarness, ServiceFixture } from './helpers/finance-ledger-service-contract.js';

/*
 * F3-AE no Postgres real (banco descartável dz23_f3_ae, migrações até a 001770), como dz23_app — ADR-0003 §2.5:
 *   1. cada título, baixa, estorno, transferência e renegociação com EXATAMENTE um evento (source_event_id = id);
 *   2. Σ das linhas com base = Σ fin_ledger_entries por empresa, base, categoria, centro e conta (differenceCents = 0);
 *   3. retry, replay da chave e duas baixas ao mesmo tempo (duas conexões) não criam evento a mais;
 *   4. rollback do fato → nenhum evento; falha do evento (inclusive recusa do gatilho) → fato desfeito;
 *   5. UPDATE/DELETE/TRUNCATE recusados para dz23_app (privilégio) e para o dono (gatilho);
 *   6. empresa B não lê nem grava evento da A (RLS);
 *   7. nenhum campo do evento traz nome, documento, e-mail, telefone ou descrição;
 *   8. estorno aponta o original, linhas espelhadas; estorno de estorno e segundo estorno recusados pelo banco.
 * Mais: SHA-256 do banco = SHA-256 do TypeScript (texto canônico do jsonb); preenchimento dos fatos sem evento
 * (como a cópia do legado) com os MESMOS ids do TypeScript; down recusa com evento; leitura paginada da F8.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations', 'accounting_events'] as const;
const auditRequest = { id: 'req-f3-ae', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const downSql = readFileSync(resolve(import.meta.dirname, '../api/src/database/migration/scripts/down/20261203001770_f3_eventos_contabeis.sql'), 'utf8');

/** Log que não grava nada: simula fato gravado sem evento (antes da 001770 ou pela cópia do legado da C5). */
const NO_EVENTS: AccountingEventSink<DatabaseTransaction> = { record: async (_tx, event) => ({ inserted: false, id: event.id }), findBySource: async () => null };

describeWithDatabase('F3-AE: eventos contábeis no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let service: FinanceLedgerService<DatabaseTransaction>;
  const repository = new PostgresAccountingEventRepository();

  const auditWriter: FinanceLedgerAuditWriter<DatabaseTransaction> = (event, tx, actor) =>
    auditService.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);

  const harness = (ledger: FinanceLedgerService<DatabaseTransaction> = service): FinanceLedgerServiceHarness => ({
    service: ledger,
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    freshScope: async () => {
      const scope = { tenantId, companyId: randomUUID() };
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-AE', 'active')",
        [scope.companyId, scope.tenantId, `company-f3ae-${scope.companyId}`]);
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
      return scope;
    },
    addParty: async (scope, kind) => {
      const id = randomUUID();
      const document = kind === 'pf' ? String(randomInt(10_000_000_000, 99_999_999_999)) : `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`;
      await admin.query(
        `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, ARRAY['customer', 'supplier'], $5, $6, $7, 'dono-ae', 'teste-ae', 'teste-ae')`,
        [id, scope.tenantId, scope.companyId, kind, kind === 'pf' ? 'Maria Consumidora' : 'Empresa Cliente Ltda', kind === 'pf' ? 'cpf' : 'cnpj', document],
      );
      return id;
    },
    auditActions: async () => [],
  });

  const run = <T>(scope: FinanceScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const eventsOf = async (scope: FinanceScope): Promise<AccountingEvent[]> => {
    const items: AccountingEvent[] = [];
    let afterSeq: string | undefined;
    for (;;) {
      const page = await run(scope, (tx) => repository.list(tx, scope, { limit: 500, ...(afterSeq ? { afterSeq } : {}) }));
      items.push(...page.items);
      if (!page.nextAfterSeq) return items;
      afterSeq = page.nextAfterSeq;
    }
  };
  const failureOf = async (promise: Promise<unknown>): Promise<{ code?: string; message: string; hint?: string; constraint?: string }> => {
    try {
      await promise;
    } catch (error) {
      const value = error as { code?: string; message?: string; hint?: string; constraint?: string; cause?: { code?: string; message?: string; hint?: string; constraint?: string } };
      const base = value.cause ?? value;
      return { code: base.code ?? value.code, message: `${value.message ?? ''} ${base.message ?? ''}`, hint: base.hint ?? value.hint, constraint: base.constraint ?? value.constraint };
    }
    return { message: 'NO_ERROR' };
  };

  /** Invariante 1 (fato ↔ evento) e 2 (razão ↔ linhas) da empresa, lidas como dono. */
  async function assertInvariants(scope: FinanceScope): Promise<void> {
    const orphans = await admin.query(`
      SELECT x.entity, x.id FROM (
        SELECT 'fin_documents' AS entity, id::text AS id FROM fin_documents WHERE tenant_id = $1 AND company_id = $2
        UNION ALL SELECT 'fin_settlements', id::text FROM fin_settlements WHERE tenant_id = $1 AND company_id = $2
        UNION ALL SELECT 'fin_transfers', id::text FROM fin_transfers WHERE tenant_id = $1 AND company_id = $2
        UNION ALL SELECT 'fin_renegotiations', id::text FROM fin_renegotiations WHERE tenant_id = $1 AND company_id = $2) AS x
      WHERE (SELECT count(*) FROM accounting_events AS e WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.source_entity = x.entity AND e.source_event_id = x.id) <> 1`,
    [scope.tenantId, scope.companyId]);
    expect(orphans.rows).toEqual([]);
    const difference = await admin.query(`
      SELECT COALESCE(l.basis, v.basis) AS basis, COALESCE(l.cents, 0) - COALESCE(v.cents, 0) AS "differenceCents"
        FROM (SELECT basis, category_id::text AS category_id, cost_center_id::text AS cost_center_id, bank_account_id::text AS bank_account_id, sum(amount_cents) AS cents
                FROM fin_ledger_entries WHERE tenant_id = $1 AND company_id = $2 GROUP BY 1, 2, 3, 4) AS l
        FULL JOIN (SELECT line ->> 'basis' AS basis, line ->> 'categoryId' AS category_id, line ->> 'costCenterId' AS cost_center_id, line ->> 'bankAccountId' AS bank_account_id,
                          sum((line ->> 'amountCents')::bigint) AS cents
                     FROM accounting_events AS e, jsonb_array_elements(e.payload -> 'lines') AS line
                    WHERE e.tenant_id = $1 AND e.company_id = $2 AND line ->> 'basis' IS NOT NULL GROUP BY 1, 2, 3, 4) AS v
          ON v.basis = l.basis AND v.category_id IS NOT DISTINCT FROM l.category_id AND v.cost_center_id IS NOT DISTINCT FROM l.cost_center_id
         AND v.bank_account_id IS NOT DISTINCT FROM l.bank_account_id
       WHERE COALESCE(l.cents, 0) <> COALESCE(v.cents, 0)`, [scope.tenantId, scope.companyId]);
    expect(difference.rows).toEqual([]);
    const entries = await admin.query('SELECT count(*)::int AS n FROM fin_ledger_entries WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
    const linked = await admin.query(`SELECT count(*)::int AS n, count(DISTINCT line ->> 'ledgerEntryId')::int AS distinct_n
      FROM accounting_events AS e, jsonb_array_elements(e.payload -> 'lines') AS line
      WHERE e.tenant_id = $1 AND e.company_id = $2 AND line ->> 'ledgerEntryId' IS NOT NULL`, [scope.tenantId, scope.companyId]);
    expect(linked.rows[0]).toEqual({ n: entries.rows[0].n, distinct_n: entries.rows[0].n });
  }

  /** Um pouco de tudo: título, baixa com juros/multa, estorno, cancelamento, renegociação, transferência e estorno. */
  async function everything(fx: ServiceFixture, ledger = service): Promise<{ settlementId: string; transferId: string }> {
    const view = await run(fx.scope, (tx) => ledger.createDocument(tx, apiActor, fx.scope, receivable(fx)));
    const paid = await run(fx.scope, (tx) => ledger.settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-20', bankAccountId: fx.accountX,
      method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    const second = await run(fx.scope, (tx) => ledger.settle(tx, apiActor, fx.scope, { installmentId: view.installments[1]!.id, paidOn: '2027-04-10', bankAccountId: fx.accountX,
      method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    await run(fx.scope, (tx) => ledger.reverseSettlement(tx, apiActor, fx.scope, { settlementId: second.settlement.id, reason: 'Teste', idempotencyKey: `estorno-${randomUUID()}` }));
    await run(fx.scope, (tx) => ledger.cancelInstallments(tx, apiActor, fx.scope, { installmentIds: [view.installments[2]!.id], reason: 'Desistiu' }));
    const other = await run(fx.scope, (tx) => ledger.createDocument(tx, apiActor, fx.scope, receivable(fx, { allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 60_000 },
      { categoryId: fx.incomeOther, costCenterId: fx.centerB, amountCents: 60_000 }] })));
    await run(fx.scope, (tx) => ledger.renegotiate(tx, apiActor, fx.scope, { installmentIds: [other.installments[0]!.id, other.installments[1]!.id], adjustmentCents: -900,
      reason: 'Acordo', installments: { count: 2, firstDueDate: '2027-06-10', every: 'mes' }, idempotencyKey: `reneg-${randomUUID()}` }));
    const transfer = await run(fx.scope, (tx) => ledger.transfer(tx, apiActor, fx.scope, { fromAccountId: fx.accountX, toAccountId: fx.accountY, amountCents: 10_000,
      transferDate: '2027-03-21', description: 'Reserva', idempotencyKey: `transf-${randomUUID()}` }));
    await run(fx.scope, (tx) => ledger.reverseTransfer(tx, apiActor, fx.scope, { transferId: transfer.transfer.id, reason: 'Errado' }));
    return { settlementId: paid.settlement.id, transferId: transfer.transfer.id };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: auditWriter }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-AE', 'active')", [tenantId, `tenant-f3ae-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Limpa como dono: as só-inserção recusam DELETE até do dono, então os gatilhos saem só dentro desta transação. */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  it('(1, 2, 8) todos os fatos com UM evento, razão = linhas (differenceCents = 0), estornos ligados e SHA-256 do banco = do TypeScript', async () => {
    const fx = await serviceFixture(harness());
    const { settlementId, transferId } = await everything(fx);
    await assertInvariants(fx.scope);
    const events = await eventsOf(fx.scope);
    expect(events.map((event) => event.type)).toEqual([
      'finance.document.created', 'finance.settlement.created', 'finance.settlement.created', 'finance.settlement.reversed', 'finance.installment.cancelled',
      'finance.document.created', 'finance.document.created', 'finance.renegotiation.created', 'finance.transfer.created', 'finance.transfer.reversed']);
    for (const event of events) {
      const { seq: _seq, recordedAt: _at, payloadSha256, ...payload } = event;
      expect(payloadSha256).toBe(accountingPayloadSha256(payload));
      expect(event.recordedAt).toMatch(/Z$/u);
    }
    const reversal = events.find((event) => event.type === 'finance.settlement.reversed')!;
    const original = events.find((event) => event.type === 'finance.settlement.created' && event.id === reversal.reversalOf)!;
    expect(original).toBeDefined();
    expect(reversal.lines.map((line) => line.amountCents).sort((a, b) => a - b)).toEqual(original.lines.map((line) => -line.amountCents).sort((a, b) => a - b));
    expect(events.find((event) => event.type === 'finance.transfer.reversed')!.reversalOf).toBe(accountingEventId(fx.scope, 'finance', transferId));
    expect(events.find((event) => event.source.eventId === settlementId)!.type).toBe('finance.settlement.created');

    // Estorno de estorno e segundo estorno recusados pelo banco (gatilho e único), mesmo escrevendo direto.
    const again = randomUUID();
    const second = buildAccountingEvent(fx.scope, { ...reversal, source: { ...reversal.source, entityId: again, eventId: again }, actor: { actorId: 'x', actorKind: 'system' },
      auditAction: 'teste.direto', reversalOf: reversal.reversalOf });
    expect((await failureOf(run(fx.scope, (tx) => repository.record(tx, second)))).constraint).toBe('accounting_events_one_reversal_key');
    const ofReversal = buildAccountingEvent(fx.scope, { ...reversal, source: { ...reversal.source, entityId: again, eventId: again }, actor: { actorId: 'x', actorKind: 'system' },
      auditAction: 'teste.direto', reversalOf: reversal.id });
    expect((await failureOf(run(fx.scope, (tx) => repository.record(tx, ofReversal)))).hint).toBe('DZ23_ACCOUNTING_EVENT_REVERSAL_OF_REVERSAL');
  });

  it('(3) retry e replay da chave não duplicam; duas baixas ao mesmo tempo (duas conexões, mesma chave) → uma baixa, um evento; chaves diferentes → só uma passa', async () => {
    const fx = await serviceFixture(harness());
    const input = receivable(fx);
    const view = await run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, input));
    await run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, input));
    const settle = { installmentId: view.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX, method: 'pix' as const, source: 'cobranca' as const,
      sourceRef: 'pay_simulador_1', idempotencyKey: `cobranca:${randomUUID()}` };
    const results = await Promise.allSettled([run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, settle)), run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, settle))]);
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    await run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, settle)); // aviso repetido depois
    const other = { installmentId: view.installments[1]!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX, method: 'pix' as const, source: 'manual' as const };
    const racing = await Promise.allSettled([run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, { ...other, idempotencyKey: `a-${randomUUID()}` })),
      run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, { ...other, idempotencyKey: `b-${randomUUID()}` }))]);
    expect(racing.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const types = (await eventsOf(fx.scope)).map((event) => event.type);
    expect(types).toEqual(['finance.document.created', 'finance.settlement.created', 'finance.settlement.created']);
    await assertInvariants(fx.scope);
  });

  it('(4) rollback do fato → nenhum evento; falha do evento (log ou gatilho do banco) → fato desfeito', async () => {
    const fx = await serviceFixture(harness());
    const input = receivable(fx);
    const boom = new Error('rollback-proposital');
    expect(await failureOf(run(fx.scope, async (tx) => {
      await service.createDocument(tx, apiActor, fx.scope, input);
      throw boom;
    }))).toMatchObject({ message: expect.stringContaining('rollback-proposital') });
    const failing = (record: AccountingEventSink<DatabaseTransaction>['record']) => new FinanceLedgerService({ ...postgresFinanceLedgerDeps({ audit: auditWriter }),
      events: { record, findBySource: () => Promise.resolve(null) } });
    await failureOf(run(fx.scope, (tx) => failing(async () => { throw new Error('log fora do ar'); }).createDocument(tx, apiActor, fx.scope, receivable(fx))));
    const tampered = await failureOf(run(fx.scope, (tx) => failing(async (inner, event) => {
      await inner.execute(sql`INSERT INTO public.accounting_events (id, tenant_id, company_id, event_type, type_version, occurred_on, source_domain, source_entity, source_entity_id,
        source_event_id, total_cents, payload, payload_sha256, actor_id, actor_kind, created_by)
        VALUES (${event.id}::uuid, ${event.tenantId}, ${event.companyId}, ${event.type}, 1, ${event.occurredOn}::date, 'finance', 'fin_documents', ${event.source.entityId},
          ${event.source.eventId}, ${event.totalCents + 1}, ${JSON.stringify({ ...event, totalCents: event.totalCents + 1 })}::jsonb, ${'0'.repeat(64)}, 'x', 'user', 'x')`);
      return { inserted: true, id: event.id };
    }).createDocument(tx, apiActor, fx.scope, receivable(fx))));
    expect(tampered.hint).toBe('DZ23_ACCOUNTING_EVENT_INVALID');
    const documents = await admin.query('SELECT count(*)::int AS n FROM fin_documents WHERE tenant_id = $1 AND company_id = $2', [fx.scope.tenantId, fx.scope.companyId]);
    expect(documents.rows[0].n).toBe(0);
    expect(await eventsOf(fx.scope)).toEqual([]);
  });

  it('(5) só inserção: dz23_app sem UPDATE/DELETE/TRUNCATE (42501); o dono esbarra no gatilho DZ23_FIN_APPEND_ONLY', async () => {
    const fx = await serviceFixture(harness());
    await run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx)));
    for (const statement of [sql`UPDATE public.accounting_events SET total_cents = 0`, sql`DELETE FROM public.accounting_events`, sql`TRUNCATE public.accounting_events`]) {
      expect((await failureOf(run(fx.scope, (tx) => tx.execute(statement)))).code).toBe('42501');
    }
    // Como dono, dentro de uma transação desfeita (se o gatilho faltasse, nada sairia daqui).
    for (const [statement, params] of [['UPDATE accounting_events SET actor_id = actor_id WHERE tenant_id = $1', [fx.scope.tenantId]],
      ['DELETE FROM accounting_events WHERE tenant_id = $1', [fx.scope.tenantId]], ['TRUNCATE accounting_events', []]] as const) {
      await admin.query('BEGIN');
      try {
        expect((await failureOf(admin.query(statement, [...params]))).hint).toBe('DZ23_FINANCE_APPEND_ONLY');
      } finally {
        await admin.query('ROLLBACK');
      }
    }
    expect(await eventsOf(fx.scope)).toHaveLength(1);
  });

  it('(6) empresa B do MESMO inquilino não lê nem grava evento da A (RLS)', async () => {
    const a = await serviceFixture(harness());
    const b = await serviceFixture(harness());
    await run(a.scope, (tx) => service.createDocument(tx, apiActor, a.scope, receivable(a)));
    const [event] = await eventsOf(a.scope);
    const seen = await run(b.scope, (tx) => tx.execute(sql`SELECT count(*)::int AS n FROM public.accounting_events WHERE company_id = ${a.scope.companyId}`));
    expect((seen.rows[0] as { n: number }).n).toBe(0);
    expect(await eventsOf(b.scope)).toEqual([]);
    const forged = buildAccountingEvent(a.scope, { ...event!, source: { ...event!.source, eventId: randomUUID() }, actor: { actorId: 'x', actorKind: 'user' }, auditAction: 'teste.rls' });
    const failure = await failureOf(run(b.scope, (tx) => repository.record(tx, forged)));
    expect(failure.code).toBe('42501');
  });

  it('(7) sem dado pessoal: nome, documento, e-mail, telefone e descrição não aparecem em nenhum evento', async () => {
    const fx = await serviceFixture(harness());
    const person = await harness().addParty(fx.scope, 'pf');
    const view = await run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx, { partyId: person,
      description: 'Maria Consumidora CPF 123.456.789-00 maria@exemplo.test (11) 98888-7777', notes: 'Observação livre', documentNumber: 'NF 999' })));
    await run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX,
      method: 'pix', source: 'manual', idempotencyKey: 'chave maria@exemplo.test' }));
    const payloads = await admin.query('SELECT event_type, payload::text AS text FROM accounting_events WHERE tenant_id = $1 AND company_id = $2 ORDER BY seq',
      [fx.scope.tenantId, fx.scope.companyId]);
    // F3-FIX8 (B): primeiro, os eventos EXISTEM (sem eles a varredura abaixo passaria no vazio).
    expect(payloads.rows.map((row: { event_type: string }) => row.event_type)).toEqual(['finance.document.created', 'finance.settlement.created']);
    const text = payloads.rows.map((row: { text: string }) => row.text).join('\n');
    // Sem conta contábil (F8) e sem débito/crédito no evento da F3.
    expect(text).not.toMatch(/debit|credit|debito|credito|chart_of_accounts|account_code/iu);
    for (const leaked of ['Maria', '123.456.789', 'maria@', '98888', 'Observação', 'NF 999', 'Consultoria']) expect(text).not.toContain(leaked);
    expect(text).toContain(person); // só o id da pessoa
  });

  it('preenchimento: fatos sem evento (como a cópia do legado) ganham o evento com os MESMOS ids do TypeScript; estornar o preenchido liga; rodar de novo não duplica', async () => {
    const silent = new FinanceLedgerService({ ...postgresFinanceLedgerDeps({ audit: auditWriter }), events: NO_EVENTS });
    const fx = await serviceFixture(harness(silent));
    const { settlementId } = await everything(fx, silent);
    expect(await eventsOf(fx.scope)).toEqual([]);
    const first = await admin.query('SELECT dz23_private.f3_accounting_events_backfill($1, $2) AS n', [fx.scope.tenantId, fx.scope.companyId]);
    expect(first.rows[0].n).toBe(10);
    expect((await admin.query('SELECT dz23_private.f3_accounting_events_backfill($1, $2) AS n', [fx.scope.tenantId, fx.scope.companyId])).rows[0].n).toBe(0);
    await assertInvariants(fx.scope);
    const events = await eventsOf(fx.scope);
    expect(events.every((event) => event.audit.actorKind === 'migration' && event.id === accountingEventId(fx.scope, event.source.domain, event.source.eventId))).toBe(true);
    for (const event of events) {
      const { seq: _seq, recordedAt: _at, payloadSha256, ...payload } = event;
      expect(payloadSha256).toBe(accountingPayloadSha256(payload));
    }
    // O evento preenchido é lido e estornado pelo serviço real.
    await run(fx.scope, (tx) => service.reverseSettlement(tx, apiActor, fx.scope, { settlementId, reason: 'Depois da migração', idempotencyKey: `estorno-${randomUUID()}` }));
    const reversal = (await eventsOf(fx.scope)).at(-1)!;
    expect(reversal).toMatchObject({ type: 'finance.settlement.reversed', reversalOf: accountingEventId(fx.scope, 'finance', settlementId), audit: { actorKind: 'user' } });
    await assertInvariants(fx.scope);
    // dz23_app não executa o preenchimento.
    expect((await failureOf(run(fx.scope, (tx) => tx.execute(sql`SELECT dz23_private.f3_accounting_events_backfill(${fx.scope.tenantId}, ${fx.scope.companyId})`)))).code).toBe('42501');
  });

  it('estorno de baixa SEM evento (gravada fora do serviço depois da 001770): o serviço cria o evento original (autor migration) antes do estorno', async () => {
    const silent = new FinanceLedgerService({ ...postgresFinanceLedgerDeps({ audit: auditWriter }), events: NO_EVENTS });
    const fx = await serviceFixture(harness());
    const view = await run(fx.scope, (tx) => silent.createDocument(tx, apiActor, fx.scope, receivable(fx)));
    const paid = await run(fx.scope, (tx) => silent.settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX,
      method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    await run(fx.scope, (tx) => service.reverseSettlement(tx, apiActor, fx.scope, { settlementId: paid.settlement.id, reason: 'Teste', idempotencyKey: `estorno-${randomUUID()}` }));
    const events = await eventsOf(fx.scope);
    expect(events.map((event) => [event.type, event.audit.actorKind])).toEqual([['finance.settlement.created', 'migration'], ['finance.settlement.reversed', 'user']]);
    expect(events[1]!.reversalOf).toBe(events[0]!.id);
  });

  it('saldo inicial pela API de contas (Postgres): evento na transação da conta, com a diferença', async () => {
    const fx = await serviceFixture(harness());
    const setup = new FinanceSetupService(postgresFinanceSetupBackend(database));
    const context = { scope: fx.scope, actorId: 'dona-ae', audit: async () => undefined };
    const { record } = await setup.createBankAccount(context, `conta-${randomUUID()}`, { name: `Conta ${randomUUID().slice(0, 6)}`, kind: 'corrente', openingDate: '2027-01-01',
      openingBalanceCents: 80_000 });
    await setup.updateBankAccount(context, 'all', record.id, { openingBalanceCents: 95_000 });
    const events = (await eventsOf(fx.scope)).filter((event) => event.type === 'finance.bank_account.opening_balance_set');
    expect(events.map((event) => event.totalCents)).toEqual([80_000, 15_000]);
  });

  it('leitura da F8: lista paginada por empresa e competência (cursor seq), sem rota pública', async () => {
    const fx = await serviceFixture(harness());
    await everything(fx);
    const all = await eventsOf(fx.scope);
    const first = await run(fx.scope, (tx) => repository.list(tx, fx.scope, { limit: 3 }));
    expect(first.items.map((event) => event.id)).toEqual(all.slice(0, 3).map((event) => event.id));
    const next = await run(fx.scope, (tx) => repository.list(tx, fx.scope, { limit: 3, afterSeq: first.nextAfterSeq! }));
    expect(next.items.map((event) => event.id)).toEqual(all.slice(3, 6).map((event) => event.id));
    const april = await run(fx.scope, (tx) => repository.list(tx, fx.scope, { competence: '2027-04' }));
    expect(april.items.length).toBeGreaterThan(0);
    expect(april.items.every((event) => event.competence === '2027-04')).toBe(true);
    const onlyTransfers = await run(fx.scope, (tx) => repository.list(tx, fx.scope, { types: ['finance.transfer.created', 'finance.transfer.reversed'] }));
    expect(onlyTransfers.items.map((event) => event.type)).toEqual(['finance.transfer.created', 'finance.transfer.reversed']);
    await expect(run(fx.scope, (tx) => repository.list(tx, fx.scope, { limit: 501 }))).rejects.toMatchObject({ code: 'ACCOUNTING_EVENT_INVALID' });
  });

  it('down recusa com evento gravado (DZ23_F3_EVENTOS_CONTABEIS_DOWN_NOT_EMPTY) e nada muda', async () => {
    const fx = await serviceFixture(harness());
    await run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx)));
    await admin.query('BEGIN');
    try {
      const failure = await failureOf(admin.query(downSql));
      expect(failure.message).toContain('DZ23_F3_EVENTOS_CONTABEIS_DOWN_NOT_EMPTY');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await admin.query("SELECT to_regclass('public.accounting_events')::text AS t")).rows[0].t).toBe('accounting_events');
  });
});
