import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleStatementsRepository, StatementError, StatementImportService } from '../api/src/banking/statements/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { deterministicUuid } from '../shared/src/deterministic-id.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { StatementActor } from '../api/src/banking/statements/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';

/*
 * F3-D1 no Postgres real (migração 20261203000400_f3_extratos.sql), banco descartável dz23_f3_d1,
 * como dz23_app:
 *   - importar OFX/CSV pelo serviço com o repositório Drizzle: reimportar não cria linha nova; mesmo
 *     período com uma linha a mais cria 1; duas linhas idênticas sem FITID ficam duas; ids por HKDF;
 *   - duas importações SIMULTÂNEAS do mesmo arquivo: uma cria, a outra é reaproveitada (trava por conta);
 *   - auditoria que falha desfaz a importação inteira;
 *   - empresa B não lê nem grava linha da A; FK composta não deixa usar a conta ou a importação da A;
 *   - o banco recusa sozinho: valor zero, nascer conciliada, mudar valor/data/chave (até o dono),
 *     DELETE/TRUNCATE e UPDATE na importação pelo app.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const fixture = (name: string) => readFileSync(new URL(`./fixtures/ofx/${name}`, import.meta.url));

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
};
const accounts = { a: randomUUID(), a2: randomUUID(), b: randomUUID() };

type PgError = { code?: string; message?: string; hint?: string };

describeWithDatabase('F3-D1: extratos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let repository: DrizzleStatementsRepository;
  let service: StatementImportService<DatabaseTransaction>;
  const events: AuditEvent[] = [];
  const hookCalls: string[][] = [];
  const actor: StatementActor<DatabaseTransaction> = { actorId: 'user-fin-d1', audit: async (event) => { events.push(event); } };

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    repository = new DrizzleStatementsRepository(database);
    service = new StatementImportService(repository, { onNewTransactions: async (_tx, _scope, ids) => { hookCalls.push([...ids]); } });
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-D1', 'active')", [tenantId, `tenant-f3d1-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-D1', 'active')",
        [scope.companyId, scope.tenantId, `company-f3d1-${scope.companyId}`]);
    }
    const account = (id: string, scope: { tenantId: string; companyId: string }, name: string, bankCode: string | null, number: string | null) => admin.query(
      `INSERT INTO fin_bank_accounts (id, tenant_id, company_id, name, kind, bank_code, account_number, opening_date, created_by)
       VALUES ($1, $2, $3, $4, 'corrente', $5, $6, '2026-01-01', 'teste-d1')`, [id, scope.tenantId, scope.companyId, name, bankCode, number]);
    await account(accounts.a, scopes.a, 'Banco do Brasil', '001', '98765-4');
    await account(accounts.a2, scopes.a, 'Bradesco', '237', '55555-0');
    await account(accounts.b, scopes.b, 'Conta da B', '001', '1');
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  async function cleanup(): Promise<void> {
    for (const tenantId of Object.values(tenants)) {
      for (const table of ['fin_bank_transactions', 'fin_statement_imports', 'fin_bank_connection_accounts', 'fin_bank_connections', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_categories']) {
        await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      }
      await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    }
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError & StatementErrorLike> {
    try {
      await promise;
    } catch (error) {
      return error as PgError & StatementErrorLike;
    }
    return { code: 'NO_ERROR' };
  }
  type StatementErrorLike = { statusCode?: number };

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

  const importFile = (input: Parameters<typeof service.importFile>[3], on = scopes.a, who = actor) =>
    repository.transaction(on, (tx) => service.importFile(tx, who, on, input));
  const ofx = (name: string, account = accounts.a) => ({ bankAccountId: account, fileName: name, content: fixture(name), format: 'ofx' as const });
  const count = async (sql: string, params: unknown[]) => Number((await admin.query(sql, params)).rows[0]!.count);

  it('importa o OFX: 3 linhas pendentes com id por HKDF e busca sem acento; reimportar → reused, nada novo', async () => {
    const first = await importFile(ofx('sgml-1x-cp1252.ofx'));
    expect(first).toMatchObject({ totalLines: 3, newLines: 3, duplicateLines: 0, reused: false, accountMismatch: false });
    const rows = (await admin.query('SELECT id, dedupe_key, status, search_text, amount_cents FROM fin_bank_transactions WHERE tenant_id = $1 ORDER BY posted_on, fitid', [tenants.a])).rows;
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.id).toBe(deterministicUuid('dz23:f3:bank-transaction:v1', [scopes.a.tenantId, scopes.a.companyId, accounts.a, row.dedupe_key]));
      expect(row.status).toBe('pendente');
    }
    expect(rows[0].search_text).toMatch(/^pagto tarifa pacote servicos .+ acao jose$/u);
    expect(Number(rows[0].amount_cents)).toBe(-123_456);
    expect(events.filter((event) => event.action === 'bank.statement_imported')).toHaveLength(1);
    expect(hookCalls.at(-1)).toHaveLength(3);

    const again = await importFile({ ...ofx('sgml-1x-cp1252.ofx'), fileName: 'de-novo.ofx' });
    expect(again).toMatchObject({ importId: first.importId, reused: true, newLines: 0, duplicateLines: 3 });
    expect(await count('SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1', [tenants.a])).toBe(3);
    expect(await count('SELECT count(*) FROM fin_statement_imports WHERE tenant_id = $1', [tenants.a])).toBe(1);

    const listed = await repository.transaction(scopes.a, (tx) => repository.listTransactions(tx, scopes.a, { bankAccountIds: [accounts.a], q: 'SERVIÇOS ação', page: 1, pageSize: 10 }));
    expect(listed.items.map((item) => item.fitid)).toEqual(['D1-0001']);
    const imports = await repository.transaction(scopes.a, (tx) => repository.listImports(tx, scopes.a, accounts.a, { page: 1, pageSize: 10 }));
    expect(imports.items[0]).toMatchObject({ id: first.importId, totalLines: 3, newLines: 3, statementBalanceCents: 1_026_544, statementBalanceOn: '2026-12-04', periodFrom: '2026-12-01', periodTo: '2026-12-04' });
  });

  it('mesmo período com uma linha a mais → só 1 nova; duas linhas idênticas sem FITID → 2', async () => {
    const extra = fixture('sgml-1x-cp1252.ofx').toString('latin1').replace('</BANKTRANLIST>',
      '<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261204\n<TRNAMT>-5,00\n<FITID>D1-0004\n<MEMO>Tarifa extra\n</STMTTRN>\n</BANKTRANLIST>');
    const result = await importFile({ ...ofx('sgml-1x-cp1252.ofx'), content: Buffer.from(extra, 'latin1') });
    expect(result).toMatchObject({ reused: false, totalLines: 4, newLines: 1, duplicateLines: 3 });
    const duplicates = await importFile(ofx('duplicadas-mesmo-dia.ofx', accounts.a2));
    expect(duplicates).toMatchObject({ totalLines: 2, newLines: 2, accountMismatch: true });
    expect(await count('SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1 AND bank_account_id = $2', [tenants.a, accounts.a2])).toBe(2);
  });

  it('duas importações simultâneas do mesmo arquivo: uma cria, a outra é reaproveitada; nenhuma linha em dobro', async () => {
    const content = fixture('xml-2x.ofx');
    const results = await Promise.all([1, 2, 3].map(() => importFile({ bankAccountId: accounts.a2, fileName: 'x.ofx', content, format: 'ofx' })));
    expect(results.filter((result) => !result.reused)).toHaveLength(1);
    expect(results.filter((result) => result.reused)).toHaveLength(2);
    expect(new Set(results.map((result) => result.importId)).size).toBe(1);
    expect(await count("SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1 AND bank_account_id = $2 AND fitid LIKE 'X2-%'", [tenants.a, accounts.a2])).toBe(2);
  });

  it('CSV com mapeamento grava pela mesma regra; auditoria que falha desfaz tudo', async () => {
    const content = Buffer.from('Data;Histórico;Débito;Crédito\n01/12/2026;Tarifa CSV;12,50;\n02/12/2026;PIX CSV;;1.500,00\n', 'utf8');
    const mapping = { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', debitColumn: 'Débito', creditColumn: 'Crédito', decimal: ',' } as const;
    const failing: StatementActor<DatabaseTransaction> = { actorId: 'user-fin-d1', audit: async () => { throw new Error('trilha fora do ar'); } };
    await expect(importFile({ bankAccountId: accounts.a, fileName: 'e.csv', content, format: 'csv', csvMapping: mapping }, scopes.a, failing)).rejects.toThrow('trilha fora do ar');
    expect(await count("SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1 AND description LIKE '%CSV'", [tenants.a])).toBe(0);
    expect(await count("SELECT count(*) FROM fin_statement_imports WHERE tenant_id = $1 AND source = 'csv'", [tenants.a])).toBe(0);
    const ok = await importFile({ bankAccountId: accounts.a, fileName: 'e.csv', content, format: 'csv', csvMapping: mapping });
    expect(ok).toMatchObject({ newLines: 2 });
    expect(await count("SELECT count(*) FROM fin_bank_transactions WHERE tenant_id = $1 AND description LIKE '%CSV' AND dedupe_key LIKE 'hash:%'", [tenants.a])).toBe(2);
  });

  it('Open Finance (insertProviderLines): id do provedor como chave, sem importação, repetição não duplica', async () => {
    // F3-D3: a linha do provedor exige a conexão da MESMA empresa e a conta ligada a ela (FK compostas).
    const connectionId = randomUUID();
    await admin.query(`INSERT INTO fin_bank_connections (id, tenant_id, company_id, provider, connect_nonce_sha256, connect_expires_at, created_by)
      VALUES ($1, $2, $3, 'simulador', $4, now(), 'teste-d1')`, [connectionId, scopes.a.tenantId, scopes.a.companyId, 'd'.repeat(64)]);
    await admin.query(`INSERT INTO fin_bank_connection_accounts (tenant_id, company_id, connection_id, provider_account_id, bank_account_id, created_by)
      VALUES ($1, $2, $3, 'conta-of', $4, 'teste-d1')`, [scopes.a.tenantId, scopes.a.companyId, connectionId, accounts.a]);
    const line = (providerTxId: string) => ({ postedOn: '2026-12-07', amountCents: 4_200, description: 'PIX via Open Finance', fitid: null, counterpartyName: 'Cliente OF', counterpartyDocument: null, checkNumber: null, providerTxId });
    const first = await repository.transaction(scopes.a, (tx) => service.insertProviderLines(tx, scopes.a, { bankAccountId: accounts.a, connectionId, lines: [line('of-1'), line('of-2')] }));
    const second = await repository.transaction(scopes.a, (tx) => service.insertProviderLines(tx, scopes.a, { bankAccountId: accounts.a, connectionId, lines: [line('of-2'), line('of-3')] }));
    expect(first).toEqual({ inserted: 2, duplicates: 0, probableDuplicates: 0 });
    expect(second).toEqual({ inserted: 1, duplicates: 1, probableDuplicates: 0 });
    const rows = (await admin.query("SELECT import_id, connection_id, dedupe_key FROM fin_bank_transactions WHERE tenant_id = $1 AND provider_tx_id IS NOT NULL ORDER BY dedupe_key", [tenants.a])).rows;
    expect(rows).toEqual(['of-1', 'of-2', 'of-3'].map((id) => ({ import_id: null, connection_id: connectionId, dedupe_key: `provider:${id}` })));
  });

  it('empresa B não lê nem grava linha da A; conta ou importação de outra empresa/conta é recusada', async () => {
    const otherSees = await repository.transaction(scopes.b, (tx) => repository.listTransactions(tx, scopes.b, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    expect(otherSees.total).toBe(0);
    expect((await errorOf(repository.transaction(scopes.b, (tx) => service.importFile(tx, actor, scopes.b, ofx('xml-2x.ofx', accounts.a))))).statusCode).toBe(404);

    const importA = (await admin.query('SELECT id FROM fin_statement_imports WHERE tenant_id = $1 AND bank_account_id = $2 LIMIT 1', [tenants.a, accounts.a])).rows[0].id as string;
    await asApp(scopes.b, async () => {
      expect((await app.query('SELECT count(*) FROM fin_bank_transactions')).rows[0].count).toBe('0');
      expect((await app.query('SELECT count(*) FROM fin_statement_imports')).rows[0].count).toBe('0');
      // Gravar com o escopo da A: RLS recusa.
      const rls = await errorOf(app.query(
        `INSERT INTO fin_bank_transactions (tenant_id, company_id, bank_account_id, connection_id, provider_tx_id, posted_on, amount_cents, description, dedupe_key, created_by)
         VALUES ($1, $2, $3, gen_random_uuid(), 'x', '2026-12-01', 100, 'x', 'provider:x', 'b')`, [scopes.a.tenantId, scopes.a.companyId, accounts.a]));
      expect(rls.code).toBe('42501');
    });
    await asApp(scopes.b, async () => {
      // No escopo da B, apontando para a conta da A: FK composta recusa.
      const fk = await errorOf(app.query(
        `INSERT INTO fin_bank_transactions (tenant_id, company_id, bank_account_id, connection_id, provider_tx_id, posted_on, amount_cents, description, dedupe_key, created_by)
         VALUES ($1, $2, $3, gen_random_uuid(), 'x', '2026-12-01', 100, 'x', 'provider:x', 'b')`, [scopes.b.tenantId, scopes.b.companyId, accounts.a]));
      expect(fk.code).toBe('23503');
    });
    await asApp(scopes.a, async () => {
      // Linha da conta a2 pendurada na importação da conta a: FK (conta, importação) recusa.
      const crossImport = await errorOf(app.query(
        `INSERT INTO fin_bank_transactions (tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, created_by)
         VALUES ($1, $2, $3, $4, '2026-12-01', 100, 'x', 'hash:x', 'a')`, [scopes.a.tenantId, scopes.a.companyId, accounts.a2, importA]));
      expect(crossImport.code).toBe('23503');
    });
  });

  it('o banco recusa: valor zero, nascer conciliada, mudar valor/data/chave (até o dono), DELETE/TRUNCATE e UPDATE na importação pelo app', async () => {
    const row = (await admin.query('SELECT id, import_id FROM fin_bank_transactions WHERE tenant_id = $1 AND bank_account_id = $2 LIMIT 1', [tenants.a, accounts.a])).rows[0] as { id: string; import_id: string };
    const insert = (amount: number, status: string) => app.query(
      `INSERT INTO fin_bank_transactions (tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, status, created_by)
       VALUES ($1, $2, $3, $4, '2026-12-01', $5, 'x', $6, $7, 'a')`, [scopes.a.tenantId, scopes.a.companyId, accounts.a, row.import_id, amount, `hash:${randomUUID()}`, status]);
    await asApp(scopes.a, async () => {
      expect((await errorOf(insert(0, 'pendente'))).code).toBe('23514');
    });
    await asApp(scopes.a, async () => {
      const born = await errorOf(insert(100, 'conciliada'));
      expect(born.hint).toBe('DZ23_BANK_TRANSACTION_STATUS_INVALID');
    });
    await asApp(scopes.a, async () => {
      // O app muda a situação (e o banco atualiza updated_at), mas não o valor nem apaga.
      const updated = await app.query("UPDATE fin_bank_transactions SET status = 'ignorada', updated_by = 'a' WHERE id = $1 RETURNING updated_at > created_at AS touched", [row.id]);
      expect(updated.rowCount).toBe(1);
      expect((await errorOf(app.query('UPDATE fin_bank_transactions SET amount_cents = 1 WHERE id = $1', [row.id]))).code).toBe('42501');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(app.query('DELETE FROM fin_bank_transactions WHERE id = $1', [row.id]))).code).toBe('42501');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(app.query('TRUNCATE fin_bank_transactions'))).code).toBe('42501');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(app.query('UPDATE fin_statement_imports SET new_lines = 0 WHERE id = $1', [row.import_id]))).code).toBe('42501');
    });
    // Até o dono (dz23_migrator): valor, data e chave não mudam; descrição pode ser apagada (LGPD).
    await admin.query('BEGIN');
    try {
      for (const change of ['amount_cents = 7', "posted_on = '2020-01-01'", "dedupe_key = 'hash:outra'"]) {
        await admin.query('SAVEPOINT s');
        const error = await errorOf(admin.query(`UPDATE fin_bank_transactions SET ${change} WHERE id = $1`, [row.id]));
        expect(error.hint, change).toBe('DZ23_BANK_TRANSACTION_IMMUTABLE');
        await admin.query('ROLLBACK TO SAVEPOINT s');
      }
      const anonymized = await admin.query("UPDATE fin_bank_transactions SET description = 'Titular anonimizado', counterparty_name = NULL WHERE id = $1 RETURNING search_text", [row.id]);
      expect(anonymized.rows[0].search_text).toBe('titular anonimizado');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('conta desativada → 409; conta inexistente → 404 (nada gravado)', async () => {
    await admin.query('UPDATE fin_bank_accounts SET active = false WHERE id = $1', [accounts.a2]);
    try {
      const inactive = await errorOf(importFile(ofx('itau-like.ofx', accounts.a2)));
      expect(inactive).toBeInstanceOf(StatementError);
      expect(inactive.statusCode).toBe(409);
    } finally {
      await admin.query('UPDATE fin_bank_accounts SET active = true WHERE id = $1', [accounts.a2]);
    }
    expect((await errorOf(importFile(ofx('itau-like.ofx', randomUUID())))).statusCode).toBe(404);
  });
});
