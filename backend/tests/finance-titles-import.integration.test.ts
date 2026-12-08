import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultBankAccountId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzleFinanceSetupRepository } from '../api/src/finance/setup/setup.repository.js';
import { PostgresBankAccountLedgerProbe } from '../api/src/finance/setup/setup.service.js';
import { ImportService, postgresImportBackend } from '../api/src/imports/index.js';
import { bankBalancesImportWriter } from '../api/src/imports/targets/bank-opening-balances.target.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../../shared/src/access-control.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ImportContext } from '../api/src/imports/index.js';

/*
 * F3-C7 no Postgres real (banco descartável dz23_f3_c7), como dz23_app, com a migração
 * 20261203001060_f3_importacao_financeira.sql:
 *   - o lote aceita os destinos finance-titles e bank-opening-balances (antes da 001060 o banco recusa);
 *   - planilha da Conta Azul com 5 títulos (2 pagos) → 5 títulos de origem 'importacao' e 2 baixas
 *     'migracao' no razão, trilha na mesma transação; a mesma planilha de novo → nada novo; duas
 *     gravações simultâneas da mesma planilha → os mesmos 5 títulos (ids por HKDF da chave);
 *   - categoria desconhecida → erro na prévia; a empresa B (mesmo inquilino) não casa pessoa da A;
 *   - desfazer → baixas estornadas, títulos cancelados, caixa da conta de volta a zero (o razão só ganha
 *     linhas); saldo inicial importado e desfeito.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const auditRequest = { id: 'req-f3-c7', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const owner: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

const csv = (lines: string[]) => Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8');
const HEADER = 'Data de Competência;Data de Vencimento;Data de Pagamento;Valor;Categoria;Descrição;Cliente/Fornecedor;CNPJ/CPF Cliente/Fornecedor;Centro de custo;Observações';
const ROWS = [
  '01/11/2026;10/11/2026;10/11/2026;1.500,00;Prestação de serviços;Consultoria de outubro;Cliente C7 Um;;;',
  '01/11/2026;20/12/2026;;800,00;Vendas de produtos;Pedido 101;;11.222.333/0001-81;;',
  '01/11/2026;15/12/2026;;250,50;Prestação de serviços;Suporte mensal;cliente c7 um;;;',
  '05/11/2026;12/11/2026;12/11/2026;-320,00;Aluguel;Aluguel de novembro;;529.982.247-25;;',
  '05/11/2026;30/12/2026;;-99,90;Sistemas e assinaturas;Assinatura do sistema;Fornecedor C7;;;Plano anual',
];

describeWithDatabase('F3-C7: importação de títulos e saldos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let service: ImportService<DatabaseTransaction>;

  const context = (scope: { tenantId: string; companyId: string }, actorId = 'user-c7-dono'): ImportContext<DatabaseTransaction> => ({
    scope, actorId, access: owner,
    audit: async (event, transaction) => {
      // A trilha grava na MESMA transação do bloco (o evento do razão também).
      expect(transaction).toBeDefined();
      await auditService.recordInTransaction(auditRequest, { ...event, actorId }, transaction!);
    },
  });

  async function addCompany(): Promise<{ tenantId: string; companyId: string }> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-C7', 'active')",
      [scope.companyId, scope.tenantId, `company-f3c7-${scope.companyId}`]);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by) VALUES
      ($1, $4, $5, 'pj', ARRAY['customer'], 'Cliente C7 Um', NULL, NULL, 'user-c7-dono', 'teste-c7', 'teste-c7'),
      ($2, $4, $5, 'pj', ARRAY['customer'], 'Cliente C7 Dois', 'cnpj', '11222333000181', 'user-c7-dono', 'teste-c7', 'teste-c7'),
      ($3, $4, $5, 'pf', ARRAY['supplier'], 'Fornecedor C7', 'cpf', '52998224725', 'user-c7-dono', 'teste-c7', 'teste-c7')`,
    [randomUUID(), randomUUID(), randomUUID(), scope.tenantId, scope.companyId]);
    return scope;
  }

  async function cashMovement(scope: { tenantId: string; companyId: string }): Promise<number> {
    const result = await admin.query(`SELECT COALESCE(SUM(amount_cents), 0)::bigint AS total FROM fin_ledger_entries
      WHERE tenant_id = $1 AND company_id = $2 AND basis = 'caixa' AND bank_account_id = $3::uuid`, [scope.tenantId, scope.companyId, defaultBankAccountId(scope)]);
    return Number(result.rows[0].total);
  }

  async function openingBalance(scope: { tenantId: string; companyId: string }): Promise<string> {
    const preview = await service.preview(context(scope), { target: 'bank-opening-balances', fileName: 'saldos.csv', content: csv(['Conta;Data;Saldo', 'Caixa da empresa;01/10/2026;1.000,00']) });
    expect(preview.sampleErrors).toEqual([]);
    await service.commit(context(scope), preview.batchId, { duplicateMode: 'pular', idempotencyKey: `saldos-${randomUUID()}`, canUpdate: () => false });
    return preview.batchId;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    service = new ImportService(postgresImportBackend(database));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-C7', 'active')", [tenantId, `tenant-f3c7-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /**
   * Sem limpeza destrutiva: o inquilino é aleatório (RLS separa) e o razão é só-inserção — apagar exigiria
   * `ALTER TABLE ... DISABLE TRIGGER`, que pega trava forte e dá impasse com as outras suítes que gravam no
   * razão ao mesmo tempo no CI (visto aqui: 40P01 entre a limpeza de uma suíte e a gravação de outra).
   */
  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
  }

  it('o lote aceita os destinos novos (regra da 001060) e ainda recusa destino desconhecido', async () => {
    const definition = await admin.query(`SELECT pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conname = 'data_import_batches_target_check'`);
    expect(definition.rows[0].def).toContain('finance-titles');
    expect(definition.rows[0].convalidated).toBe(true);
    const scope = await addCompany();
    await expect(admin.query(`INSERT INTO data_import_batches (tenant_id, company_id, target, source, file_name, file_sha256, created_by)
      VALUES ($1, $2, 'contas', 'dz23', 'x.csv', $3, 'teste-c7')`, [scope.tenantId, scope.companyId, 'a'.repeat(64)])).rejects.toMatchObject({ code: '23514' });
  });

  it('Conta Azul: 5 títulos (2 pagos) → 5 títulos e 2 baixas; de novo → nada novo; desfazer → cancelados, estornados, caixa de volta', async () => {
    const scope = await addCompany();
    await openingBalance(scope);
    const preview = await service.preview(context(scope), { target: 'finance-titles', fileName: 'conta-azul.csv', content: csv([HEADER, ...ROWS]) });
    expect(preview.detectedSource).toBe('conta_azul');
    expect(preview.sampleErrors).toEqual([]);
    expect(preview.counts).toEqual({ total: 5, valid: 5, invalid: 0, duplicates: 0 });

    const commit = await service.commit(context(scope), preview.batchId, { duplicateMode: 'pular', idempotencyKey: `titulos-${randomUUID()}`, canUpdate: () => false });
    expect(commit).toMatchObject({ status: 'concluida', created: 5 });
    const documents = await admin.query('SELECT id, origin, status, direction FROM fin_documents WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
    expect(documents.rows).toHaveLength(5);
    expect(documents.rows.every((row: { origin: string }) => row.origin === 'importacao')).toBe(true);
    const settlements = await admin.query("SELECT kind, source, fine_cents, interest_cents FROM fin_settlements WHERE tenant_id = $1 AND company_id = $2", [scope.tenantId, scope.companyId]);
    expect(settlements.rows).toHaveLength(2);
    expect(settlements.rows.every((row: { source: string; fine_cents: string }) => row.source === 'migracao' && Number(row.fine_cents) === 0)).toBe(true);
    expect(await cashMovement(scope)).toBe(150_000 - 32_000);
    const audited = await admin.query("SELECT action, count(*)::int AS n FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 GROUP BY action", [scope.tenantId, scope.companyId]);
    const actions = Object.fromEntries(audited.rows.map((row: { action: string; n: number }) => [row.action, row.n]));
    expect(actions).toMatchObject({ 'finance.document.create': 5, 'finance.settlement.create': 2, 'import.commit': 2, 'finance.bank_account.opening_import': 1 });

    const again = await service.preview(context(scope), { target: 'finance-titles', fileName: 'conta-azul.csv', content: csv([HEADER, ...ROWS]) });
    expect(again.counts).toEqual({ total: 5, valid: 0, invalid: 0, duplicates: 5 });
    const replay = await service.commit(context(scope), again.batchId, { duplicateMode: 'pular', idempotencyKey: `titulos-${randomUUID()}`, canUpdate: () => false });
    expect(replay).toMatchObject({ created: 0, skipped: 5 });
    expect((await admin.query('SELECT count(*)::int AS n FROM fin_documents WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId])).rows[0].n).toBe(5);

    const entriesBefore = (await admin.query('SELECT count(*)::int AS n FROM fin_ledger_entries WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId])).rows[0].n;
    const undo = await service.undo(context(scope), preview.batchId, { canRemove: () => true });
    expect(undo).toMatchObject({ removed: 5, kept: 0 });
    const after = await admin.query('SELECT status FROM fin_documents WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
    expect(after.rows.every((row: { status: string }) => row.status === 'cancelado')).toBe(true);
    const reversals = await admin.query("SELECT count(*)::int AS n FROM fin_settlements WHERE tenant_id = $1 AND company_id = $2 AND kind = 'estorno'", [scope.tenantId, scope.companyId]);
    expect(reversals.rows[0].n).toBe(2);
    expect(await cashMovement(scope)).toBe(0);
    const entriesAfter = (await admin.query('SELECT count(*)::int AS n FROM fin_ledger_entries WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId])).rows[0].n;
    expect(entriesAfter).toBeGreaterThan(entriesBefore);
  });

  it('duas gravações simultâneas da mesma planilha caem nos MESMOS 5 títulos (id por HKDF da chave)', async () => {
    const scope = await addCompany();
    await openingBalance(scope);
    const first = await service.preview(context(scope), { target: 'finance-titles', fileName: 'a.csv', content: csv([HEADER, ...ROWS]) });
    const second = await service.preview(context(scope), { target: 'finance-titles', fileName: 'b.csv', content: csv([HEADER, ...ROWS]) });
    const results = await Promise.all([
      service.commit(context(scope), first.batchId, { duplicateMode: 'pular', idempotencyKey: `conc-a-${randomUUID()}`, canUpdate: () => false }),
      service.commit(context(scope), second.batchId, { duplicateMode: 'pular', idempotencyKey: `conc-b-${randomUUID()}`, canUpdate: () => false }),
    ]);
    expect(results.map((result) => result.status)).toEqual(['concluida', 'concluida']);
    expect((await admin.query('SELECT count(*)::int AS n FROM fin_documents WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId])).rows[0].n).toBe(5);
    expect((await admin.query("SELECT count(*)::int AS n FROM fin_settlements WHERE tenant_id = $1 AND company_id = $2 AND kind = 'baixa'", [scope.tenantId, scope.companyId])).rows[0].n).toBe(2);
    expect(await cashMovement(scope)).toBe(150_000 - 32_000);
  });

  it('categoria desconhecida → erro na prévia com sugestão; a empresa B (mesmo inquilino) não casa pessoa nem vê título da A', async () => {
    const a = await addCompany();
    const b = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-C7 B', 'active')", [b.companyId, b.tenantId, `company-f3c7b-${b.companyId}`]);
    await database.withTenantScope(b, (tx) => provisionFinanceDefaults(tx, b));
    const wrong = await service.preview(context(a), { target: 'finance-titles', fileName: 'x.csv', content: csv([HEADER, '01/11/2026;10/12/2026;;100,00;Prestacao de servico;Serviço;Cliente C7 Um;;;']) });
    expect(wrong.counts).toMatchObject({ invalid: 1 });
    expect(wrong.sampleErrors.join('\n')).toContain('Você quis dizer "Prestação de serviços"');

    const fromB = await service.preview(context(b), { target: 'finance-titles', fileName: 'b.csv', content: csv([HEADER, ...ROWS.filter((row) => !row.includes(';10/11/2026;') && !row.includes(';12/11/2026;'))]) });
    expect(fromB.counts).toMatchObject({ valid: 0, invalid: 3 });
    expect(fromB.sampleErrors.join('\n')).toContain('Cadastre ou importe a pessoa antes');
    // O lote da A não existe para a B (RLS).
    await expect(service.get(b, wrong.batchId)).rejects.toMatchObject({ code: 'IMPORT_BATCH_NOT_FOUND' });
  });

  it('F3-FIX6: pessoa pelo nome com "s" e espaços repetidos ("Silva Santos") casa no SQL real (regexp \\s+ não vira s+)', async () => {
    const scope = await addCompany();
    const silva = randomUUID();
    const assis = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, trade_name, document_kind, document_value, owner_id, created_by, updated_by) VALUES
      ($1, $3, $4, 'pf', ARRAY['customer'], 'Silva Santos', NULL, NULL, NULL, 'user-c7-dono', 'teste-fix6', 'teste-fix6'),
      ($2, $3, $4, 'pj', ARRAY['supplier'], 'Comércio XYZ', 'Assis  Serviços', NULL, NULL, 'user-c7-dono', 'teste-fix6', 'teste-fix6')`,
    [silva, assis, scope.tenantId, scope.companyId]);
    const preview = await service.preview(context(scope), { target: 'finance-titles', fileName: 'fix6.csv', content: csv([HEADER,
      '01/11/2026;10/12/2026;;150,00;Prestação de serviços;Serviço FIX6;Silva Santos;;;',
      '01/11/2026;11/12/2026;;80,00;Prestação de serviços;Serviço FIX6 b;silva   SANTOS;;;',
      '01/11/2026;12/12/2026;;-45,00;Aluguel;Aluguel FIX6;assis servicos;;;']) });
    expect(preview.sampleErrors).toEqual([]);
    expect(preview.counts).toMatchObject({ total: 3, valid: 3, invalid: 0 });
    const commit = await service.commit(context(scope), preview.batchId, { duplicateMode: 'pular', idempotencyKey: `fix6-${randomUUID()}`, canUpdate: () => false });
    expect(commit).toMatchObject({ created: 3 });
    const parties = await admin.query(`SELECT party_id::text AS party_id, count(*)::int AS n FROM fin_documents WHERE tenant_id = $1 AND company_id = $2 GROUP BY party_id ORDER BY 1`,
      [scope.tenantId, scope.companyId]);
    expect(Object.fromEntries(parties.rows.map((row: { party_id: string; n: number }) => [row.party_id, row.n]))).toEqual({ [silva]: 2, [assis]: 1 });
  });

  it('saldo inicial: importado (com trilha) e desfeito volta ao valor de antes', async () => {
    const scope = await addCompany();
    const before = (await admin.query('SELECT opening_balance_cents, opening_date::text AS opening_date FROM fin_bank_accounts WHERE id = $1', [defaultBankAccountId(scope)])).rows[0];
    const batchId = await openingBalance(scope);
    const imported = (await admin.query('SELECT opening_balance_cents, opening_date::text AS opening_date FROM fin_bank_accounts WHERE id = $1', [defaultBankAccountId(scope)])).rows[0];
    expect(imported).toEqual({ opening_balance_cents: '100000', opening_date: '2026-10-01' });
    const undo = await service.undo(context(scope), batchId, { canRemove: () => true });
    expect(undo).toMatchObject({ removed: 1 });
    const restored = (await admin.query('SELECT opening_balance_cents, opening_date::text AS opening_date FROM fin_bank_accounts WHERE id = $1', [defaultBankAccountId(scope)])).rows[0];
    expect(restored).toEqual(before);
  });

  it('F3-FIX4 (3.1): duas importações simultâneas do saldo inicial da MESMA conta → a segunda espera a trava da conta e sai obsoleta (não sobrescreve)', async () => {
    const scope = await addCompany();
    const accountId = defaultBankAccountId(scope);
    const before = (await admin.query('SELECT opening_balance_cents::int AS cents, opening_date::text AS date FROM fin_bank_accounts WHERE id = $1', [accountId])).rows[0];
    const writer = bankBalancesImportWriter<DatabaseTransaction, DatabaseTransaction>({
      read: (s, work) => database.withTenantScope(s, work), pick: (tx) => tx, setup: new DrizzleFinanceSetupRepository(), probe: new PostgresBankAccountLedgerProbe(),
    });
    const record = (cents: number, date: string) => ({ accountId, openingDate: date, openingBalanceCents: cents, previousOpeningDate: before.date, previousOpeningBalanceCents: before.cents });
    const audits: string[] = [];
    const options = (label: string) => ({ audit: async () => { audits.push(label); } });

    let releaseA!: () => void;
    const gate = new Promise<void>((resolve) => { releaseA = resolve; });
    let aWrote!: () => void;
    const wroteA = new Promise<void>((resolve) => { aWrote = resolve; });
    const a = database.withTenantScope(scope, async (tx) => {
      await writer.createMany(tx, scope, [record(50_000, '2026-09-30')], 'user-a', randomUUID(), options('a'));
      aWrote();
      await gate;
    });
    await wroteA;
    const b = database.withTenantScope(scope, (tx) => writer.createMany(tx, scope, [record(70_000, '2026-09-29')], 'user-b', randomUUID(), options('b')));
    const bOutcome = b.then(() => 'gravou', (error: { code?: string }) => error.code ?? 'erro');
    // Espera a B ficar presa numa trava (da conta, com a correção; da linha, sem ela) antes de soltar a A.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted");
      if (waiting.rows[0].n > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    releaseA();
    await a;
    expect(await bOutcome).toBe('IMPORT_PREVIEW_STALE');
    const after = (await admin.query('SELECT opening_balance_cents::int AS cents, opening_date::text AS date FROM fin_bank_accounts WHERE id = $1', [accountId])).rows[0];
    expect(after).toEqual({ cents: 50_000, date: '2026-09-30' });
    expect(audits).toEqual(['a']);
  });
});
