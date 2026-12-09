import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';

/*
 * F3-FIX7a no Postgres real (banco descartável dz23_f3_fix7a, como dz23_app):
 *   1. (ALTO, LGPD) a exportação do titular só traz a linha de extrato ligada a ELE pelo documento ou pela
 *      conciliação (não desfeita) com título dele. Casamento só pelo nome (linha sem documento) NÃO entra na
 *      exportação — nem antes nem depois da anonimização;
 *   2. a anonimização só mascara linha casada só pelo nome quando não existe outra pessoa (nem outro titular já
 *      anonimizado, pelo registro de guarda) com o mesmo nome na empresa; com homônimo, a linha fica como está e a
 *      resposta do pedido registra quantas ficaram;
 *   3. dois homônimos, um anonimizado e o outro não: a exportação de um nunca traz a linha do outro;
 *   4. (001795) a função do financeiro recusa (PRIVACY_RETENTION_RECORD_MISSING) pessoa com financeiro sem o
 *      registro de guarda do pedido — antes devolvia contagens com o nome intacto.
 *   (Item 7, títulos a receber da exportação lidos do razão: privacy-finance.integration.test.ts.)
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const scopeA: FinanceScope = { tenantId, companyId: companyA };
const ANA1 = randomUUID();
const ANA2 = randomUUID();
const JOAO = randomUUID();
const CARLA = randomUUID();
const ANA1_CPF = '52998224725';
const ANA2_CPF = '11144477735';
const JOAO_CPF = '39053344705';
const CARLA_CPF = '86288366757';
const L_ANA1_DOC = randomUUID();
const L_ANA2_DOC = randomUUID();
const L_ANA_NAME = randomUUID();
const L_JOAO_NAME = randomUUID();
const CONTRACT = randomUUID();
const MANDATE = randomUUID();
const owner = 'usuario-fix7a';

describeWithDatabase('F3-FIX7a: extrato por homônimo fora da exportação e da máscara; guarda ausente recusa (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: PrivacySubjectsService<DatabaseTransaction>;
  let account = '';
  const events: AuditEvent[] = [];

  const context = (): PrivacyContext => ({
    scope: scopeA,
    actorId: owner,
    authorizeParty: () => undefined,
    audit: async (event) => {
      events.push(event);
    },
  });

  const party = (id: string, name: string, cpf: string) => admin.query(
    `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value)
     VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, 'cpf', $6)`,
    [id, tenantId, companyA, name, owner, cpf],
  );

  async function bankLine(id: string, line: { postedOn: string; amountCents: number; description: string; name: string | null; document: string | null }) {
    const importId = randomUUID();
    await admin.query(`INSERT INTO public.fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to, total_lines, new_lines, duplicate_lines, created_by)
      VALUES ($1, $2, $3, $4, 'ofx', 'extrato.ofx', $5, $6, $6, 1, 1, 0, $7)`,
    [importId, tenantId, companyA, account, randomUUID().replace(/-/gu, '').padEnd(64, '0'), line.postedOn, owner]);
    await admin.query(`INSERT INTO public.fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, counterparty_name, counterparty_document, fitid, dedupe_key, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [id, tenantId, companyA, account, importId, line.postedOn, line.amountCents, line.description, line.name, line.document, id, `fitid:${id}`, owner]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    service = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-10T12:00:00.000Z'));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-FIX7a', 'active')", [tenantId, `tenant-fix7a-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-FIX7a', 'active')",
      [companyA, tenantId, `company-fix7a-${companyA}`]);
    await database.withTenantScope(scopeA, (tx) => provisionFinanceDefaults(tx, scopeA));
    account = (await database.withTenantScope(scopeA, (tx) => new DrizzleFinanceSetupRepository().saveBankAccount(tx, scopeA,
      { name: 'Banco FIX7a', kind: 'corrente', openingDate: '2025-01-01' }, owner))).id;

    // Duas "Ana Souza" (homônimas, CPFs diferentes), um João sem homônimo e a Carla (com Pix Automático).
    await party(ANA1, 'Ana Souza', ANA1_CPF);
    await party(ANA2, 'Ana Souza', ANA2_CPF);
    await party(JOAO, 'João Pereira Lima', JOAO_CPF);
    await party(CARLA, 'Carla Mendes Rocha', CARLA_CPF);

    await bankLine(L_ANA1_DOC, { postedOn: '2025-03-10', amountCents: 10_000, description: 'PIX RECEBIDO', name: 'ANA SOUZA', document: '529.982.247-25' });
    await bankLine(L_ANA2_DOC, { postedOn: '2025-03-11', amountCents: 20_000, description: 'PIX RECEBIDO', name: 'ANA SOUZA', document: ANA2_CPF });
    // Só o nome, sem documento: pode ser de qualquer uma das duas.
    await bankLine(L_ANA_NAME, { postedOn: '2025-03-12', amountCents: 30_000, description: 'TED RECEBIDA', name: 'Ana Souza', document: null });
    // Só o nome, sem documento, de nome único na empresa.
    await bankLine(L_JOAO_NAME, { postedOn: '2025-03-13', amountCents: 40_000, description: 'TED RECEBIDA', name: 'JOAO PEREIRA LIMA', document: null });

    // Financeiro da Carla sem depender do razão: um Pix Automático (que falhou) num contrato encerrado.
    await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_day, start_date, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 1, $4, 'encerrado', 5, '2025-07-01', $5, $5, $5)`, [CONTRACT, tenantId, companyA, CARLA, owner]);
    await admin.query(`INSERT INTO public.fin_pix_mandates (id, tenant_id, company_id, contract_id, party_id, provider, simulated, frequency, start_date, idempotency_key, created_by)
      VALUES ($1, $2, $3, $4, $5, 'pix_bcb', true, 'mensal', '2025-07-01', $6, $7)`, [MANDATE, tenantId, companyA, CONTRACT, CARLA, `fix7a-mandato-${randomUUID()}`, owner]);
    await admin.query(`UPDATE public.fin_pix_mandates SET status = 'falhou', failure_code = 'PSP_FORA', failure_message = 'PSP fora do ar' WHERE id = $1`, [MANDATE]);
  }, 120_000);

  // F3-FIX8 (E): limpeza sem `catch` silencioso — erro de limpeza (FK, gatilho, linha que sobrou) falha o teste em vez de
  // ficar verde sujando o banco; a conexão fecha mesmo assim.
  afterAll(async () => {
    try {
      await cleanup();
    } finally {
      await database?.shutdown();
      await admin.end();
    }
  }, 120_000);

  async function cleanup(): Promise<void> {
    const ledgerTables = ['fin_pix_mandates'];
    await admin.query('BEGIN');
    try {
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of [...ledgerTables, 'fin_bank_transactions']) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of ['fin_bank_transactions', 'fin_statement_imports', ...ledgerTables]) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of [...ledgerTables, 'fin_bank_transactions']) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    // Tabela que pode não existir nesta altura das migrações: confere antes (nada de engolir erro).
    const exists = async (table: string) => (await admin.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${table}`])).rows[0].ok === true;
    // A trilha deste teste fica no array `events` (o contexto não grava audit_trail): nada a apagar lá.
    for (const table of ['privacy_retention_records', 'privacy_subject_requests', 'fin_reconciliation_rules', 'sales_contracts',
      'fin_dunning_dispatches', 'fin_party_dunning_prefs', 'fin_dunning_steps', 'fin_dunning_policies']) {
      if (await exists(table)) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_dre_lines', 'fin_dre_layouts']) {
      if (await exists(table)) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  const exportedLines = async (partyId: string) => (await service.exportPersonalData(context(), partyId)).finance.bankTransactions.map((item) => item.id).sort();
  const line = async (id: string) => (await admin.query('SELECT counterparty_name, counterparty_document FROM public.fin_bank_transactions WHERE id = $1', [id])).rows[0] as
    { counterparty_name: string | null; counterparty_document: string | null };
  const retainedLine = async (id: string) => (await admin.query(
    "SELECT party_id::text AS party_id FROM public.privacy_retention_records WHERE tenant_id = $1 AND source = 'fin_bank_transaction' AND source_id = $2", [tenantId, id])).rows;
  async function anonymize(partyId: string, requesterName: string) {
    const { request } = await service.open(context(), { requesterName, channel: 'email', type: 'anonimizacao', partyId });
    return service.anonymize(context(), partyId, { requestId: request.id, confirm: true });
  }

  it('exportação: só a linha ligada pelo documento; a linha só com o nome (homônimo ou não) não entra', async () => {
    expect(await exportedLines(ANA1)).toEqual([L_ANA1_DOC]);
    expect(await exportedLines(ANA2)).toEqual([L_ANA2_DOC]);
    // Nome único, mas só pelo nome: também não entra na exportação (pode ser de alguém fora do cadastro).
    expect(await exportedLines(JOAO)).toEqual([]);
    const text = JSON.stringify(await service.exportPersonalData(context(), ANA1));
    expect(text).not.toContain(L_ANA_NAME);
    expect(text).not.toContain(ANA2_CPF);
  });

  it('anonimizar a Ana 1: mascara a linha dela (documento) e NÃO a do nome com homônimo; registra quantas ficaram', async () => {
    events.length = 0;
    const result = await anonymize(ANA1, 'Ana Souza');
    const label = result.party.name;
    expect(label).toMatch(/^Titular anonimizado LGPD-\d{4}-\d{6}$/u);
    expect(await line(L_ANA1_DOC)).toEqual({ counterparty_name: label, counterparty_document: null });
    expect(await line(L_ANA_NAME)).toEqual({ counterparty_name: 'Ana Souza', counterparty_document: null });
    expect(await line(L_ANA2_DOC)).toEqual({ counterparty_name: 'ANA SOUZA', counterparty_document: ANA2_CPF });
    expect(await retainedLine(L_ANA_NAME)).toEqual([]);
    expect(result.cleared.finance.bankTransactions).toBe(1);
    expect(result.request.response).toMatch(/1 linha\(s\) de extrato só com o nome.*homônimo/u);
    expect(events.find((event) => event.action === 'privacy.subject.anonymize')?.after).toMatchObject({ ambiguousBankTransactions: 1 });
  });

  it('homônimos, uma anonimizada e a outra não: a exportação de uma nunca traz a linha da outra', async () => {
    expect(await exportedLines(ANA2)).toEqual([L_ANA2_DOC]);
    // A anonimizada continua vendo a linha dela (já mascarada, guardada com o documento).
    expect(await exportedLines(ANA1)).toEqual([L_ANA1_DOC]);
  });

  it('anonimizar a Ana 2 depois: a outra Ana (já anonimizada) continua sendo homônima pela guarda — a linha do nome fica', async () => {
    await anonymize(ANA2, 'Ana Souza');
    expect(await line(L_ANA_NAME)).toEqual({ counterparty_name: 'Ana Souza', counterparty_document: null });
    expect(await retainedLine(L_ANA_NAME)).toEqual([]);
    expect(await exportedLines(ANA2)).toEqual([L_ANA2_DOC]);
    expect(await exportedLines(ANA1)).toEqual([L_ANA1_DOC]);
  });

  it('nome único na empresa: a anonimização mascara a linha só com o nome, mas ela segue fora da exportação', async () => {
    const result = await anonymize(JOAO, 'João Pereira Lima');
    expect(await line(L_JOAO_NAME)).toEqual({ counterparty_name: result.party.name, counterparty_document: null });
    expect(await retainedLine(L_JOAO_NAME)).toEqual([{ party_id: JOAO }]);
    expect(await exportedLines(JOAO)).toEqual([]);
  });

  it('001795: pessoa com financeiro e sem registro de guarda do pedido → PRIVACY_RETENTION_RECORD_MISSING e nada muda', async () => {
    const { request } = await service.open(context(), { requesterName: 'Carla Mendes Rocha', channel: 'email', type: 'anonimizacao', partyId: CARLA });
    const label = `Titular anonimizado ${request.protocol}`;
    // Simula o serviço que anonimizou o cadastro e não gravou a guarda (o caminho que a função precisa recusar).
    await admin.query('UPDATE public.parties SET name = $2, anonymized_at = now(), document_kind = NULL, document_value = NULL WHERE id = $1', [CARLA, label]);
    const failure = await database.withTenantScope(scopeA, (tx) => tx.execute(
      sql`SELECT dz23_private.f3_anonymize_party_finance(${tenantId}, ${companyA}, ${CARLA}::uuid, ${request.protocol}) AS counts`,
    )).then(() => 'sem erro', (error: unknown) => errorText(error));
    expect(failure).toMatch(/PRIVACY_RETENTION_RECORD_MISSING/u);
    expect((await admin.query('SELECT retention_until FROM public.fin_pix_mandates WHERE id = $1', [MANDATE])).rows).toEqual([{ retention_until: null }]);
  });
});

function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    parts.push(String((current as { message?: unknown }).message ?? ''));
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(' | ');
}
