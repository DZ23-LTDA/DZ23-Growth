import { createHash, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ReconciliationService, postgresReconciliationDeps } from '../api/src/banking/reconciliation/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { transactionalFinanceAuditWriter } from '../api/src/finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { createBatchPartnerResolver, PaymentBatchesService, postgresPaymentBatchesBackend } from '../api/src/payments/batches/index.js';
import { createPartnerPaymentProvider } from '../api/src/payments/partner/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { buildBoleto, startPartnerSimulator, type PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { validEnv } from './helpers/env.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ownerAccess } from './helpers/payment-batches-fixtures.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { BatchesContext, BatchDetail } from '../api/src/payments/batches/index.js';
import type { PartnerEnv } from '../api/src/payments/partner/index.js';
import type { FinanceLedgerHarness, LedgerFixture } from './helpers/finance-ledger-contract.js';

/*
 * F3-FIX16 no Postgres real (migração 20261203001902_f3_fix16_pagamento_agendado.sql), banco descartável, como
 * dz23_app, com o adaptador do parceiro falando HTTP de verdade com o SIMULADOR local:
 *   - A1/M1: com a parcela num pagamento agendado no parceiro (item enviando/agendado/verificar, ou ainda pendente
 *     num lote já aprovado/enviado), o BANCO recusa baixar por qualquer origem (manual, conciliação, cobrança;
 *     a do próprio lote só com o id do parceiro do item), cancelar, renegociar, mudar o vencimento e cancelar o
 *     título — com a mensagem "Esta parcela está num pagamento agendado no lote nº X. Cancele o pagamento agendado
 *     antes." Também direto no SQL, sem o serviço;
 *   - "Cancelar pagamento agendado": o parceiro (simulador) cancela, o item fica 'cancelado' com quem, quando e
 *     motivo (colunas e trilha), e a parcela fica livre; parceiro que já pagou (boleto ou Pix) recusa e nada muda;
 *   - M2: estorno de baixa ligada a conciliação ativa é recusado pelo banco (SQL direto, sem o serviço).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const scope: FinanceScope = { tenantId, companyId: randomUUID() };
type PgError = { code?: string; message?: string; hint?: string; detail?: string; constraint?: string };
const actor: FinanceActor = { actorId: 'user-fin', access: 'system', via: 'api' };

describeWithDatabase('F3-FIX16: pagamento agendado no parceiro trava a parcela (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let simulator: PartnerSimulator;
  let service: PaymentBatchesService<DatabaseTransaction>;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let env: PartnerEnv;
  let fx: LedgerFixture;
  const writer = transactionalFinanceAuditWriter();

  const harness = (): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (target, work) => database.withTenantScope(target, work),
    provision: (target) => database.withTenantScope(target, (tx) => provisionFinanceDefaults(tx, target)),
    freshScope: async () => scope,
  });

  const context = (actorId: string): BatchesContext => ({
    scope, actorId, access: ownerAccess,
    audit: async (event, transaction) => {
      if (transaction) await writer({ ...event, scope }, transaction, { actorId, access: 'system', via: 'lote' });
    },
  });

  async function payable(amountCents: number): Promise<string> {
    const draft = titleDraft(fx, { direction: 'pagar', parts: [amountCents], description: `Fornecedor ${amountCents}`, dueDates: ['2026-12-20'] });
    await database.withTenantScope(scope, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scope, draft.doc, draft.allocations, draft.installments));
    return draft.installments[0]!.id;
  }

  const boleto = (amountCents: number) => buildBoleto({ amountCents, dueDate: '2026-12-20', seed: `fix16-${randomUUID()}` }).linha;

  async function approved(amountCents: number, method: 'boleto' | 'pix_chave' = 'boleto'): Promise<BatchDetail> {
    const installmentId = await payable(amountCents);
    const created = await service.create(context('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10', idempotencyKey: `fix16-${randomUUID()}`,
      items: [{ installmentId, method, target: method === 'boleto' ? boleto(amountCents) : 'fornecedor@exemplo.test' }] });
    await service.submit(context('montador'), created.detail.batch.id);
    let detail = await service.approve(context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    if (detail.batch.status !== 'aprovado') detail = await service.approve(context('aprovador2'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    expect(detail.batch.status).toBe('aprovado');
    return detail;
  }

  async function scheduled(amountCents: number, method: 'boleto' | 'pix_chave' = 'boleto'): Promise<BatchDetail> {
    const detail = await approved(amountCents, method);
    const sent = await service.send(context('aprovador1'), detail.batch.id);
    expect(sent.detail.items[0]!.status).toBe('agendado');
    return sent.detail;
  }

  async function failureOf(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
    try {
      await promise;
    } catch (error) {
      const failure = error as { code?: string; message?: string };
      return { code: String(failure.code ?? 'sem-codigo'), message: String(failure.message ?? '') };
    }
    return { code: 'ok', message: '' };
  }

  async function pgErrorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      const failure = error as PgError;
      return { code: failure.code ?? '', hint: failure.hint ?? '', detail: failure.detail ?? '', constraint: failure.constraint ?? '', message: failure.message ?? '' };
    }
    return { code: 'NO_ERROR' };
  }

  /** Comando SQL como dz23_app, no escopo da empresa, numa transação desfeita no fim. */
  async function asApp<T>(work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  const settle = (installmentId: string, source: 'manual' | 'conciliacao' | 'cobranca' | 'lote', sourceRef?: string) => database.withTenantScope(scope, (tx) => ledger.settle(tx, actor, scope, {
    installmentId, paidOn: '2026-12-05', bankAccountId: fx.accountId, method: 'pix', source, ...(sourceRef ? { sourceRef } : {}), idempotencyKey: `fix16-baixa-${randomUUID()}` }));
  const settlementsOf = async (installmentId: string) => (await admin.query('SELECT count(*)::int AS n FROM fin_settlements WHERE tenant_id = $1 AND installment_id = $2',
    [tenantId, installmentId])).rows[0].n as number;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-FIX16', 'active')", [tenantId, `tenant-f3fix16-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-FIX16', 'active')", [scope.companyId, tenantId, `company-f3fix16-${scope.companyId}`]);
    fx = await ledgerFixture(harness(), scope);
    simulator = await startPartnerSimulator();
    env = { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url };
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: writer }));
    service = new PaymentBatchesService<DatabaseTransaction>({
      backend: postgresPaymentBatchesBackend(database),
      partner: createBatchPartnerResolver({ env, connections: NO_PAYMENT_CONNECTIONS }),
      systemAudit: async (event, transaction) => {
        if (transaction) await writer(event, transaction, { actorId: event.actorId ?? 'sistema:lote', access: 'system', via: 'lote' });
      },
      now: () => new Date('2026-12-03T15:00:00.000Z'),
    });
  }, 90_000);

  afterAll(async () => {
    await simulator?.close().catch(() => undefined);
    const tables = ['fin_reconciliation_undos', 'fin_reconciliation_items', 'fin_reconciliations', 'fin_bank_transactions', 'fin_statement_imports',
      'fin_payment_approvals', 'fin_payment_batch_items', 'fin_payment_batches', 'fin_approval_policies', 'fin_ledger_entries', 'fin_transfers', 'fin_settlements',
      'fin_renegotiation_items', 'fin_document_attachments', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'];
    await admin.query('BEGIN');
    try {
      for (const table of tables) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query("DELETE FROM accounting_events WHERE tenant_id = $1", [tenantId]).catch(() => undefined);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  it('A1/M1: parcela agendada no parceiro — baixa por qualquer origem, cancelar, renegociar e mudar vencimento são recusados (409, lote nº X)', async () => {
    const detail = await scheduled(150_000);
    const item = detail.items[0]!;
    const installmentId = item.installmentId;
    const expected = `Esta parcela está num pagamento agendado no lote nº ${detail.batch.number}. Cancele o pagamento agendado antes.`;
    const refused = { code: 'INSTALLMENT_IN_SCHEDULED_PAYMENT', message: expected };

    expect(await failureOf(settle(installmentId, 'manual'))).toEqual(refused);
    expect(await failureOf(settle(installmentId, 'conciliacao'))).toEqual(refused);
    expect(await failureOf(settle(installmentId, 'cobranca', `cob-${randomUUID()}`))).toEqual(refused);
    // A baixa do próprio lote só entra com o id do parceiro DESTE item.
    expect(await failureOf(settle(installmentId, 'lote', 'bill:outro-pagamento'))).toEqual(refused);
    expect(await failureOf(database.withTenantScope(scope, (tx) => ledger.cancelInstallments(tx, actor, scope, { installmentIds: [installmentId], reason: 'Nota de crédito' })))).toEqual(refused);
    expect(await failureOf(database.withTenantScope(scope, (tx) => ledger.renegotiate(tx, actor, scope, { installmentIds: [installmentId], adjustmentCents: 0,
      reason: 'Fornecedor deu prazo', installments: [{ dueDate: '2027-01-20', amountCents: 150_000 }], idempotencyKey: `fix16-reneg-${randomUUID()}` })))).toEqual(refused);
    expect(await failureOf(database.withTenantScope(scope, (tx) => ledger.reschedule(tx, actor, scope, { installmentId, dueDate: '2027-01-20', reason: 'Fornecedor deu prazo' }))))
      .toEqual(refused);

    // Direto no banco, sem o serviço: o app não cancela o título nem muda o vencimento.
    const documentId = (await admin.query('SELECT document_id::text FROM fin_installments WHERE id = $1', [installmentId])).rows[0].document_id as string;
    const docCancel = await pgErrorOf(asApp(() => app.query("UPDATE fin_documents SET status = 'cancelado' WHERE id = $1", [documentId])));
    expect(docCancel).toMatchObject({ code: '55000', hint: 'DZ23_INSTALLMENT_IN_SCHEDULED_PAYMENT', detail: expected });
    const due = await pgErrorOf(asApp(() => app.query("UPDATE fin_installments SET due_date = '2027-02-01' WHERE id = $1", [installmentId])));
    expect(due).toMatchObject({ code: '55000', hint: 'DZ23_INSTALLMENT_IN_SCHEDULED_PAYMENT' });
    const directSettle = await pgErrorOf(asApp(() => app.query(`INSERT INTO fin_settlements (id, tenant_id, company_id, installment_id, kind, paid_on, bank_account_id,
        principal_cents, fine_cents, interest_cents, discount_cents, total_cents, method, source, idempotency_key, created_by)
      VALUES ($1, $2, $3, $4, 'baixa', '2026-12-05', $5, 150000, 0, 0, 0, 150000, 'pix', 'conciliacao', $6, 'x')`,
    [randomUUID(), tenantId, scope.companyId, installmentId, fx.accountId, `fix16-direto-${randomUUID()}`])));
    expect(directSettle).toMatchObject({ code: '55000', hint: 'DZ23_INSTALLMENT_IN_SCHEDULED_PAYMENT' });
    // O app não cancela o item agendado por fora (sem o parceiro e sem a trilha).
    const sneaky = await pgErrorOf(asApp(() => app.query("UPDATE fin_payment_batch_items SET status = 'cancelado', active = false WHERE id = $1", [item.id])));
    expect(['23514', '42501']).toContain(sneaky.code);

    expect(await settlementsOf(installmentId)).toBe(0);
    const row = (await admin.query('SELECT status, due_date::text FROM fin_installments WHERE id = $1', [installmentId])).rows[0];
    expect(row).toEqual({ status: 'aberta', due_date: '2026-12-20' });
  });

  it('A1: "Cancelar pagamento agendado" cancela no parceiro, grava quem/quando/motivo e libera a parcela', async () => {
    const detail = await scheduled(160_000);
    const item = detail.items[0]!;
    const cancelled = await service.cancelScheduledItem(context('aprovador2'), detail.batch.id, item.line, { reason: 'Fornecedor mandou nota de crédito' });
    expect(cancelled.items[0]).toMatchObject({ status: 'cancelado', active: false, cancelledBy: 'aprovador2', cancelReason: 'Fornecedor mandou nota de crédito' });
    // No parceiro: o pague-contas ficou cancelado (a consulta só lê).
    const adapter = createPartnerPaymentProvider(env, undefined, 'batch')!;
    expect(await adapter.getPayment!(item.providerPaymentId!)).toMatchObject({ status: 'falhou' });
    expect(simulator.requests.some((request) => request.method === 'POST' && request.path === `/v3/bill/${item.providerPaymentId!.slice(5)}/cancel`)).toBe(true);
    const stored = (await admin.query(`SELECT status, active, cancelled_by, cancel_reason, cancelled_at IS NOT NULL AS has_at FROM fin_payment_batch_items WHERE id = $1`, [item.id])).rows[0];
    expect(stored).toEqual({ status: 'cancelado', active: false, cancelled_by: 'aprovador2', cancel_reason: 'Fornecedor mandou nota de crédito', has_at: true });
    const trail = (await admin.query("SELECT actor_id FROM audit_trail WHERE tenant_id = $1 AND action = 'payment.batch.item_cancel' AND record_id = $2", [tenantId, item.id])).rows;
    expect(trail).toEqual([{ actor_id: 'aprovador2' }]);
    // A trilha do item não muda depois.
    const rewrite = await pgErrorOf(asApp(() => app.query("UPDATE fin_payment_batch_items SET cancel_reason = 'outro motivo' WHERE id = $1", [item.id])));
    expect(rewrite.code).toBe('42501');
    // Livre: agora a baixa manual passa.
    expect((await failureOf(settle(item.installmentId, 'manual'))).code).toBe('ok');
  });

  it('A1: o parceiro já pagou (boleto ou Pix) → recusa com o motivo; nada muda no DZ23', async () => {
    for (const method of ['boleto', 'pix_chave'] as const) {
      const detail = await scheduled(170_000, method);
      const item = detail.items[0]!;
      const executed = await fetch(`${simulator.url}/__sim/pagamentos/${item.providerPaymentId!.split(':')[1]}/executar`, { method: 'POST' });
      expect(executed.ok).toBe(true);
      const failure = await failureOf(service.cancelScheduledItem(context('aprovador2'), detail.batch.id, item.line, { reason: 'Nota de crédito' }));
      expect(failure.code).toBe('PAYMENT_PARTNER_CANCEL_REFUSED');
      expect(failure.message).toContain('já foi pago');
      const stored = (await admin.query('SELECT status, cancelled_at, cancel_reason FROM fin_payment_batch_items WHERE id = $1', [item.id])).rows[0];
      expect(stored).toEqual({ status: 'agendado', cancelled_at: null, cancel_reason: null });
      // O pagamento segue lá: o aviso do parceiro ainda baixa a parcela pelo lote.
      expect(await settlementsOf(item.installmentId)).toBe(0);
    }
  });

  it('M1: parcela ainda pendente num lote já APROVADO também não é baixada por outro caminho; cancelado o lote, passa', async () => {
    const detail = await approved(180_000);
    const installmentId = detail.items[0]!.installmentId;
    const failure = await failureOf(settle(installmentId, 'conciliacao'));
    expect(failure.code).toBe('INSTALLMENT_IN_SCHEDULED_PAYMENT');
    expect(failure.message).toBe(`Esta parcela está no lote de pagamento nº ${detail.batch.number}, já aprovado para pagar. Cancele o lote antes.`);
    await service.cancel(context('montador'), detail.batch.id, { reason: 'Pago pelo extrato' });
    expect((await failureOf(settle(installmentId, 'conciliacao'))).code).toBe('ok');
  });

  it('M2: o banco recusa estorno de baixa ligada a conciliação ativa (SQL direto, sem o serviço); desfeita, aceita', async () => {
    const reconciliation = new ReconciliationService(postgresReconciliationDeps({ database, ledger, audit: writer }));
    const installmentId = await payable(25_000);
    const importId = randomUUID();
    const lineId = randomUUID();
    await admin.query(`INSERT INTO fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to,
        total_lines, new_lines, duplicate_lines, created_by) VALUES ($1, $2, $3, $4, 'ofx', 'fix16.ofx', $5, '2026-12-05', '2026-12-05', 1, 1, 0, 'teste-fix16')`,
    [importId, tenantId, scope.companyId, fx.accountId, createHash('sha256').update(importId).digest('hex')]);
    await admin.query(`INSERT INTO fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, created_by)
      VALUES ($1, $2, $3, $4, $5, '2026-12-05', -25000, 'PIX ENVIADO', $6, 'teste-fix16')`,
    [lineId, tenantId, scope.companyId, fx.accountId, importId, `hash:${createHash('sha256').update(lineId).digest('hex')}`]);
    const view = await database.withTenantScope(scope, (tx) => reconciliation.confirm(tx, { actorId: 'user-fin', access: ownerAccess }, scope, { transactionId: lineId, kind: 'baixa_nova',
      installments: [{ installmentId, principalCents: 25_000, fineCents: 0, interestCents: 0, discountCents: 0 }], idempotencyKey: `fix16-conc-${randomUUID()}` }));
    const settlementId = view.items[0]!.settlementId!;
    const reverseSql = () => app.query(`INSERT INTO fin_settlements (id, tenant_id, company_id, installment_id, kind, reversal_of, paid_on, bank_account_id,
        principal_cents, fine_cents, interest_cents, discount_cents, total_cents, method, source, idempotency_key, reason, created_by)
      SELECT $1, s.tenant_id, s.company_id, s.installment_id, 'estorno', s.id, s.paid_on, s.bank_account_id, s.principal_cents, s.fine_cents, s.interest_cents,
             s.discount_cents, s.total_cents, s.method, s.source, $2, 'Estorno direto no banco', 'x'
        FROM fin_settlements AS s WHERE s.id = $3`, [randomUUID(), `fix16-estorno-${randomUUID()}`, settlementId]);
    const refused = await pgErrorOf(asApp(reverseSql));
    expect(refused).toMatchObject({ code: '55000', hint: 'DZ23_SETTLEMENT_RECONCILED', detail: 'Esta baixa está conciliada com o extrato. Desfaça a conciliação antes de estornar.' });
    // Desfeita a conciliação (que estorna a baixa_nova), a linha volta a pendente.
    await database.withTenantScope(scope, (tx) => reconciliation.undo(tx, { actorId: 'user-fin', access: ownerAccess }, scope, { reconciliationId: view.id, reason: 'Conciliei errado' }));
    expect((await admin.query('SELECT status FROM fin_bank_transactions WHERE id = $1', [lineId])).rows[0].status).toBe('pendente');
    expect((await admin.query("SELECT kind FROM fin_settlements WHERE installment_id = $1 ORDER BY kind", [installmentId])).rows.map((row: { kind: string }) => row.kind))
      .toEqual(['baixa', 'estorno']);
  });
});
