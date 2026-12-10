import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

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
import { ownerAccess, scopedAccess } from './helpers/payment-batches-fixtures.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { BatchesContext } from '../api/src/payments/batches/index.js';
import type { PartnerEnv } from '../api/src/payments/partner/index.js';
import type { FinanceLedgerHarness, LedgerFixture } from './helpers/finance-ledger-contract.js';

/*
 * F3-E8 no Postgres real (migração 20261203001400_f3_lotes_e_alcadas.sql), banco descartável dz23_f3_e8, como
 * dz23_app, com o adaptador do parceiro (Asaas) falando HTTP de verdade com o SIMULADOR local:
 *   - lote de R$ 8.000,00 com boleto e Pix: 2 aprovações de pessoas diferentes; envio cria 1 pague-contas e
 *     1 transferência no simulador; reenviar não cria outro; dois envios ao mesmo tempo também não (trava
 *     por item no banco); o aviso BILL_PAID do simulador, verificado pelo adaptador, acha a empresa pela
 *     função SECURITY DEFINER e dá UMA baixa no razão (repetir o evento não baixa de novo);
 *   - guarda do banco (vale até sem o serviço): quem montou não aprova; lote não fica aprovado sem a
 *     alçada; item não vai ao parceiro sem o lote enviado; aprovações só inserção; app sem DELETE; a
 *     parcela num item ativo só; faixas de alçada sem sobreposição;
 *   - empresa B (outro inquilino) e C (mesmo inquilino da A) não leem, não alteram e não penduram nada na A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes: { a: FinanceScope; b: FinanceScope; c: FinanceScope } = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
  c: { tenantId: tenants.a, companyId: randomUUID() },
};
type PgError = { code?: string; message?: string; hint?: string; constraint?: string };

describeWithDatabase('F3-E8: lotes e alçadas no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let simulator: PartnerSimulator;
  let service: PaymentBatchesService<DatabaseTransaction>;
  let env: PartnerEnv;
  let fx: LedgerFixture;
  let fxB: LedgerFixture;
  const writer = transactionalFinanceAuditWriter();

  const harness = (): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    provision: (scope) => database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope)),
    freshScope: async () => scopes.a,
  });

  const context = (actorId: string, scope: FinanceScope = scopes.a): BatchesContext => ({
    scope, actorId, access: ownerAccess,
    audit: async (event, transaction) => {
      if (transaction) await writer({ ...event, scope }, transaction, { actorId, access: 'system', via: 'lote' });
    },
  });

  /** Uma parcela a pagar (título com uma parcela) na empresa. */
  async function payable(scope: FinanceScope, ledger: LedgerFixture, amountCents: number): Promise<string> {
    const draft = titleDraft(ledger, { direction: 'pagar', parts: [amountCents], description: `Fornecedor ${amountCents}`, dueDates: ['2026-12-20'] });
    await database.withTenantScope(scope, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scope, draft.doc, draft.allocations, draft.installments));
    return draft.installments[0]!.id;
  }

  async function asApp<T>(scope: FinanceScope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      const failure = error as PgError;
      return { code: failure.code ?? '', hint: failure.hint ?? '', constraint: failure.constraint ?? '', message: failure.message ?? '' };
    }
    return { code: 'NO_ERROR' };
  }

  const boleto = (amountCents: number) => buildBoleto({ amountCents, dueDate: '2026-12-20', seed: `e8-int-${randomUUID()}` }).linha;
  const postsTo = (path: string) => simulator.requests.filter((request) => request.method === 'POST' && request.path === path).length;

  async function approvedBatch(amounts: number[], key: string) {
    const items = [];
    for (const [index, amount] of amounts.entries()) {
      const installmentId = await payable(scopes.a, fx, amount);
      items.push(index % 2 === 0 ? { installmentId, method: 'boleto' as const, target: boleto(amount) } : { installmentId, method: 'pix_chave' as const, target: `fornecedor${index}@exemplo.test` });
    }
    const created = await service.create(context('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10', items, idempotencyKey: key });
    await service.submit(context('montador'), created.detail.batch.id);
    let detail = await service.approve(context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    if (detail.batch.status !== 'aprovado') detail = await service.approve(context('aprovador2'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    return detail;
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-E8', 'active')", [tenantId, `tenant-f3e8-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b, scopes.c]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa Lotes', 'active')", [scope.companyId, scope.tenantId, `company-f3e8-${scope.companyId}`]);
    }
    fx = await ledgerFixture(harness(), scopes.a);
    fxB = await ledgerFixture(harness(), scopes.b);
    await ledgerFixture(harness(), scopes.c);
    simulator = await startPartnerSimulator();
    env = { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url };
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
    const ids = Object.values(tenants);
    const tables = ['fin_payment_approvals', 'fin_payment_batch_items', 'fin_payment_batches', 'fin_approval_policies', 'fin_ledger_entries', 'fin_transfers', 'fin_settlements',
      'fin_renegotiation_items', 'fin_document_attachments', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'];
    await admin.query('BEGIN');
    try {
      for (const table of tables) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]);
      for (const table of tables) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]).catch(() => undefined);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [ids]).catch(() => undefined);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id::text = ANY($1::text[])', [ids]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  it('R$ 8.000,00: 2 aprovações; envio cria 1 pague-contas e 1 Pix no simulador; reenviar não cria outro; BILL_PAID dá UMA baixa', async () => {
    const detail = await approvedBatch([300_000, 500_000], 'e8-int-lote-0001');
    expect(detail.batch).toMatchObject({ status: 'aprovado', requiredApprovals: 2, totalCents: 800_000 });
    const before = { bill: postsTo('/v3/bill'), transfer: postsTo('/v3/transfers') };
    const sent = await service.send(context('aprovador1'), detail.batch.id);
    expect(sent.summary).toMatchObject({ sent: 2, scheduled: 2, failed: 0, attention: null });
    expect([postsTo('/v3/bill') - before.bill, postsTo('/v3/transfers') - before.transfer]).toEqual([1, 1]);
    const [boletoItem, pixItem] = sent.detail.items;
    expect(boletoItem!.providerPaymentId).toMatch(/^bill:/u);
    expect(pixItem!.providerPaymentId).toMatch(/^transfer:/u);
    const bill = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v3/bill').at(-1)!;
    expect(bill.body).toMatchObject({ externalReference: boletoItem!.id, scheduleDate: '2026-12-10' });

    expect((await service.send(context('aprovador1'), detail.batch.id)).summary.sent).toBe(0);
    expect([postsTo('/v3/bill') - before.bill, postsTo('/v3/transfers') - before.transfer]).toEqual([1, 1]);

    // O aviso do parceiro: verificado pelo adaptador, dono pela função SECURITY DEFINER, aplicado na empresa.
    const delivery = (await (await fetch(`${simulator.url}/__sim/pagamentos/${boletoItem!.providerPaymentId!.slice(5)}/executar`, { method: 'POST' })).json() as { webhook: { headers: Record<string, string>; body: string } }).webhook;
    const adapter = createPartnerPaymentProvider(env, undefined, 'batch')!;
    const [event] = adapter.verifyWebhook(Buffer.from(delivery.body), delivery.headers);
    expect(event).toMatchObject({ type: 'payment.executed', providerPaymentId: boletoItem!.providerPaymentId });
    const owner = await service.ownerOf('parceiro_asaas', event!.providerPaymentId);
    expect(owner).toEqual(scopes.a);
    await database.withTenantScope(owner!, (tx) => service.apply(tx, owner!, event!));
    await database.withTenantScope(owner!, (tx) => service.apply(tx, owner!, event!));
    const settlements = (await admin.query("SELECT source, source_ref, principal_cents::text, total_cents::text, bank_account_id::text FROM fin_settlements WHERE tenant_id = $1 AND installment_id = $2",
      [scopes.a.tenantId, boletoItem!.installmentId])).rows;
    expect(settlements).toEqual([{ source: 'lote', source_ref: boletoItem!.providerPaymentId, principal_cents: '300000', total_cents: '300000', bank_account_id: fx.accountId }]);
    const after = await service.get(context('aprovador1'), detail.batch.id);
    expect(after.items.map((item) => item.status)).toEqual(['pago', 'agendado']);
    const actions = (await admin.query('SELECT action, actor_id FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action LIKE $3',
      [scopes.a.tenantId, scopes.a.companyId, 'payment.batch.%'])).rows.map((row: { action: string }) => row.action);
    expect(actions).toEqual(expect.arrayContaining(['payment.batch.create', 'payment.batch.submit', 'payment.batch.approve', 'payment.batch.send', 'payment.batch.item_scheduled',
      'payment.batch.item_paid']));
  });

  it('F3-FIX4 (7.2): baixa MANUAL de parcela num lote ativo → 409 INSTALLMENT_IN_PAYMENT_BATCH (banco); lote cancelado libera; F3-FIX16: conciliação com lote aprovado também é barrada', async () => {
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: writer }));
    const actor = { actorId: 'user-fin', access: 'system' as const, via: 'api' as const };
    const settle = (installmentId: string, source: 'manual' | 'conciliacao', key: string) => database.withTenantScope(scopes.a, (tx) => ledger.settle(tx, actor, scopes.a, {
      installmentId, paidOn: '2026-12-05', bankAccountId: fx.accountId, method: 'pix', source, idempotencyKey: key }));
    const codeOf = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code ?? 'sem-codigo');

    const detail = await approvedBatch([120_000], `fix4-int-lote-${randomUUID()}`);
    const installmentId = detail.items[0]!.installmentId;
    // F3-FIX16: lote já APROVADO → a trava do pagamento agendado (001902) fala primeiro, com o número do lote; lote ainda
    // em rascunho/aprovação continua com INSTALLMENT_IN_PAYMENT_BATCH (teste F3-FIX6 abaixo).
    expect(await codeOf(settle(installmentId, 'manual', `fix4-manual-${randomUUID()}`))).toBe('INSTALLMENT_IN_SCHEDULED_PAYMENT');
    expect((await admin.query('SELECT count(*)::int AS n FROM fin_settlements WHERE tenant_id = $1 AND installment_id = $2', [scopes.a.tenantId, installmentId])).rows[0].n).toBe(0);

    // Cancelado o lote, a parcela volta a aceitar a baixa manual.
    await service.cancel(context('montador'), detail.batch.id, { reason: 'Pago no caixa' });
    expect(await codeOf(settle(installmentId, 'manual', `fix4-manual-${randomUUID()}`))).toBe('ok');

    // F3-FIX16 (M1): com o lote já aprovado, a conciliação (baixa do extrato) também é barrada — antes passava e o
    // parceiro pagava de novo. Cancelado o lote, passa.
    const other = await approvedBatch([130_000], `fix4-int-lote-${randomUUID()}`);
    expect(await codeOf(settle(other.items[0]!.installmentId, 'conciliacao', `fix4-conc-${randomUUID()}`))).toBe('INSTALLMENT_IN_SCHEDULED_PAYMENT');
    await service.cancel(context('montador'), other.batch.id, { reason: 'fim do teste' });
    expect(await codeOf(settle(other.items[0]!.installmentId, 'conciliacao', `fix4-conc-${randomUUID()}`))).toBe('ok');
  });

  it('F3-FIX6: baixa manual e inclusão no lote da MESMA parcela, em paralelo, nunca dão as duas (a trava FOR UPDATE da escrita continua)', async () => {
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: writer }));
    const actor = { actorId: 'user-fin', access: 'system' as const, via: 'api' as const };
    const codeOf = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code ?? 'sem-codigo');
    const outcomes: string[] = [];
    for (let round = 0; round < 4; round += 1) {
      const installmentId = await payable(scopes.a, fx, 20_000 + round);
      // Uma terceira transação segura a parcela: as duas escritas ficam na fila da MESMA trava e disputam de verdade.
      const holder = new Client({ connectionString: migrationUrl });
      await holder.connect();
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM fin_installments WHERE tenant_id = $1 AND company_id = $2 AND id = $3::uuid FOR UPDATE', [scopes.a.tenantId, scopes.a.companyId, installmentId]);
      const manual = codeOf(database.withTenantScope(scopes.a, (tx) => ledger.settle(tx, actor, scopes.a, {
        installmentId, paidOn: '2026-12-05', bankAccountId: fx.accountId, method: 'pix', source: 'manual', idempotencyKey: `fix6-par-manual-${randomUUID()}` })));
      const batch = service.create(context('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10',
        items: [{ installmentId, method: 'boleto', target: boleto(20_000 + round) }], idempotencyKey: `fix6-par-lote-${randomUUID()}` });
      const batchCode = codeOf(batch);
      await new Promise((resolve) => setTimeout(resolve, 150));
      await holder.query('COMMIT');
      await holder.end();
      const [manualResult, batchResult] = await Promise.all([manual, batchCode]);
      // Exatamente uma ganha: ou a baixa manual (e o lote recusa a parcela já paga) ou o lote (e a baixa manual recusa).
      expect([manualResult, batchResult].filter((code) => code === 'ok')).toHaveLength(1);
      if (manualResult === 'ok') expect(batchResult).toBe('PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE');
      else expect(manualResult).toBe('INSTALLMENT_IN_PAYMENT_BATCH');
      const settlements = (await admin.query('SELECT count(*)::int AS n FROM fin_settlements WHERE tenant_id = $1 AND installment_id = $2', [scopes.a.tenantId, installmentId])).rows[0].n;
      expect(settlements).toBe(manualResult === 'ok' ? 1 : 0);
      outcomes.push(manualResult === 'ok' ? 'manual' : 'lote');
      if (batchResult === 'ok') await service.cancel(context('montador'), (await batch).detail.batch.id, { reason: 'fim do teste FIX6' });
    }
    expect(outcomes).toHaveLength(4);
  });

  it('F3-FIX6: ver e listar lotes não travam as parcelas (FOR UPDATE só na escrita) — outra transação segurando a parcela não bloqueia a leitura', async () => {
    const installmentId = await payable(scopes.a, fx, 12_345);
    const created = await service.create(context('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10',
      items: [{ installmentId, method: 'boleto', target: boleto(12_345) }], idempotencyKey: `fix6-leitura-${randomUUID()}` });
    const restricted: BatchesContext = { ...context('montador'), access: scopedAccess({ bankAccountIds: 'all', costCenterIds: [fx.centerA] }) };
    const holder = new Client({ connectionString: migrationUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM fin_installments WHERE tenant_id = $1 AND company_id = $2 AND id = $3::uuid FOR UPDATE', [scopes.a.tenantId, scopes.a.companyId, installmentId]);
      const within = <T>(work: Promise<T>) => Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('LEITURA_BLOQUEADA_PELA_TRAVA')), 2_000))]);
      const detail = await within(service.get(context('montador'), created.detail.batch.id));
      expect(detail.items.map((item) => item.installmentId)).toEqual([installmentId]);
      expect(detail.items[0]!.dueDate).toBe('2026-12-20');
      const scopedDetail = await within(service.get(restricted, created.detail.batch.id));
      expect(scopedDetail.batch.id).toBe(created.detail.batch.id);
      const list = await within(service.list(restricted, { page: 1, pageSize: 50 }));
      expect(list.items.map((batch) => batch.id)).toContain(created.detail.batch.id);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  });

  it('dois envios ao mesmo tempo: a trava por item no banco deixa só um chamar o parceiro', async () => {
    const detail = await approvedBatch([10_000, 20_000, 30_000], 'e8-int-lote-0002');
    const before = postsTo('/v3/bill') + postsTo('/v3/transfers');
    const results = await Promise.all([service.send(context('aprovador1'), detail.batch.id), service.send(context('aprovador2'), detail.batch.id)]);
    expect(results[0]!.summary.sent + results[1]!.summary.sent).toBe(3);
    expect(postsTo('/v3/bill') + postsTo('/v3/transfers') - before).toBe(3);
  });

  it('guarda do banco: quem montou não aprova; lote não fica aprovado sem alçada; item não vai ao parceiro sem envio; aprovação só inserção', async () => {
    const installmentId = await payable(scopes.a, fx, 600_000);
    const created = await service.create(context('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10', idempotencyKey: 'e8-int-lote-0003',
      items: [{ installmentId, method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    const id = created.detail.batch.id;
    const itemId = created.detail.items[0]!.id;
    await service.submit(context('montador'), id);
    const hash = created.detail.batch.itemsHash;

    const creator = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_payment_approvals (tenant_id, company_id, batch_id, revision, approver_id, decision, items_hash)
      VALUES ($1, $2, $3, 1, 'montador', 'aprovado', $4)`, [scopes.a.tenantId, scopes.a.companyId, id, hash])));
    expect(creator.hint).toBe('DZ23_PAYMENT_APPROVER_IS_CREATOR');
    const stale = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_payment_approvals (tenant_id, company_id, batch_id, revision, approver_id, decision, items_hash)
      VALUES ($1, $2, $3, 1, 'outra-pessoa', 'aprovado', $4)`, [scopes.a.tenantId, scopes.a.companyId, id, 'a'.repeat(64)])));
    expect(stale.hint).toBe('DZ23_PAYMENT_APPROVAL_STALE');
    const skip = await errorOf(asApp(scopes.a, () => app.query("UPDATE fin_payment_batches SET status = 'aprovado' WHERE id = $1", [id])));
    expect(skip.hint).toBe('DZ23_PAYMENT_BATCH_APPROVALS_MISSING');
    const lower = await errorOf(asApp(scopes.a, () => app.query('UPDATE fin_payment_batches SET required_approvals = 1 WHERE id = $1', [id])));
    expect(lower.hint).toBe('DZ23_PAYMENT_BATCH_REQUIRED_APPROVALS');
    const early = await errorOf(asApp(scopes.a, () => app.query("UPDATE fin_payment_batch_items SET status = 'enviando', attempted_at = now(), provider = 'parceiro_asaas' WHERE id = $1", [itemId])));
    expect(early.hint).toBe('DZ23_PAYMENT_BATCH_NOT_SENT');
    const otherBatch = randomUUID();
    const sameInstallment = await errorOf(asApp(scopes.a, async () => {
      await app.query(`INSERT INTO fin_payment_batches (id, tenant_id, company_id, number, bank_account_id, scheduled_for, total_cents, items_count, items_hash,
        required_approvals, items_updated_by, idempotency_key, created_by) VALUES ($1, $2, $3, 1, $4, '2026-12-10', 600000, 1, $5, 2, 'x', 'chave-dupla-001', 'x')`,
      [otherBatch, scopes.a.tenantId, scopes.a.companyId, fx.accountId, 'b'.repeat(64)]);
      await app.query(`INSERT INTO fin_payment_batch_items (id, tenant_id, company_id, batch_id, line, installment_id, amount_cents, method, target, created_by)
        VALUES ($1, $2, $3, $4, 1, $5, 600000, 'pix_chave', 'fornecedor@exemplo.test', 'x')`, [randomUUID(), scopes.a.tenantId, scopes.a.companyId, otherBatch, installmentId]);
    }));
    expect(sameInstallment).toMatchObject({ code: '23505', constraint: 'fin_payment_batch_items_one_active_per_installment' });
    const deleted = await errorOf(asApp(scopes.a, () => app.query('DELETE FROM fin_payment_batches WHERE id = $1', [id])));
    expect(deleted.code).toBe('42501');

    await service.approve(context('aprovador1'), id, { itemsHash: hash });
    const updateApproval = await errorOf(asApp(scopes.a, () => app.query("UPDATE fin_payment_approvals SET decision = 'recusado' WHERE batch_id = $1", [id])));
    expect(updateApproval.code).toBe('42501');
    await admin.query('BEGIN');
    const asOwner = await errorOf(admin.query('DELETE FROM fin_payment_approvals WHERE batch_id = $1', [id]));
    await admin.query('ROLLBACK');
    expect(asOwner.hint).toBe('DZ23_PAYMENT_APPROVAL_APPEND_ONLY');
  });

  it('alçadas da empresa: faixas ativas não se sobrepõem (banco) e valem no lote', async () => {
    await service.putPolicies(context('dono'), [{ minCents: 0, maxCents: 100_000, requiredApprovals: 1 }, { minCents: 100_001, maxCents: null, requiredApprovals: 3 }]);
    const overlap = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_approval_policies (id, tenant_id, company_id, min_cents, max_cents, required_approvals, created_by)
      VALUES ($1, $2, $3, 50, NULL, 2, 'x')`, [randomUUID(), scopes.a.tenantId, scopes.a.companyId])));
    expect(overlap.hint).toBe('DZ23_PAYMENT_APPROVAL_POLICY_OVERLAP');
    const created = await service.create(context('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10', idempotencyKey: 'e8-int-lote-0004',
      items: [{ installmentId: await payable(scopes.a, fx, 200_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    expect(created.detail.batch.requiredApprovals).toBe(3);
    await service.putPolicies(context('dono'), [{ minCents: 0, maxCents: 500_000, requiredApprovals: 1 }, { minCents: 500_001, maxCents: null, requiredApprovals: 2 }]);
  });

  it('empresa B (outro inquilino) e C (mesmo inquilino) não leem, não alteram nem penduram item no lote da A', async () => {
    const created = await service.create(context('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10', idempotencyKey: 'e8-int-lote-0005',
      items: [{ installmentId: await payable(scopes.a, fx, 40_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    const id = created.detail.batch.id;
    const installmentB = await payable(scopes.b, fxB, 40_000);
    for (const other of [scopes.b, scopes.c]) {
      expect((await asApp(other, async () => (await app.query('SELECT id FROM fin_payment_batches WHERE id = $1', [id])).rows))).toHaveLength(0);
      expect((await asApp(other, async () => (await app.query('SELECT id FROM fin_payment_batch_items WHERE batch_id = $1', [id])).rows))).toHaveLength(0);
      expect((await asApp(other, async () => (await app.query("UPDATE fin_payment_batches SET description = 'x' WHERE id = $1", [id])).rowCount))).toBe(0);
      const crossed = await errorOf(asApp(other, () => app.query(`INSERT INTO fin_payment_batch_items (id, tenant_id, company_id, batch_id, line, installment_id, amount_cents, method, target, created_by)
        VALUES ($1, $2, $3, $4, 9, $5, 40000, 'pix_chave', 'fornecedor@exemplo.test', 'x')`, [randomUUID(), other.tenantId, other.companyId, id, installmentB])));
      expect(['23503', '23514']).toContain(crossed.code);
      const sneaky = await errorOf(asApp(other, () => app.query(`INSERT INTO fin_payment_batch_items (id, tenant_id, company_id, batch_id, line, installment_id, amount_cents, method, target, created_by)
        VALUES ($1, $2, $3, $4, 9, $5, 40000, 'pix_chave', 'fornecedor@exemplo.test', 'x')`, [randomUUID(), scopes.a.tenantId, scopes.a.companyId, id, installmentB])));
      // Recusado antes de gravar: o gatilho (não acha o lote no escopo da sessão) ou o RLS.
      expect(['42501', '23514']).toContain(sneaky.code);
      await expect(service.get(context('montador', other), id)).rejects.toMatchObject({ code: 'PAYMENT_BATCH_NOT_FOUND' });
    }
    expect(await service.ownerOf('parceiro_asaas', 'bill:nao-existe')).toBeNull();
  });

  /* F3-FIX11 item 2: fornecedor no item (nome lido de parties, sem trava) e approvalsCount na lista, no Postgres. */
  it('F3-FIX11: item traz partyName (fornecedor do título; apagado → null) e a lista traz approvalsCount', async () => {
    const partyId = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier'], 'Areia & Cia Ltda', 'montador', 'montador', 'montador')`, [partyId, scopes.a.tenantId, scopes.a.companyId]);
    const draft = titleDraft(fx, { direction: 'pagar', partyId, parts: [70_000], description: 'Areia', dueDates: ['2026-12-20'] });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, draft.doc, draft.allocations, draft.installments));
    const withParty = draft.installments[0]!.id;
    const without = await payable(scopes.a, fx, 30_000);
    const created = await service.create(context('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10', idempotencyKey: `fix11-${randomUUID()}`,
      items: [{ installmentId: withParty, method: 'pix_chave', target: 'areia@exemplo.test' }, { installmentId: without, method: 'pix_chave', target: 'outro@exemplo.test' }] });
    expect(Object.fromEntries(created.detail.items.map((item) => [item.installmentId, item.partyName]))).toEqual({ [withParty]: 'Areia & Cia Ltda', [without]: null });
    await service.submit(context('montador'), created.detail.batch.id);
    await service.approve(context('aprovador-1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    const list = await service.list(context('montador'), { page: 1, pageSize: 200 });
    expect(list.items.find((row) => row.id === created.detail.batch.id)).toMatchObject({ approvalsCount: 1 });
    await admin.query('UPDATE public.parties SET deleted_at = now() WHERE id = $1', [partyId]);
    expect((await service.get(context('montador'), created.detail.batch.id)).items.find((item) => item.installmentId === withParty)?.partyName).toBeNull();
    await service.cancel(context('montador'), created.detail.batch.id, { reason: 'teste F3-FIX11' });
  });
});
