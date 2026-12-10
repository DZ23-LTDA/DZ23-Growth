import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { isValidLinhaDigitavel } from '../shared/src/boleto.js';
import { createDdaPartnerResolver, DdaService, postgresDdaBackend } from '../api/src/banking/dda/index.js';
import { PostgresDdaSupplierDirectory } from '../api/src/banking/dda/dda.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, PostgresFinancePartyReader, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { transactionalFinanceAuditWriter } from '../api/src/finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { startPartnerSimulator, type PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { COMPANY_CNPJ, ownerAccess } from './helpers/dda-fixtures.js';
import { validEnv } from './helpers/env.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DdaBoletoView, DdaContext } from '../api/src/banking/dda/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { FinanceLedgerHarness, LedgerFixture } from './helpers/finance-ledger-contract.js';

/*
 * F3-D6 no Postgres real (migração 20261203001500_f3_dda.sql), banco descartável dz23_f3_d6, como dz23_app, com
 * o adaptador do parceiro falando HTTP de verdade com o SIMULADOR local (DDA no formato da porta):
 *   - 3 boletos novos guardados; sincronizar de novo não duplica (único por empresa no banco);
 *   - lançar cria título a pagar origem 'dda' (parcela forma boleto, linha digitável válida) e o fornecedor em
 *     `parties` pelo documento, com trilha na mesma transação; vincular a título já lançado não cria outro;
 *     parcela paga → boleto 'pago' na sincronização;
 *   - guarda do banco (vale até sem o serviço): só entra 'novo'; linha inválida não liga; parcela a receber
 *     ou de valor diferente não liga; transição proibida; dados do boleto e DELETE fora do alcance do app;
 *   - empresa B (outro inquilino) e C (mesmo inquilino da A) não leem nem gravam linha da A.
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

describeWithDatabase('F3-D6: DDA no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let simulator: PartnerSimulator;
  let service: DdaService<DatabaseTransaction>;
  let fx: LedgerFixture;
  const writer = transactionalFinanceAuditWriter();

  const harness = (): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    provision: (scope) => database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope)),
    freshScope: async () => scopes.a,
  });

  const context = (actorId: string, scope: FinanceScope = scopes.a): DdaContext => ({
    scope, actorId, access: ownerAccess,
    audit: async (event, transaction) => {
      if (transaction) await writer({ ...event, scope }, transaction, { actorId, access: 'system', via: 'api' });
    },
  });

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

  async function listed(scope: FinanceScope = scopes.a): Promise<DdaBoletoView[]> {
    return (await service.list(context('financeiro', scope), { page: 1, pageSize: 200 })).items;
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-D6', 'active')", [tenantId, `tenant-f3d6-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b, scopes.c]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa DDA', 'active')", [scope.companyId, scope.tenantId, `company-f3d6-${scope.companyId}`]);
    }
    fx = await ledgerFixture(harness(), scopes.a);
    await ledgerFixture(harness(), scopes.b);
    await ledgerFixture(harness(), scopes.c);
    simulator = await startPartnerSimulator();
    service = new DdaService<DatabaseTransaction>({
      backend: postgresDdaBackend(database),
      partner: createDdaPartnerResolver({ env: { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url },
        connections: NO_PAYMENT_CONNECTIONS }),
      now: () => new Date('2026-12-03T15:00:00.000Z'),
    });
  }, 90_000);

  afterAll(async () => {
    await simulator?.close().catch(() => undefined);
    const ids = Object.values(tenants);
    const tables = ['fin_dda_boletos', 'fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments', 'fin_installments',
      'fin_allocations', 'fin_documents', 'fin_renegotiations'];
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
    await admin.query('DELETE FROM parties WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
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

  it('3 boletos novos guardados como dz23_app; sincronizar de novo não duplica; a empresa B guarda os seus à parte', async () => {
    const created = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 3 });
    const first = await service.sync(context('financeiro'));
    expect(first.created).toBe(3);
    const second = await service.sync(context('financeiro'));
    expect(second.created).toBe(0);
    expect(second.existing).toBe(3);
    const rows = (await admin.query('SELECT provider, provider_boleto_id, status, linha_valida FROM fin_dda_boletos WHERE tenant_id = $1 AND company_id = $2 ORDER BY provider_boleto_id',
      [scopes.a.tenantId, scopes.a.companyId])).rows;
    expect(rows.map((row: { provider_boleto_id: string }) => row.provider_boleto_id).sort()).toEqual(created.map((item) => item.providerBoletoId as string).sort());
    expect(rows.every((row: { status: string; linha_valida: boolean; provider: string }) => row.status === 'novo' && row.linha_valida && row.provider === 'parceiro_asaas')).toBe(true);
    // Os mesmos boletos do parceiro na empresa B: linhas próprias (único por empresa, não global).
    expect((await service.sync(context('financeiro', scopes.b))).created).toBe(3);
    const audit = (await admin.query("SELECT pg_catalog.count(*)::int AS total FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action = 'payment.dda.sync'",
      [scopes.a.tenantId, scopes.a.companyId])).rows[0] as { total: number };
    expect(audit.total).toBe(2);
  });

  it('lançar cria título a pagar origem dda (parcela boleto, linha válida) e o fornecedor pelo documento; parcela paga → boleto pago', async () => {
    const [created] = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 1 });
    await service.sync(context('financeiro'));
    const boleto = (await listed()).find((item) => item.providerBoletoId === created!.providerBoletoId)!;
    const result = await service.launch(context('financeiro'), boleto.id, { categoryId: fx.expense, costCenterId: fx.centerA });
    const document = (await admin.query('SELECT direction, origin, origin_ref, total_cents::text, party_id::text, notes FROM fin_documents WHERE id = $1', [result.documentId])).rows[0];
    expect(document).toMatchObject({ direction: 'pagar', origin: 'dda', origin_ref: `dda:${boleto.id}`, total_cents: String(boleto.amountCents) });
    expect(document.notes).toContain(boleto.linhaDigitavel);
    const installment = (await admin.query('SELECT payment_method, due_date::text, amount_cents::text FROM fin_installments WHERE id = $1', [result.installmentId])).rows[0];
    expect(installment).toEqual({ payment_method: 'boleto', due_date: boleto.dueDate, amount_cents: String(boleto.amountCents) });
    const stored = (await admin.query('SELECT status, installment_id::text, linha_digitavel, party_id::text FROM fin_dda_boletos WHERE id = $1', [boleto.id])).rows[0];
    expect(stored).toMatchObject({ status: 'lancado', installment_id: result.installmentId, party_id: document.party_id });
    expect(isValidLinhaDigitavel(stored.linha_digitavel)).toBe(true);
    const party = (await admin.query('SELECT kind, roles, document_kind, document_value, name FROM parties WHERE id = $1', [document.party_id])).rows[0];
    expect(party).toMatchObject({ kind: 'pj', roles: ['supplier'], document_kind: 'cnpj', document_value: boleto.beneficiaryDocument, name: boleto.beneficiaryName });
    const actions = (await admin.query('SELECT action FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = ANY($3::text[])',
      [scopes.a.tenantId, scopes.a.companyId, [boleto.id, result.documentId, document.party_id]])).rows.map((row: { action: string }) => row.action).sort();
    expect(actions).toEqual(['finance.document.create', 'party.create', 'payment.dda.launch']);
    // Clique duplo: o mesmo título.
    const again = await service.launch(context('financeiro'), boleto.id, { categoryId: fx.expense, costCenterId: fx.centerA });
    expect(again).toMatchObject({ replayed: true, documentId: result.documentId });

    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: writer }));
    await database.withTenantScope(scopes.a, (tx) => ledger.settle(tx, { actorId: 'financeiro', access: 'system', via: 'api' }, scopes.a, {
      installmentId: result.installmentId, paidOn: '2026-12-03', bankAccountId: fx.accountId, method: 'boleto', principalCents: boleto.amountCents,
      fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-dda-${result.installmentId}`,
    }));
    expect((await service.sync(context('financeiro'))).paid).toBe(1);
    expect((await admin.query('SELECT status FROM fin_dda_boletos WHERE id = $1', [boleto.id])).rows[0]).toEqual({ status: 'pago' });
  });

  it('vincular a título já lançado (mesmo fornecedor e valor) não cria outro título', async () => {
    const [created] = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 1 });
    await service.sync(context('financeiro'));
    const boleto = (await listed()).find((item) => item.providerBoletoId === created!.providerBoletoId)!;
    const party = await database.withTenantScope(scopes.a, (tx) => new DrizzlePartiesRepository(database).create(tx, scopes.a,
      { kind: 'pj', roles: ['supplier'], name: 'Fornecedor do contrato', document: { kind: 'cnpj', value: boleto.beneficiaryDocument } }, 'financeiro'));
    const draft = titleDraft(fx, { direction: 'pagar', partyId: party.id, parts: [boleto.amountCents], dueDates: [boleto.dueDate], description: 'Contrato mensal' });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, draft.doc, draft.allocations, draft.installments));
    const installmentId = draft.installments[0]!.id;
    expect((await listed()).find((item) => item.id === boleto.id)!.suggestion?.installmentId).toBe(installmentId);
    const count = async () => Number((await admin.query('SELECT pg_catalog.count(*) AS total FROM fin_documents WHERE tenant_id = $1 AND company_id = $2',
      [scopes.a.tenantId, scopes.a.companyId])).rows[0].total);
    const before = await count();
    const linked = await service.link(context('financeiro'), boleto.id, { installmentId });
    expect(linked.boleto).toMatchObject({ status: 'vinculado', installmentId, partyId: party.id });
    expect(await count()).toBe(before);
  });

  it('guarda do banco: só entra novo; linha inválida, parcela a receber ou valor diferente não ligam; transição proibida; app sem DELETE e sem mexer no valor', async () => {
    const created = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 2, withInvalidLine: true });
    await service.sync(context('financeiro'));
    const list = await listed();
    const [good, bad] = created.map((item) => list.find((row) => row.providerBoletoId === item.providerBoletoId)!);
    expect(bad!.linhaValida).toBe(false);
    expect(bad!.warning).toMatch(/não confere/u);

    const receivable = titleDraft(fx, { parts: [good!.amountCents], dueDates: [good!.dueDate] });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, receivable.doc, receivable.allocations, receivable.installments));
    const otherValue = titleDraft(fx, { direction: 'pagar', parts: [good!.amountCents + 1], dueDates: [good!.dueDate] });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, otherValue.doc, otherValue.allocations, otherValue.installments));
    const payableSame = titleDraft(fx, { direction: 'pagar', parts: [bad!.amountCents], dueDates: [bad!.dueDate] });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, payableSame.doc, payableSame.allocations, payableSame.installments));

    const link = (id: string, installmentId: string) => app.query(
      "UPDATE fin_dda_boletos SET status = 'vinculado', installment_id = $2::uuid, decided_at = now(), decided_by = 'x' WHERE id = $1", [id, installmentId]);
    await asApp(scopes.a, async () => {
      expect((await errorOf(link(bad!.id, payableSame.installments[0]!.id))).hint).toBe('DZ23_DDA_LINHA_INVALIDA');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(link(good!.id, receivable.installments[0]!.id))).hint).toBe('DZ23_DDA_INSTALLMENT_MISMATCH');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(link(good!.id, otherValue.installments[0]!.id))).hint).toBe('DZ23_DDA_INSTALLMENT_MISMATCH');
    });
    await asApp(scopes.a, async () => {
      const insert = await errorOf(app.query(`INSERT INTO fin_dda_boletos (id, tenant_id, company_id, provider, provider_boleto_id, beneficiary_name, beneficiary_document,
        amount_cents, due_date, linha_digitavel, linha_valida, status, installment_id, decided_at, decided_by, created_by)
        VALUES ($1, $2, $3, 'parceiro_asaas', $4, 'X', '11444777000161', 100, '2026-12-20', '1', true, 'lancado', $5, now(), 'x', 'x')`,
      [randomUUID(), scopes.a.tenantId, scopes.a.companyId, `dda-forjado-${randomUUID()}`, otherValue.installments[0]!.id]));
      expect(insert.hint).toBe('DZ23_DDA_INSERT_STATUS');
    });
    await asApp(scopes.a, async () => {
      await app.query("UPDATE fin_dda_boletos SET status = 'ignorado', ignore_reason = 'teste', decided_at = now(), decided_by = 'x' WHERE id = $1", [good!.id]);
      // Voltar a 'novo' é transição proibida; desfazer a decisão (motivo/autor) também (dados da decisão imutáveis).
      expect((await errorOf(app.query("UPDATE fin_dda_boletos SET status = 'novo' WHERE id = $1", [good!.id]))).hint).toBe('DZ23_DDA_TRANSITION');
    });
    await asApp(scopes.a, async () => {
      await app.query("UPDATE fin_dda_boletos SET status = 'ignorado', ignore_reason = 'teste', decided_at = now(), decided_by = 'x' WHERE id = $1", [good!.id]);
      expect((await errorOf(app.query("UPDATE fin_dda_boletos SET status = 'novo', ignore_reason = NULL, decided_at = NULL, decided_by = NULL WHERE id = $1", [good!.id]))).hint)
        .toBe('DZ23_DDA_IMMUTABLE');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(app.query('UPDATE fin_dda_boletos SET amount_cents = 1 WHERE id = $1', [good!.id]))).code).toBe('42501');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(app.query('DELETE FROM fin_dda_boletos WHERE id = $1', [good!.id]))).code).toBe('42501');
    });
    // Linha inválida também pelo serviço: 422 e nada lançado.
    const failure = await errorOf(service.launch(context('financeiro'), bad!.id, { categoryId: fx.expense, costCenterId: fx.centerA }));
    expect(failure.code).toBe('DDA_LINHA_INVALIDA');
  });

  it('F3-FIX5: pessoa anonimizada (LGPD) não serve para lançar título (razão) nem como fornecedor do DDA', async () => {
    const id = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier'], 'Fornecedor que vai sair', 'user-dono', 'teste-fix5', 'teste-fix5')`, [id, scopes.a.tenantId, scopes.a.companyId]);
    const reader = new PostgresFinancePartyReader();
    const suppliers = new PostgresDdaSupplierDirectory(database);
    expect(await database.withTenantScope(scopes.a, (tx) => reader.find(tx, scopes.a, id))).toMatchObject({ id });
    expect(await database.withTenantScope(scopes.a, (tx) => suppliers.findById(tx, scopes.a, id))).toMatchObject({ id });
    await admin.query('UPDATE public.parties SET anonymized_at = now() WHERE id = $1', [id]);
    expect(await database.withTenantScope(scopes.a, (tx) => reader.find(tx, scopes.a, id))).toBeNull();
    expect(await database.withTenantScope(scopes.a, (tx) => suppliers.findById(tx, scopes.a, id))).toBeNull();
  });

  it('empresa B (outro inquilino) e C (mesmo inquilino) não leem nem gravam boleto da A', async () => {
    const [aRow] = (await admin.query('SELECT id::text AS id FROM fin_dda_boletos WHERE tenant_id = $1 AND company_id = $2 LIMIT 1', [scopes.a.tenantId, scopes.a.companyId])).rows as Array<{ id: string }>;
    expect(aRow).toBeDefined();
    for (const scope of [scopes.b, scopes.c]) {
      await asApp(scope, async () => {
        expect((await app.query('SELECT id FROM fin_dda_boletos WHERE id = $1', [aRow!.id])).rows).toEqual([]);
        const update = await app.query("UPDATE fin_dda_boletos SET status = 'ignorado', ignore_reason = 'x', decided_at = now(), decided_by = 'x' WHERE id = $1", [aRow!.id]);
        expect(update.rowCount).toBe(0);
      });
      await asApp(scope, async () => {
        const insert = await errorOf(app.query(`INSERT INTO fin_dda_boletos (id, tenant_id, company_id, provider, provider_boleto_id, beneficiary_name, beneficiary_document,
          amount_cents, due_date, linha_digitavel, linha_valida, created_by) VALUES ($1, $2, $3, 'parceiro_asaas', 'dda-alheio', 'X', '', 100, '2026-12-20', '1', false, 'x')`,
        [randomUUID(), scopes.a.tenantId, scopes.a.companyId]));
        expect(insert.code).toBe('42501');
      });
    }
    const notFound = await errorOf(service.ignore(context('financeiro', scopes.b), aRow!.id, { reason: 'Não é meu' }));
    expect(notFound.code).toBe('DDA_BOLETO_NOT_FOUND');
  });
});
