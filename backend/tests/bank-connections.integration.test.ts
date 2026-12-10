import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { BankConnectionsService, DrizzleBankConnectionsRepository, connectStateKey } from '../api/src/banking/connections/index.js';
import { SimulatorBankingAdapter } from '../api/src/banking/open-finance/index.js';
import { DrizzleStatementsRepository, StatementImportService } from '../api/src/banking/statements/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { PostgresReconciliationReader } from '../api/src/plugins/banking-reconciliation.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleWebhookEventsRepository } from '../api/src/integrations/webhook-events/index.js';
import { startOpenFinanceSimulator } from '../scripts/simuladores/open-finance-simulador.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { BankConnectionsActor } from '../api/src/banking/connections/index.js';
import type { StatementActor } from '../api/src/banking/statements/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { OpenFinanceSimulator } from '../scripts/simuladores/open-finance-simulador.js';

/*
 * F3-D3 no Postgres real (migração 20261203000500_f3_conexoes_e_webhooks.sql), banco descartável
 * dz23_f3_d3, como dz23_app, com o simulador local de Open Finance:
 *   - fluxo completo pelo serviço com os repositórios Drizzle (consentimento guardado, 2 contas, sync
 *     sem duplicar);
 *   - empresa B não lê nem grava conexão, ligação ou evento da A (RLS); FK compostas recusam conexão de
 *     outra empresa e linha de conexão numa conta que ela não cobre (achado Codex da onda 2);
 *   - mesma transação do arquivo e do Open Finance: FITID igual não duplica; mesma data e valor →
 *     duplicate_of na MESMA conta, imutável;
 *   - eventos de aviso: só pelas funções SECURITY DEFINER; repetido → false; retentativa após falha;
 *     fechar liga à empresa da transação; ninguém apaga; o app não grava direto;
 *   - guardas: conexão revogada não muda; consentimento concedido não muda (até o dono);
 *   - lista de empresas do worker (antecipada da B8): dz23_scheduler lista só as ativas (só ids);
 *     dz23_app recebe 42501;
 *   - F3-FIX2: empresa C do MESMO inquilino da A não lê nem pendura nada na A; o retorno do banco com o
 *     mesmo state duas vezes → a 2ª é recusada (e o nonce é único no banco); aviso preso em "recebido"
 *     há mais de 15 min volta a ser processado pela repetição do aviso (mesmo corpo).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
  // F3-FIX2: empresa C no MESMO inquilino da A (uma política só por tenant_id passaria no teste A×B).
  c: { tenantId: tenants.a, companyId: randomUUID() },
};
const accounts = { a: randomUUID(), a2: randomUUID(), b: randomUUID(), c: randomUUID() };
const NOW = new Date('2027-01-31T15:00:00.000Z');

type PgError = { code?: string | undefined; message?: string | undefined; hint?: string | undefined; statusCode?: number | undefined };

describeWithDatabase('F3-D3: conexões de Open Finance e eventos de aviso no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let simulator: OpenFinanceSimulator;
  let service: BankConnectionsService<DatabaseTransaction>;
  let repository: DrizzleBankConnectionsRepository;
  let statements: StatementImportService<DatabaseTransaction>;
  let statementsRepository: DrizzleStatementsRepository;
  let events: DrizzleWebhookEventsRepository;
  const audited: AuditEvent[] = [];
  const actor = (actorId: string): BankConnectionsActor<DatabaseTransaction> => ({ actorId, audit: async (event) => { audited.push(event); } });
  const fileActor: StatementActor<DatabaseTransaction> = { actorId: 'user-d3', audit: async () => undefined };

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    simulator = await startOpenFinanceSimulator({ now: () => NOW });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    repository = new DrizzleBankConnectionsRepository(database);
    statementsRepository = new DrizzleStatementsRepository(database);
    statements = new StatementImportService(statementsRepository);
    events = new DrizzleWebhookEventsRepository(database);
    const adapter = new SimulatorBankingAdapter({ baseUrl: simulator.url, clientId: 'dz23-simulador-open-finance', clientSecret: 'segredo-do-simulador-open-finance', webhookSecret: 'segredo-de-aviso-do-simulador-open-finance', now: () => NOW });
    service = new BankConnectionsService({ repository, statements, provider: () => adapter, stateKey: connectStateKey('segredo-do-state-de-integracao-com-32-caracteres'), redirectUrl: 'http://127.0.0.1:5173/dashboard/bancos/retorno', now: () => NOW });
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-D3', 'active')", [tenantId, `tenant-f3d3-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b, scopes.c]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-D3', 'active')", [scope.companyId, scope.tenantId, `company-f3d3-${scope.companyId}`]);
    }
    const account = (id: string, scope: { tenantId: string; companyId: string }, name: string) => admin.query(
      `INSERT INTO fin_bank_accounts (id, tenant_id, company_id, name, kind, bank_code, account_number, opening_date, created_by)
       VALUES ($1, $2, $3, $4, 'corrente', '999', '123456-7', '2026-01-01', 'teste-d3')`, [id, scope.tenantId, scope.companyId, name]);
    await account(accounts.a, scopes.a, 'Conta A');
    await account(accounts.a2, scopes.a, 'Conta A2');
    await account(accounts.b, scopes.b, 'Conta B');
    await account(accounts.c, scopes.c, 'Conta C');
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await simulator?.close();
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  async function cleanup(): Promise<void> {
    for (const tenantId of Object.values(tenants)) {
      for (const table of ['fin_bank_transactions', 'fin_statement_imports', 'fin_bank_connection_accounts', 'fin_bank_connections', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_categories']) {
        await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        try {
          await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
        } finally {
          await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
        }
      }
      await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    }
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      // O Drizzle embrulha o erro do pg em `cause`.
      const wrapped = error as PgError & { cause?: PgError };
      return { ...wrapped, code: wrapped.code ?? wrapped.cause?.code, hint: wrapped.hint ?? wrapped.cause?.hint, statusCode: wrapped.statusCode, message: wrapped.message };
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

  let connectionA = '';
  let itemA = '';

  it('lista de empresas do worker: dz23_scheduler vê as empresas ativas (só tenant_id e company_id); inativa fica fora; dz23_app → 42501', async () => {
    const inactive = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-D3 inativa', 'inactive')", [inactive, scopes.a.tenantId, `company-f3d3-off-${inactive}`]);
    const scheduler = new Client({ connectionString: schedulerUrl });
    await scheduler.connect();
    try {
      const result = await scheduler.query('SELECT * FROM dz23_private.finance_worker_companies()');
      expect(result.fields.map((field) => field.name)).toEqual(['tenant_id', 'company_id']);
      const ours = result.rows.filter((row: { tenant_id: string }) => Object.values(tenants).includes(row.tenant_id));
      expect(ours).toEqual(expect.arrayContaining([
        { tenant_id: scopes.a.tenantId, company_id: scopes.a.companyId },
        { tenant_id: scopes.b.tenantId, company_id: scopes.b.companyId },
        { tenant_id: scopes.c.tenantId, company_id: scopes.c.companyId },
      ]));
      expect(ours).toHaveLength(3);
      expect(ours.some((row: { company_id: string }) => row.company_id === inactive)).toBe(false);
    } finally {
      await scheduler.end();
    }
    const denied = await app.query('SELECT * FROM dz23_private.finance_worker_companies()').then(() => null, (error: PgError) => error);
    expect(denied?.code).toBe('42501');
  });

  it('fluxo completo: conexão pendente → retorno (consentimento guardado) → 2 contas (uma nova) → sync importa 4; sync de novo não duplica', async () => {
    const started = await service.start(actor('user-a'), scopes.a, {});
    const approval = await simulator.approve(started.url, { bank: 'banco-simulado' });
    const redirect = new URL(approval.redirectTo);
    await service.complete(actor('user-a'), scopes.a, { state: redirect.searchParams.get('state')!, code: redirect.searchParams.get('code')! });
    connectionA = started.connectionId;
    itemA = approval.itemId;
    const row = (await admin.query('SELECT status, provider_item_id, consent_granted_by, consent_expires_at, connect_nonce_sha256, jsonb_array_length(provider_accounts) AS accounts FROM fin_bank_connections WHERE id = $1', [connectionA])).rows[0];
    expect(row).toMatchObject({ status: 'ativa', provider_item_id: itemA, consent_granted_by: 'user-a', connect_nonce_sha256: null, accounts: 2 });
    expect(new Date(row.consent_expires_at).toISOString()).toBe(new Date(NOW.getTime() + 365 * 86_400_000).toISOString());

    await service.linkAccounts(actor('user-a'), scopes.a, { connectionId: connectionA, links: [
      { providerAccountId: `${itemA}-cc`, bankAccountId: accounts.a },
      { providerAccountId: `${itemA}-pp`, bankAccountId: 'nova' },
    ], visibleAccounts: 'all', canCreateAccounts: true });
    expect(Number((await admin.query('SELECT count(*) FROM fin_bank_accounts WHERE tenant_id = $1 AND company_id = $2', [tenants.a, scopes.a.companyId])).rows[0].count)).toBe(3);
    expect(await service.sync(scopes.a, connectionA, { actor: actor('user-a') })).toEqual({ inserted: 4, duplicates: 0, probableDuplicates: 0 });
    expect(await service.sync(scopes.a, connectionA, { actor: actor('user-a'), from: '2026-11-01' })).toEqual({ inserted: 0, duplicates: 4, probableDuplicates: 0 });
    const lines = (await admin.query('SELECT connection_id, bank_account_id, dedupe_key FROM fin_bank_transactions WHERE tenant_id = $1', [tenants.a])).rows;
    expect(lines).toHaveLength(4);
    expect(lines.every((line) => line.connection_id === connectionA && line.bank_account_id === accounts.a && line.dedupe_key.startsWith('provider:'))).toBe(true);
    expect(audited.map((event) => event.action)).toEqual(['bank.connection_started', 'bank.connection_authorized', 'bank.connection_accounts_linked', 'bank.connection_synced', 'bank.connection_synced']);
  });

  it('F3-FIX4 (D5): a sincronização grava o saldo que o Open Finance informa (fin_statement_imports open_finance) e o resumo da conciliação o lê', async () => {
    const rows = (await admin.query(`SELECT bank_account_id::text AS account, statement_balance_cents::int AS cents, statement_balance_on::text AS on_date, total_lines, file_name
      FROM fin_statement_imports WHERE tenant_id = $1 AND company_id = $2 AND source = 'open_finance' ORDER BY created_at, statement_balance_cents`, [tenants.a, scopes.a.companyId])).rows;
    const mine = rows.filter((row) => row.account === accounts.a);
    expect(mine.length).toBeGreaterThanOrEqual(1);
    expect(mine.at(-1)).toEqual({ account: accounts.a, cents: 1_523_456, on_date: '2027-01-31', total_lines: 0, file_name: null });
    expect(rows.some((row) => row.account !== accounts.a && row.cents === 500_000)).toBe(true);
    const latest = await database.withTenantScope(scopes.a, (tx) => new PostgresReconciliationReader().latestStatementBalance(tx, scopes.a, accounts.a));
    expect(latest).toEqual({ cents: 1_523_456, on: '2027-01-31' });
  });

  it('mesma transação do arquivo e do Open Finance: FITID = id do provedor não duplica; mesma data e valor → duplicate_of na mesma conta', async () => {
    const providerLine = (await admin.query("SELECT id, provider_tx_id, posted_on::text AS posted_on, amount_cents FROM fin_bank_transactions WHERE tenant_id = $1 AND amount_cents = 123456", [tenants.a])).rows[0] as { id: string; provider_tx_id: string; posted_on: string; amount_cents: string };
    const tarifa = (await admin.query("SELECT id, posted_on::text AS posted_on FROM fin_bank_transactions WHERE tenant_id = $1 AND amount_cents = -4590", [tenants.a])).rows[0] as { id: string; posted_on: string };
    const ymd = (date: string) => date.replaceAll('-', '');
    const ofx = Buffer.from(['OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', '',
      '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL<BANKACCTFROM><BANKID>999<ACCTID>123456-7</BANKACCTFROM><BANKTRANLIST><DTSTART>20261201<DTEND>20270131',
      `<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>${ymd(providerLine.posted_on)}<TRNAMT>1234.56<FITID>${providerLine.provider_tx_id}<MEMO>PIX</STMTTRN>`,
      `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${ymd(tarifa.posted_on)}<TRNAMT>-45.90<FITID>BANCO-TARIFA-1<MEMO>TARIFA</STMTTRN>`,
      '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>'].join('\n'), 'latin1');
    const result = await statementsRepository.transaction(scopes.a, (tx) => statements.importFile(tx, fileActor, scopes.a, { bankAccountId: accounts.a, fileName: 'x.ofx', content: ofx, format: 'ofx' }));
    expect(result).toMatchObject({ totalLines: 2, newLines: 1, duplicateLines: 1, probableDuplicateLines: 1 });
    const marked = (await admin.query('SELECT fitid, duplicate_of FROM fin_bank_transactions WHERE tenant_id = $1 AND duplicate_of IS NOT NULL', [tenants.a])).rows;
    expect(marked).toEqual([{ fitid: 'BANCO-TARIFA-1', duplicate_of: tarifa.id }]);
    // O banco garante: irmã de outra conta → FK 23503; duas linhas apontando a mesma irmã → 23505; o app não muda duplicate_of.
    const csv = Buffer.from(['Data;Histórico;Valor', '10/01/2027;Outra conta;-45,90', ''].join(String.fromCharCode(10)), 'utf8');
    const a2Import = await statementsRepository.transaction(scopes.a, (tx) => statements.importFile(tx, fileActor, scopes.a, { bankAccountId: accounts.a2, fileName: 'a2.csv', content: csv, format: 'csv',
      csvMapping: { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', amountColumn: 'Valor', decimal: ',' } }));
    const insertSister = (bankAccountId: string, importId: string, sister: string) => app.query(
      `INSERT INTO fin_bank_transactions (tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, duplicate_of, created_by)
       VALUES ($1, $2, $3, $4, '2027-01-10', -4590, 'x', $5, $6, 'a')`, [scopes.a.tenantId, scopes.a.companyId, bankAccountId, importId, `hash:${randomUUID()}`, sister]);
    await asApp(scopes.a, async () => {
      expect((await errorOf(insertSister(accounts.a2, a2Import.importId, providerLine.id))).code).toBe('23503');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(insertSister(accounts.a, result.importId, tarifa.id))).code).toBe('23505');
    });
    await asApp(scopes.a, async () => {
      const update = await errorOf(app.query('UPDATE fin_bank_transactions SET duplicate_of = NULL WHERE duplicate_of IS NOT NULL'));
      expect(update.code).toBe('42501');
    });
    await admin.query('BEGIN');
    try {
      const immutable = await errorOf(admin.query('UPDATE fin_bank_transactions SET duplicate_of = NULL WHERE tenant_id = $1 AND duplicate_of IS NOT NULL', [tenants.a]));
      expect(immutable.hint).toBe('DZ23_BANK_TRANSACTION_IMMUTABLE');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('FK compostas: linha com conexão de outra empresa ou numa conta que a conexão não cobre → 23503 (achado Codex onda 2)', async () => {
    // Conexão da B (pendente é suficiente para a FK de empresa).
    const connectionB = randomUUID();
    await admin.query(`INSERT INTO fin_bank_connections (id, tenant_id, company_id, provider, connect_nonce_sha256, connect_expires_at, created_by)
      VALUES ($1, $2, $3, 'simulador', $4, now(), 'teste')`, [connectionB, scopes.b.tenantId, scopes.b.companyId, 'b'.repeat(64)]);
    const line = (bankAccount: string, connection: string) => statementsRepository.transaction(scopes.a, (tx) => statements.insertProviderLines(tx, scopes.a, {
      bankAccountId: bankAccount, connectionId: connection,
      lines: [{ providerTxId: `fk-${randomUUID()}`, postedOn: '2027-01-15', amountCents: 777, description: 'x', fitid: null, counterpartyName: null, counterpartyDocument: null, checkNumber: null }],
    }));
    expect((await errorOf(line(accounts.a, connectionB))).code).toBe('23503');
    // Conexão da A, mas a conta A2 não está ligada a ela.
    expect((await errorOf(line(accounts.a2, connectionA))).code).toBe('23503');
    // Conta coberta: grava.
    expect(await line(accounts.a, connectionA)).toMatchObject({ inserted: 1 });
  });

  it('empresa B não lê nem grava conexão, ligação ou evento da A (RLS); a B não usa a conexão da A na ligação (FK)', async () => {
    expect((await service.list(scopes.b)).map((item) => item.id)).not.toContain(connectionA);
    expect((await errorOf(service.sync(scopes.b, connectionA, { actor: actor('user-b') }))).statusCode).toBe(404);
    await asApp(scopes.b, async () => {
      for (const table of ['fin_bank_connections', 'fin_bank_connection_accounts']) {
        expect((await app.query(`SELECT count(*) FROM ${table} WHERE tenant_id = $1`, [tenants.a])).rows[0].count, table).toBe('0');
      }
      const rls = await errorOf(app.query(`INSERT INTO fin_bank_connections (tenant_id, company_id, provider, connect_nonce_sha256, connect_expires_at, created_by)
        VALUES ($1, $2, 'simulador', $3, now(), 'b')`, [scopes.a.tenantId, scopes.a.companyId, 'c'.repeat(64)]));
      expect(rls.code).toBe('42501');
    });
    await asApp(scopes.b, async () => {
      const fk = await errorOf(app.query(`INSERT INTO fin_bank_connection_accounts (tenant_id, company_id, connection_id, provider_account_id, bank_account_id, created_by)
        VALUES ($1, $2, $3, 'x', $4, 'b')`, [scopes.b.tenantId, scopes.b.companyId, connectionA, accounts.b]));
      expect(fk.code).toBe('23503');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(app.query('DELETE FROM fin_bank_connections WHERE id = $1', [connectionA]))).code).toBe('42501');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(app.query("UPDATE fin_bank_connections SET provider = 'polp' WHERE id = $1", [connectionA]))).code).toBe('42501');
    });
  });

  it('FIX2: empresa C do MESMO inquilino não lê nem grava conexão, ligação ou evento da A (RLS); não usa a conexão da A (FK)', async () => {
    expect(scopes.c.tenantId).toBe(scopes.a.tenantId);
    expect((await service.list(scopes.c)).map((item) => item.id)).not.toContain(connectionA);
    expect((await errorOf(service.sync(scopes.c, connectionA, { actor: actor('user-c') }))).statusCode).toBe(404);
    expect((await errorOf(service.revoke(actor('user-c'), scopes.c, connectionA))).statusCode).toBe(404);
    await asApp(scopes.c, async () => {
      for (const table of ['fin_bank_connections', 'fin_bank_connection_accounts', 'fin_bank_transactions']) {
        expect((await app.query(`SELECT count(*) FROM ${table} WHERE company_id = $1`, [scopes.a.companyId])).rows[0].count, table).toBe('0');
      }
      expect((await app.query("UPDATE fin_bank_connections SET sync_requested_at = now() WHERE id = $1", [connectionA])).rowCount).toBe(0);
      const rls = await errorOf(app.query(`INSERT INTO fin_bank_connections (tenant_id, company_id, provider, connect_nonce_sha256, connect_expires_at, created_by)
        VALUES ($1, $2, 'simulador', $3, now(), 'c')`, [scopes.a.tenantId, scopes.a.companyId, 'd'.repeat(64)]));
      expect(rls.code).toBe('42501');
    });
    await asApp(scopes.c, async () => {
      const fk = await errorOf(app.query(`INSERT INTO fin_bank_connection_accounts (tenant_id, company_id, connection_id, provider_account_id, bank_account_id, created_by)
        VALUES ($1, $2, $3, 'x', $4, 'c')`, [scopes.c.tenantId, scopes.c.companyId, connectionA, accounts.c]));
      expect(fk.code).toBe('23503');
    });
    expect(await repository.webhookTargets('simulador', itemA, null)).toEqual([{ scope: scopes.a, connectionId: connectionA }]);
  });

  it('FIX2: retorno do banco com o MESMO state duas vezes → a 2ª é recusada (403) e nada muda; o nonce pendente é único no banco', async () => {
    const started = await service.start(actor('user-a'), scopes.a, {});
    const approval = await simulator.approve(started.url, { bank: 'banco-simulado' });
    const redirect = new URL(approval.redirectTo);
    const callback = { state: redirect.searchParams.get('state')!, code: redirect.searchParams.get('code')! };
    await service.complete(actor('user-a'), scopes.a, callback);
    const before = (await admin.query('SELECT status, provider_item_id, consent_granted_at, updated_at FROM fin_bank_connections WHERE id = $1', [started.connectionId])).rows[0];
    expect(before).toMatchObject({ status: 'ativa', provider_item_id: approval.itemId });
    const again = await errorOf(service.complete(actor('user-a'), scopes.a, callback));
    expect(again).toMatchObject({ code: 'CONNECT_STATE_INVALID', statusCode: 403 });
    expect((await admin.query('SELECT status, provider_item_id, consent_granted_at, updated_at FROM fin_bank_connections WHERE id = $1', [started.connectionId])).rows[0]).toEqual(before);
    // Duas tentativas ao mesmo tempo com um state novo: só uma conclui.
    const raced = await service.start(actor('user-a'), scopes.a, {});
    const racedRedirect = new URL((await simulator.approve(raced.url, { bank: 'banco-simulado' })).redirectTo);
    const racedCallback = { state: racedRedirect.searchParams.get('state')!, code: racedRedirect.searchParams.get('code')! };
    const results = await Promise.allSettled([service.complete(actor('user-a'), scopes.a, racedCallback), service.complete(actor('user-a'), scopes.a, racedCallback)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    // O banco recusa dois pendentes com o mesmo nonce.
    const nonce = 'e'.repeat(64);
    const insertPending = () => admin.query(`INSERT INTO fin_bank_connections (tenant_id, company_id, provider, connect_nonce_sha256, connect_expires_at, created_by)
      VALUES ($1, $2, 'simulador', $3, now(), 'teste')`, [scopes.a.tenantId, scopes.a.companyId, nonce]);
    await admin.query('BEGIN');
    try {
      await insertPending();
      expect(await errorOf(insertPending())).toMatchObject({ code: '23505' });
    } finally {
      await admin.query('ROLLBACK');
    }
    // Limpa as conexões deste teste (o teste de revogação conta as linhas só da conexão A).
    for (const id of [started.connectionId, raced.connectionId]) await service.revoke(actor('user-dono'), scopes.a, id).catch(() => undefined);
  });

  it('FIX2: aviso preso em "recebido" há mais de 15 min → a repetição com o MESMO corpo reabre (attempts + 1); antes disso ou com outro corpo, não', async () => {
    const sha = 'c'.repeat(64);
    const stuck = `ev-preso-${randomUUID()}`;
    // O processo gravou e caiu antes de fechar (recebido há 20 min).
    await admin.query(`INSERT INTO provider_webhook_events (provider, event_id, payload_sha256, received_at) VALUES ('open_finance_simulador', $1, $2, now() - interval '20 minutes')`, [stuck, sha]);
    expect(await events.record('open_finance_simulador', stuck, 'd'.repeat(64))).toEqual({ inserted: false }); // outro corpo: não
    expect(await events.record('open_finance_simulador', stuck, sha)).toEqual({ inserted: true });
    const reopened = (await admin.query('SELECT status, attempts, last_attempt_at IS NOT NULL AS marked FROM provider_webhook_events WHERE event_id = $1', [stuck])).rows[0];
    expect(reopened).toEqual({ status: 'recebido', attempts: 2, marked: true });
    // Reaberto agora: a repetição logo em seguida não reabre de novo.
    expect(await events.record('open_finance_simulador', stuck, sha)).toEqual({ inserted: false });
    await events.finish('open_finance_simulador', stuck, 'processado', undefined, scopes.a);
    expect((await admin.query('SELECT status FROM provider_webhook_events WHERE event_id = $1', [stuck])).rows[0]).toEqual({ status: 'processado' });
    // Recebido há pouco (5 min): continua repetido.
    const fresh = `ev-novo-${randomUUID()}`;
    await admin.query(`INSERT INTO provider_webhook_events (provider, event_id, payload_sha256, received_at) VALUES ('open_finance_simulador', $1, $2, now() - interval '5 minutes')`, [fresh, sha]);
    expect(await events.record('open_finance_simulador', fresh, sha)).toEqual({ inserted: false });
    // A guarda só aceita a volta recebido → recebido com attempts + 1 (nem o dono muda received_at).
    await admin.query('BEGIN');
    try {
      expect((await errorOf(admin.query("UPDATE provider_webhook_events SET received_at = now() WHERE event_id = $1", [fresh]))).hint).toBe('DZ23_PROVIDER_WEBHOOK_EVENT_IMMUTABLE');
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      expect((await errorOf(admin.query("UPDATE provider_webhook_events SET last_attempt_at = now() WHERE event_id = $1", [stuck]))).hint).toBe('DZ23_PROVIDER_WEBHOOK_EVENT_IMMUTABLE');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('eventos de aviso: gravar e fechar só pelas funções; repetido → false; falhou + mesmo corpo → retentativa; empresa ligada ao fechar; ninguém apaga', async () => {
    const sha = 'a'.repeat(64);
    const eventId = `ev-${randomUUID()}`;
    expect(await events.record('open_finance_simulador', eventId, sha)).toEqual({ inserted: true });
    expect(await events.record('open_finance_simulador', eventId, sha)).toEqual({ inserted: false });
    await events.finish('open_finance_simulador', eventId, 'falhou', 'BANKING_TIMEOUT');
    expect(await events.record('open_finance_simulador', eventId, 'b'.repeat(64))).toEqual({ inserted: false }); // outro corpo, mesmo id: não
    expect(await events.record('open_finance_simulador', eventId, sha)).toEqual({ inserted: true }); // retentativa
    await events.finish('open_finance_simulador', eventId, 'processado', undefined, scopes.a);
    const row = (await admin.query('SELECT status, attempts, tenant_id, company_id, error_code FROM provider_webhook_events WHERE event_id = $1', [eventId])).rows[0];
    expect(row).toMatchObject({ status: 'processado', attempts: 2, tenant_id: scopes.a.tenantId, company_id: scopes.a.companyId, error_code: null });
    await asApp(scopes.a, async () => {
      expect((await app.query('SELECT count(*) FROM provider_webhook_events WHERE event_id = $1', [eventId])).rows[0].count).toBe('1');
    });
    await asApp(scopes.b, async () => {
      expect((await app.query('SELECT count(*) FROM provider_webhook_events WHERE event_id = $1', [eventId])).rows[0].count).toBe('0');
      expect((await errorOf(app.query("INSERT INTO provider_webhook_events (provider, event_id, payload_sha256) VALUES ('x_y', 'z', $1)", [sha]))).code).toBe('42501');
    });
    await asApp(scopes.a, async () => {
      expect((await errorOf(app.query("UPDATE provider_webhook_events SET status = 'recebido' WHERE event_id = $1", [eventId]))).code).toBe('42501');
    });
    await admin.query('BEGIN');
    try {
      expect((await errorOf(admin.query('DELETE FROM provider_webhook_events WHERE event_id = $1', [eventId]))).hint).toBe('DZ23_PROVIDER_WEBHOOK_EVENT_IMMUTABLE');
    } finally {
      await admin.query('ROLLBACK');
    }
    const targets = await repository.webhookTargets('simulador', itemA, null);
    expect(targets).toEqual([{ scope: scopes.a, connectionId: connectionA }]);
    expect(await repository.webhookTargets('simulador', null, `${itemA}-cc`)).toEqual([{ scope: scopes.a, connectionId: connectionA }]);
    expect(await repository.webhookTargets('polp', itemA, null)).toEqual([]);
  });

  it('consentimento vencido no banco → "expirada"; revogar → "revogada", contas desligadas; revogada e consentimento concedido não mudam (até o dono)', async () => {
    const adapter = new SimulatorBankingAdapter({ baseUrl: simulator.url, clientId: 'dz23-simulador-open-finance', clientSecret: 'segredo-do-simulador-open-finance', webhookSecret: 'segredo-de-aviso-do-simulador-open-finance', now: () => NOW });
    await adapter.revoke(itemA);
    expect((await errorOf(service.sync(scopes.a, connectionA, { actor: actor('user-a') }))).code).toBe('BANKING_CONSENT_EXPIRED');
    expect((await admin.query('SELECT status, last_error_code FROM fin_bank_connections WHERE id = $1', [connectionA])).rows[0]).toEqual({ status: 'expirada', last_error_code: 'BANKING_CONSENT_EXPIRED' });
    await admin.query('BEGIN');
    try {
      expect((await errorOf(admin.query("UPDATE fin_bank_connections SET consent_granted_by = 'outro' WHERE id = $1", [connectionA]))).hint).toBe('DZ23_BANK_CONNECTION_IMMUTABLE');
    } finally {
      await admin.query('ROLLBACK');
    }
    await service.revoke(actor('user-dono'), scopes.a, connectionA);
    const revoked = (await admin.query('SELECT status, consent_revoked_by FROM fin_bank_connections WHERE id = $1', [connectionA])).rows[0];
    expect(revoked).toEqual({ status: 'revogada', consent_revoked_by: 'user-dono' });
    expect(Number((await admin.query('SELECT count(*) FROM fin_bank_connection_accounts WHERE connection_id = $1 AND unlinked_at IS NULL', [connectionA])).rows[0].count)).toBe(0);
    await admin.query('BEGIN');
    try {
      expect((await errorOf(admin.query("UPDATE fin_bank_connections SET status = 'ativa', consent_revoked_at = NULL, consent_revoked_by = NULL WHERE id = $1", [connectionA]))).hint).toBe('DZ23_BANK_CONNECTION_REVOKED');
    } finally {
      await admin.query('ROLLBACK');
    }
    // A linha de extrato da conexão revogada continua (evidência da conciliação).
    expect(Number((await admin.query('SELECT count(*) FROM fin_bank_transactions WHERE connection_id = $1', [connectionA])).rows[0].count)).toBe(5);
  });
});
