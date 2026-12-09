import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ReconciliationService, postgresReconciliationDeps, reconciliationStatementHooks } from '../api/src/banking/reconciliation/index.js';
import {
  DrizzleStatementPdfRepository,
  DrizzleStatementsRepository,
  StatementImportService,
  StatementPdfService,
} from '../api/src/banking/statements/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { layoutADoubtfulPdf, layoutAPdf, layoutBPdf } from './f3-pdf-fixtures.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { StatementActor } from '../api/src/banking/statements/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceLedgerAuditWriter } from '../api/src/finance/ledger/ledger.service.js';

/*
 * F3-PDF no Postgres real (migração 20261203001803_f3_pdf_extratos_conferencia.sql), banco descartável dz23_f3_pdf,
 * como dz23_app:
 *   - extrair grava o RASCUNHO (lote + linhas) e nada no extrato; o mesmo PDF de novo reaproveita o lote;
 *   - conferir importa pelo pipeline do OFX (importação `pdf`, chave hash por conta/data/valor/descrição/ordem), chama
 *     a conciliação automática de verdade e apaga as linhas do rascunho; o PDF que repete o período não duplica;
 *   - linha duvidosa sem decisão não entra; descartar fecha o lote e libera o reenvio do mesmo arquivo;
 *   - duas conferências ao mesmo tempo do mesmo lote: uma importa, a outra recebe 409;
 *   - empresa B não lê nem pendura nada no rascunho da A (RLS e FK composta);
 *   - o banco recusa sozinho: lote nascendo importado, pular de extraido para importado, mudar hash/rótulo, mexer em
 *     linha de lote fechado, apagar linha de lote aberto, apagar lote (o app não tem DELETE).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
};
const accounts = { a: randomUUID(), a2: randomUUID(), b: randomUUID() };
const auditRequest = { id: 'req-f3-pdf', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

type PgError = { code?: string; message?: string; hint?: string; statusCode?: number };

describeWithDatabase('F3-PDF: extrato em PDF com conferência no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let statements: DrizzleStatementsRepository;
  let pdfs: DrizzleStatementPdfRepository;
  let service: StatementPdfService<DatabaseTransaction>;
  let auditService: AuditTrailService;
  const events: AuditEvent[] = [];
  const hookCalls: string[][] = [];
  const actor: StatementActor<DatabaseTransaction> = { actorId: 'user-fin-pdf', audit: async (event) => { events.push(event); } };

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const auditWriter: FinanceLedgerAuditWriter<DatabaseTransaction> = (event, tx, who) => auditService.recordInTransaction(auditRequest, { ...event, actorId: who.actorId }, tx);
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: auditWriter }));
    const reconciliation = reconciliationStatementHooks(new ReconciliationService(postgresReconciliationDeps({ database, ledger, audit: auditWriter })));
    statements = new DrizzleStatementsRepository(database);
    pdfs = new DrizzleStatementPdfRepository(database);
    const importer = new StatementImportService(statements, {
      onNewTransactions: async (tx, scope, ids) => {
        hookCalls.push([...ids]);
        await reconciliation.onNewTransactions(tx, scope, ids);
      },
    });
    service = new StatementPdfService({ statements, pdfs, importer });
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-PDF', 'active')", [tenantId, `tenant-f3pdf-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-PDF', 'active')",
        [scope.companyId, scope.tenantId, `company-f3pdf-${scope.companyId}`]);
    }
    const account = (id: string, scope: { tenantId: string; companyId: string }, name: string) => admin.query(
      `INSERT INTO fin_bank_accounts (id, tenant_id, company_id, name, kind, bank_code, account_number, opening_date, created_by)
       VALUES ($1, $2, $3, $4, 'corrente', '001', '98765-4', '2026-01-01', 'teste-pdf')`, [id, scope.tenantId, scope.companyId, name]);
    await account(accounts.a, scopes.a, 'Conta A');
    await account(accounts.a2, scopes.a, 'Conta A2');
    await account(accounts.b, scopes.b, 'Conta da B');
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  async function cleanup(): Promise<void> {
    for (const tenantId of Object.values(tenants)) {
      await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      for (const table of ['fin_statement_pdf_lines', 'fin_statement_pdf_batches', 'fin_bank_transactions', 'fin_statement_imports', 'fin_settings', 'fin_bank_accounts',
        'fin_cost_centers', 'fin_categories']) {
        await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      }
      await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    }
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Transação do app com o escopo dado; sempre desfeita. */
  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  const count = async (sql: string, params: unknown[]) => Number((await admin.query(sql, params)).rows[0]!.count);
  const upload = (content: Buffer, account = accounts.a, scope = scopes.a) => service.upload(actor, scope, { bankAccountId: account, content });
  const review = (batchId: string, input: Parameters<typeof service.review>[5] = {}, account = accounts.a, scope = scopes.a) =>
    pdfs.transaction(scope, (tx) => service.review(tx, actor, scope, account, batchId, input));

  it('extrair grava só o rascunho; conferir importa (origem pdf), concilia e apaga as linhas do rascunho; repetir não duplica', async () => {
    const draft = await upload(layoutBPdf());
    expect(draft).toMatchObject({ status: 'extraido', layout: 'credito-debito', totalLines: 4, reused: false, differenceCents: 0 });
    expect(await count('SELECT count(*) FROM fin_statement_pdf_lines WHERE tenant_id = $1 AND batch_id = $2', [tenants.a, draft.batchId])).toBe(4);
    expect(await count('SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1', [tenants.a])).toBe(0);
    expect(await count('SELECT count(*) FROM fin_statement_imports WHERE tenant_id = $1', [tenants.a])).toBe(0);
    const stored = (await admin.query('SELECT file_label, file_sha256, opening_balance_cents, closing_balance_cents FROM fin_statement_pdf_batches WHERE id = $1', [draft.batchId])).rows[0];
    expect(stored).toMatchObject({ file_label: 'extrato-pdf-credito-debito-2026-11-01-a-2026-11-30.pdf', opening_balance_cents: '200000', closing_balance_cents: '230321' });
    expect(stored.file_sha256).toMatch(/^[0-9a-f]{64}$/u);

    const again = await upload(layoutBPdf());
    expect(again).toMatchObject({ batchId: draft.batchId, reused: true });

    const result = await review(draft.batchId);
    expect(result).toMatchObject({ status: 'importado', newLines: 4, duplicateLines: 0, excludedLines: 0 });
    const rows = (await admin.query(`SELECT posted_on::text AS posted_on, amount_cents, status, dedupe_key, description FROM fin_bank_transactions
      WHERE tenant_id = $1 AND import_id = $2 ORDER BY posted_on, amount_cents`, [tenants.a, result.importId])).rows;
    expect(rows.map((row) => [row.posted_on, Number(row.amount_cents), row.status])).toEqual([
      ['2026-11-02', 80_000, 'pendente'], ['2026-11-04', -25_000, 'pendente'], ['2026-11-04', -25_000, 'pendente'], ['2026-11-20', 321, 'pendente'],
    ]);
    for (const row of rows) expect(row.dedupe_key).toMatch(/^hash:[0-9a-f]{64}$/u);
    expect(new Set(rows.map((row) => row.dedupe_key)).size).toBe(4);
    const imported = (await admin.query('SELECT source, file_name, statement_balance_cents FROM fin_statement_imports WHERE id = $1', [result.importId])).rows[0];
    expect(imported).toEqual({ source: 'pdf', file_name: 'extrato-pdf-credito-debito-2026-11-01-a-2026-11-30.pdf', statement_balance_cents: '230321' });
    expect(hookCalls.at(-1)).toHaveLength(4);
    expect(await count('SELECT count(*) FROM fin_statement_pdf_lines WHERE tenant_id = $1 AND batch_id = $2', [tenants.a, draft.batchId])).toBe(0);
    const batch = (await admin.query('SELECT status, import_id, reviewed_by FROM fin_statement_pdf_batches WHERE id = $1', [draft.batchId])).rows[0];
    expect(batch).toEqual({ status: 'importado', import_id: result.importId, reviewed_by: 'user-fin-pdf' });
    expect(events.map((event) => event.action)).toEqual(['bank.statement_pdf_extracted', 'bank.statement_pdf_reviewed', 'bank.statement_imported']);

    expect(await upload(layoutBPdf())).toMatchObject({ batchId: draft.batchId, reused: true, status: 'importado' });
    expect(await count('SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1', [tenants.a])).toBe(4);
  });

  it('PDF que repete o período (bytes diferentes) na mesma conta → nenhuma linha nova; em outra conta entra', async () => {
    const first = await upload(layoutAPdf());
    await review(first.batchId);
    const overlap = await upload(layoutAPdf({ closing: '11.133,65 C ' }));
    expect(overlap.batchId).not.toBe(first.batchId);
    expect(await review(overlap.batchId)).toMatchObject({ newLines: 0, duplicateLines: 3 });
    const other = await upload(layoutAPdf(), accounts.a2);
    expect(await review(other.batchId, {}, accounts.a2)).toMatchObject({ newLines: 3 });
  });

  it('linha duvidosa sem decisão não entra; descartar fecha o lote e libera o mesmo arquivo', async () => {
    const draft = await upload(layoutADoubtfulPdf(), accounts.a2);
    expect(draft.flaggedLines).toBe(4);
    const refused = await errorOf(review(draft.batchId, { acceptDifference: true }, accounts.a2));
    expect(refused).toMatchObject({ code: 'STATEMENT_PDF_REVIEW_INVALID', statusCode: 422 });
    const before = await count('SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1 AND bank_account_id = $2', [tenants.a, accounts.a2]);
    expect(await pdfs.transaction(scopes.a, (tx) => service.discard(tx, actor, scopes.a, accounts.a2, draft.batchId))).toMatchObject({ status: 'descartado' });
    expect(await count('SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1 AND bank_account_id = $2', [tenants.a, accounts.a2])).toBe(before);
    expect(await count('SELECT count(*) FROM fin_statement_pdf_lines WHERE batch_id = $1', [draft.batchId])).toBe(0);
    const again = await upload(layoutADoubtfulPdf(), accounts.a2);
    expect(again).toMatchObject({ reused: false, status: 'extraido' });
    expect(again.batchId).not.toBe(draft.batchId);
  });

  it('duas conferências ao mesmo tempo do mesmo lote: uma importa, a outra 409 (nada em dobro)', async () => {
    const otherAccount = randomUUID();
    await admin.query(`INSERT INTO fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_date, created_by)
      VALUES ($1, $2, $3, 'Conta concorrência', 'corrente', '2026-01-01', 'teste-pdf')`, [otherAccount, scopes.a.tenantId, scopes.a.companyId]);
    const draft = await upload(layoutBPdf(), otherAccount);
    const results = await Promise.allSettled([review(draft.batchId, {}, otherAccount), review(draft.batchId, {}, otherAccount)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'STATEMENT_PDF_BATCH_CLOSED', statusCode: 409 });
    expect(await count('SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1 AND bank_account_id = $2', [tenants.a, otherAccount])).toBe(4);
  });

  it('empresa B não lê nem pendura linha no rascunho da A (RLS e FK composta)', async () => {
    const draft = await upload(layoutBPdf(), accounts.b, scopes.b);
    const fromA = await upload(layoutCPdfLike(), accounts.a2);
    await asApp(scopes.a, async () => {
      expect((await app.query('SELECT count(*) FROM fin_statement_pdf_batches WHERE id = $1', [draft.batchId])).rows[0].count).toBe('0');
      expect((await app.query('SELECT count(*) FROM fin_statement_pdf_lines WHERE batch_id = $1', [draft.batchId])).rows[0].count).toBe('0');
    });
    // A, na própria empresa, tenta pendurar linha no lote da B (id certo, empresa errada) → FK composta recusa.
    const error = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_statement_pdf_lines (id, tenant_id, company_id, bank_account_id, batch_id, line_no,
      posted_on, amount_cents, description, extracted_description) VALUES ($1, $2, $3, $4, $5, 99, '2026-11-02', 100, 'x', 'x')`,
    [randomUUID(), scopes.a.tenantId, scopes.a.companyId, accounts.a2, draft.batchId])));
    expect(error.code).toBe('23503');
    // E não grava na empresa B (política de INSERT).
    const rls = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_statement_pdf_lines (id, tenant_id, company_id, bank_account_id, batch_id, line_no,
      description, extracted_description) VALUES ($1, $2, $3, $4, $5, 98, 'x', 'x')`, [randomUUID(), scopes.b.tenantId, scopes.b.companyId, accounts.b, draft.batchId])));
    expect(rls.code).toBe('42501');
    expect(fromA.status).toBe('extraido');
  });

  it('o banco recusa sozinho: nascer importado, pular estado, mudar hash, mexer em lote fechado, apagar linha aberta, apagar lote', async () => {
    const open = await upload(layoutBPdf(), accounts.a2);
    const lineId = (await admin.query('SELECT id FROM fin_statement_pdf_lines WHERE batch_id = $1 ORDER BY line_no LIMIT 1', [open.batchId])).rows[0].id;
    const insertBorn = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_statement_pdf_batches (id, tenant_id, company_id, bank_account_id, status, layout,
      file_sha256, file_label, page_count, total_lines, flagged_lines, lines_sum_cents, created_by, expires_at)
      VALUES ($1, $2, $3, $4, 'importado', 'valor-cd', $5, 'extrato.pdf', 1, 1, 0, 0, 'x', now() + interval '1 day')`,
    [randomUUID(), scopes.a.tenantId, scopes.a.companyId, accounts.a2, 'f'.repeat(64)])));
    expect(insertBorn.hint).toBe('DZ23_STATEMENT_PDF_BATCH_TRANSITION_INVALID');
    const jump = await errorOf(asApp(scopes.a, () => app.query("UPDATE fin_statement_pdf_batches SET status = 'importado', import_id = NULL WHERE id = $1", [open.batchId])));
    expect(jump.hint).toBe('DZ23_STATEMENT_PDF_BATCH_TRANSITION_INVALID');
    const sha = await errorOf(asApp(scopes.a, () => app.query('UPDATE fin_statement_pdf_batches SET file_sha256 = $2 WHERE id = $1', [open.batchId, 'e'.repeat(64)])));
    expect(sha.code).toBe('42501');
    const deleteOpenLine = await errorOf(asApp(scopes.a, () => app.query('DELETE FROM fin_statement_pdf_lines WHERE id = $1', [lineId])));
    expect(deleteOpenLine.hint).toBe('DZ23_STATEMENT_PDF_LINE_BATCH_OPEN');
    const deleteBatch = await errorOf(asApp(scopes.a, () => app.query('DELETE FROM fin_statement_pdf_batches WHERE id = $1', [open.batchId])));
    expect(deleteBatch.code).toBe('42501');
    const truncate = await errorOf(asApp(scopes.a, () => app.query('TRUNCATE fin_statement_pdf_lines')));
    expect(truncate.code).toBe('42501');
    const lineAmountEdit = await asApp(scopes.a, async () => (await app.query('UPDATE fin_statement_pdf_lines SET amount_cents = 123, edited = true WHERE id = $1', [lineId])).rowCount);
    expect(lineAmountEdit).toBe(1);
    const lineIdentity = await errorOf(asApp(scopes.a, () => app.query('UPDATE fin_statement_pdf_lines SET line_no = 77 WHERE id = $1', [lineId])));
    expect(lineIdentity.code).toBe('42501');

    await pdfs.transaction(scopes.a, (tx) => service.discard(tx, actor, scopes.a, accounts.a2, open.batchId));
    const reopen = await errorOf(asApp(scopes.a, () => app.query("UPDATE fin_statement_pdf_batches SET status = 'extraido' WHERE id = $1", [open.batchId])));
    expect(reopen.hint).toBe('DZ23_STATEMENT_PDF_BATCH_TRANSITION_INVALID');
    const lateLine = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_statement_pdf_lines (id, tenant_id, company_id, bank_account_id, batch_id, line_no,
      description, extracted_description) VALUES ($1, $2, $3, $4, $5, 50, 'x', 'x')`, [randomUUID(), scopes.a.tenantId, scopes.a.companyId, accounts.a2, open.batchId])));
    expect(lateLine.hint).toBe('DZ23_STATEMENT_PDF_LINE_BATCH_CLOSED');
    const zero = await errorOf(asApp(scopes.a, async () => {
      const fresh = await upload(layoutBPdf(), accounts.a2);
      return app.query('UPDATE fin_statement_pdf_lines SET amount_cents = 0 WHERE batch_id = $1', [fresh.batchId]);
    }));
    expect(zero.code).toBe('23514');
  });
});

/** Um terceiro PDF qualquer da A para o teste de RLS (leiaute A, conta A2, bytes diferentes dos outros). */
function layoutCPdfLike(): Buffer {
  return layoutAPdf({ closing: '11.133,65 C  ' });
}
