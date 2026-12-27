import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleFinanceSetupRepository, defaultBankAccountId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import {
  RETENTION_POLICIES,
  RETENTION_POLICY_VERSION,
  RETENTION_SOURCE_CLASS,
  retentionPolicy,
  retentionUntil,
} from '../api/src/privacy/retention/retention-policy.js';
import { postgresPrivacyPurgeRuntime, runPrivacyPurge } from '../api/src/privacy/retention/retention-purge.job.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { validEnv } from './helpers/env.js';
import { apiActor } from './helpers/finance-ledger-service-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { confirmPrivacyPurge } from './helpers/purge-confirmation.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { RetentionPolicyClass } from '../api/src/privacy/retention/retention-policy.js';
import type { PrivacyPurgeCounts } from '../api/src/privacy/retention/retention-purge.job.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';

/*
 * F3-GUARDA + F3-EXPURGO no Postgres real (banco descartável dz23_f3_guarda, como dz23_app; migrações até a 001800):
 *   - a tabela privacy_retention_policies e a função dz23_private.privacy_retention_until são IGUAIS ao catálogo e à
 *     conta do TypeScript (grade de datas, todas as classes, com e sem ligados e trava);
 *   - título com a última baixa em 2020 → 31/12/2025; título em aberto não expira (trava titulo_aberto);
 *     extrato conciliado segue o título;
 *   - a anonimização grava classe, versão e a BASE LEGAL DA CLASSE em privacy_retention_records; o banco recusa registro
 *     novo sem classe ou com a base legal errada;
 *   - expurgo SIMULAR não apaga nada e conta certo; REAL elimina só o vencido sem trava (registro de guarda e arquivo do
 *     extrato, o hash fica), é idempotente, respeita empresa e inquilino, grava trilha sem dado pessoal; razão e
 *     audit_trail intocados; processo (trava) segura até ser encerrado.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const scopeA: FinanceScope = { tenantId, companyId: randomUUID() };
const scopeB: FinanceScope = { tenantId, companyId: randomUUID() };
const owner = 'usuario-guarda';
const CPF = { maria: '52998224725', joao: '11144477735', pedro: '39053344705', clara: '12345678909' } as const;
const NAMES = /maria|joao|jo[aã]o|pedro|clara|souza|52998224725|11144477735|39053344705|12345678909/iu;
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments', 'fin_installments',
  'fin_allocations', 'fin_documents', 'fin_renegotiations', 'accounting_events'] as const;
const RECONCILIATION_TABLES = ['fin_reconciliation_undos', 'fin_reconciliation_items', 'fin_reconciliations'] as const;
const auditRequest = { id: 'req-f3-guarda', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

describeWithDatabase('F3-GUARDA: matriz por classe e expurgo ao fim da guarda (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let privacy: PrivacySubjectsService<DatabaseTransaction>;
  let auditService: AuditTrailService;
  const docs = { t1: '', t2: '', t3: '', t4: '', t5: '', open: '' };
  const imports = { i1: '', i2: '' };
  const lines = { l1: '', l2: '' };
  const parties = { maria: '', joao: '', pedro: '', clara: '', outra: '' };
  const requests: Record<string, string> = {};

  const run = <T>(scope: FinanceScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const asApp = async <T>(scope: FinanceScope, query: ReturnType<typeof sql>) => (await run(scope, (tx) => tx.execute(query))).rows as T[];
  const context = (scope: FinanceScope): PrivacyContext => ({ scope, actorId: owner, authorizeParty: () => undefined, audit: async () => undefined });
  const pgError = (promise: Promise<unknown>) => promise.then(() => 'GRAVOU', (error: unknown) => {
    let current = error as { message?: string; cause?: unknown };
    for (let depth = 0; depth < 4 && current?.cause; depth += 1) current = current.cause as { message?: string; cause?: unknown };
    return String(current?.message ?? error);
  });

  async function company(scope: FinanceScope, label: string): Promise<void> {
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')",
      [scope.companyId, scope.tenantId, `company-guarda-${scope.companyId}`, label]);
    await run(scope, async (tx) => {
      await provisionFinanceDefaults(tx, scope);
      // Os fatos são de 2019 em diante (guarda já vencida em 2026).
      await new DrizzleFinanceSetupRepository().saveBankAccount(tx, scope, { id: defaultBankAccountId(scope), openingDate: '2019-01-01' }, owner);
    });
  }

  async function party(scope: FinanceScope, name: string, cpf: string | null): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, $6, $7)`, [id, scope.tenantId, scope.companyId, name, owner, cpf ? 'cpf' : null, cpf]);
    return id;
  }

  async function title(scope: FinanceScope, partyId: string, dates: { competence: string; due: string; paidOn?: string }): Promise<{ documentId: string; settlementId: string | null }> {
    const view = await run(scope, (tx) => ledger.createDocument(tx, apiActor, scope, {
      direction: 'receber', partyId, description: 'Serviço prestado', competenceDate: dates.competence, origin: 'manual', ownerId: owner,
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 10_000 }], installments: { count: 1, firstDueDate: dates.due, every: 'mes' },
      fineBp: 0, interestMonthlyBp: 0, idempotencyKey: `guarda-titulo-${randomUUID()}`,
      ...(dates.paidOn ? { settleNow: { paidOn: dates.paidOn, bankAccountId: defaultBankAccountId(scope), method: 'pix' as const } } : {}),
    }));
    const settlement = (await admin.query('SELECT id::text AS id FROM public.fin_settlements WHERE installment_id = $1', [view.installments[0]!.id])).rows[0] as { id: string } | undefined;
    return { documentId: view.document.id, settlementId: settlement?.id ?? null };
  }

  async function bankLine(scope: FinanceScope, postedOn: string, counterparty: { name: string | null; document: string | null }): Promise<{ lineId: string; importId: string }> {
    const lineId = randomUUID();
    const importId = randomUUID();
    await admin.query(`INSERT INTO public.fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to, total_lines, new_lines, duplicate_lines, created_by)
      VALUES ($1, $2, $3, $4, 'ofx', 'extrato-cliente.ofx', $5, $6, $6, 1, 1, 0, $7)`,
    [importId, scope.tenantId, scope.companyId, defaultBankAccountId(scope), randomUUID().replace(/-/gu, '').padEnd(64, '0'), postedOn, owner]);
    await admin.query(`INSERT INTO public.fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, counterparty_name, counterparty_document, fitid, dedupe_key, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 10000, 'PIX RECEBIDO', $7, $8, $9, $10, $11)`,
    [lineId, scope.tenantId, scope.companyId, defaultBankAccountId(scope), importId, postedOn, counterparty.name, counterparty.document, lineId, `fitid:${lineId}`, owner]);
    return { lineId, importId };
  }

  /** Conciliação da linha com a baixa (gravada como dono, sem as guardas da conciliação: só o vínculo importa). */
  async function reconcile(scope: FinanceScope, bankTransactionId: string, settlementId: string): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of RECONCILIATION_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      const id = randomUUID();
      await admin.query(`INSERT INTO public.fin_reconciliations (id, tenant_id, company_id, bank_transaction_id, group_id, kind, created_by)
        VALUES ($1, $2, $3, $4, $5, 'baixa_existente', $6)`, [id, scope.tenantId, scope.companyId, bankTransactionId, randomUUID(), owner]);
      await admin.query('INSERT INTO public.fin_reconciliation_items (tenant_id, company_id, reconciliation_id, line, settlement_id) VALUES ($1, $2, $3, 1, $4)',
        [scope.tenantId, scope.companyId, id, settlementId]);
      for (const table of RECONCILIATION_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  async function anonymize(scope: FinanceScope, partyId: string, requesterName: string): Promise<string> {
    const { request } = await privacy.open(context(scope), { requesterName, channel: 'email', type: 'anonimizacao', partyId });
    await privacy.anonymize(context(scope), partyId, { requestId: request.id, confirm: true });
    return request.id;
  }

  const purge = (scope: FinanceScope, mode: 'simular' | 'real', company = scope.companyId) =>
    asApp<{ counts: PrivacyPurgeCounts }>(scope, sql`SELECT dz23_private.privacy_purge_expired(${scope.tenantId}, ${company}, ${mode}, 100) AS counts`)
      .then((rows) => rows[0]!.counts);
  const records = (scope: FinanceScope) => admin.query<{ id: string; source: string; source_id: string; policy_class: string | null; policy_version: number | null; legal_basis: string; retention_until: string }>(
    `SELECT id::text AS id, source, source_id, policy_class, policy_version, legal_basis, retention_until::text AS retention_until
       FROM public.privacy_retention_records WHERE tenant_id = $1 AND company_id = $2 ORDER BY retention_until, source, source_id`, [scope.tenantId, scope.companyId]).then((result) => result.rows);
  const ledgerFingerprint = () => admin.query<{ n: number; h: string }>(
    `SELECT count(*)::int AS n, md5(string_agg(e.id::text || e.amount_cents::text || e.entry_date::text || e.description, ',' ORDER BY e.id)) AS h
       FROM public.fin_ledger_entries e WHERE e.tenant_id = $1`, [tenantId]).then((result) => result.rows[0]!);
  const auditFingerprint = (until: 'all' | 'not-purge' = 'all') => admin.query<{ n: number; h: string | null }>(
    `SELECT count(*)::int AS n, md5(string_agg(a.id::text || a.action || a.summary, ',' ORDER BY a.id)) AS h
       FROM public.audit_trail a WHERE a.tenant_id = $1 ${until === 'not-purge' ? "AND a.action <> 'privacy.retention.purge'" : ''}`, [tenantId]).then((result) => result.rows[0]!);

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: (event, tx, actor) => auditService.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx) }));
    privacy = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-09T15:00:00.000Z'));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-GUARDA', 'active')", [tenantId, `tenant-guarda-${tenantId}`]);
    await company(scopeA, 'Empresa A F3-GUARDA');
    await company(scopeB, 'Empresa B F3-GUARDA');
    parties.maria = await party(scopeA, 'Maria Souza', CPF.maria);
    parties.joao = await party(scopeA, 'Joao Souza', CPF.joao);
    parties.pedro = await party(scopeA, 'Pedro Souza', CPF.pedro);
    parties.outra = await party(scopeA, 'Outra Empresa Ltda', null);
    parties.clara = await party(scopeB, 'Clara Souza', CPF.clara);

    // Maria: T1 com a última baixa em 2020 (vence 31/12/2025); T2 pago em 2023 (31/12/2028).
    const t1 = await title(scopeA, parties.maria, { competence: '2020-01-10', due: '2020-02-10', paidOn: '2020-03-15' });
    const t2 = await title(scopeA, parties.maria, { competence: '2023-01-10', due: '2023-02-10', paidOn: '2023-02-10' });
    docs.t1 = t1.documentId;
    docs.t2 = t2.documentId;
    // L1: extrato de 2020 com o CPF dela (sem conciliação). L2: extrato de 2020 sem nome nem documento, conciliado com a baixa do T2.
    ({ lineId: lines.l1, importId: imports.i1 } = await bankLine(scopeA, '2020-03-16', { name: 'MARIA SOUZA', document: CPF.maria }));
    ({ lineId: lines.l2, importId: imports.i2 } = await bankLine(scopeA, '2020-05-04', { name: null, document: null }));
    await reconcile(scopeA, lines.l2, t2.settlementId!);
    // João: título pago em 2019 (31/12/2024). Pedro: idem, estornado depois da anonimização (título volta a ficar aberto).
    docs.t3 = (await title(scopeA, parties.joao, { competence: '2019-05-01', due: '2019-05-10', paidOn: '2019-05-10' })).documentId;
    const t4 = await title(scopeA, parties.pedro, { competence: '2019-08-01', due: '2019-08-01', paidOn: '2019-08-01' });
    docs.t4 = t4.documentId;
    // Título em aberto (vencido em 2020, sem baixa) de outra pessoa.
    docs.open = (await title(scopeA, parties.outra, { competence: '2020-01-10', due: '2020-02-10' })).documentId;
    // Empresa B: Clara, título pago em 2019.
    docs.t5 = (await title(scopeB, parties.clara, { competence: '2019-03-01', due: '2019-03-10', paidOn: '2019-03-10' })).documentId;

    requests.maria = await anonymize(scopeA, parties.maria, 'Maria Souza');
    requests.joao = await anonymize(scopeA, parties.joao, 'Joao Souza');
    requests.pedro = await anonymize(scopeA, parties.pedro, 'Pedro Souza');
    requests.clara = await anonymize(scopeB, parties.clara, 'Clara Souza');
    await run(scopeA, (tx) => ledger.reverseSettlement(tx, apiActor, scopeA, { settlementId: t4.settlementId!, reason: 'Estorno pedido pelo banco', idempotencyKey: `guarda-estorno-${randomUUID()}` }));
    // Processo judicial ligado ao João (trava): o prazo não corre.
    await run(scopeA, (tx) => tx.execute(sql`INSERT INTO public.privacy_legal_holds (tenant_id, company_id, party_id, reason, reference, created_by, updated_by)
      VALUES (${tenantId}, ${scopeA.companyId}, ${parties.joao}::uuid, 'processo_judicial', 'Processo 0001234-56.2026', ${owner}, ${owner})`));
  }, 180_000);

  afterAll(async () => {
    try {
      await confirmPrivacyPurge(admin, false);
      await cleanup();
    } finally {
      await database?.shutdown();
      await admin.end();
    }
  }, 120_000);

  /** Limpa como dono (só-inserção recusam DELETE até do dono: os gatilhos saem só dentro desta transação). */
  async function cleanup(): Promise<void> {
    const guarded = [...LEDGER_TABLES, ...RECONCILIATION_TABLES, 'fin_bank_transactions', 'privacy_purge_events', 'privacy_purge_runs', 'privacy_legal_holds'];
    await admin.query('BEGIN');
    try {
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of guarded) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of ['privacy_purge_events', 'privacy_purge_runs', 'privacy_legal_holds', ...RECONCILIATION_TABLES, 'fin_bank_transactions', 'fin_statement_imports', ...LEDGER_TABLES]) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      }
      for (const table of guarded) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    for (const table of ['privacy_retention_records', 'privacy_subject_requests', 'parties', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM public.fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM public.fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    for (const table of ['fin_dre_lines', 'fin_dre_layouts', 'fin_dunning_steps', 'fin_dunning_policies']) {
      if ((await admin.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${table}`])).rows[0].ok) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]);
  }

  /* --------------------------------------------- política --------------------------------------------- */

  it('a tabela da política (todas as versões) é igual ao catálogo do TypeScript; o mapa fonte → classe também', async () => {
    const rows = await asApp<Record<string, unknown>>(scopeA, sql`
      SELECT policy_class, class_number, version, title, reference_fact, rule, amount, follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar,
             validated_by, validated_at
        FROM public.privacy_retention_policies ORDER BY class_number, version`);
    expect(rows).toEqual(RETENTION_POLICIES.map((policy) => ({
      policy_class: policy.policyClass, class_number: policy.classNumber, version: policy.version, title: policy.title, reference_fact: policy.referenceFact,
      rule: policy.rule, amount: policy.amount, follows_linked: policy.followsLinked, extended_hold: policy.extendedHold, legal_basis: policy.legalBasis,
      after_period: policy.afterPeriod, value_origin: policy.valueOrigin, a_validar: policy.aValidar, validated_by: null, validated_at: null,
    })));
    expect(Math.max(...rows.map((row) => Number(row.version)))).toBe(RETENTION_POLICY_VERSION);
    const sources = await asApp<{ source: string; cls: string }>(scopeA, sql`
      SELECT s AS source, dz23_private.privacy_retention_source_class(s) AS cls FROM pg_catalog.unnest(${`{${Object.keys(RETENTION_SOURCE_CLASS).join(',')}}`}::text[]) AS s`);
    expect(Object.fromEntries(sources.map((row) => [row.source, row.cls]))).toEqual(RETENTION_SOURCE_CLASS);
    // Só-inserção por versão: o app não muda nem apaga; nem o dono muda a linha.
    expect(await pgError(run(scopeA, (tx) => tx.execute(sql`UPDATE public.privacy_retention_policies SET amount = 1 WHERE policy_class = 'titulo'`)))).toMatch(/permission denied/u);
    await admin.query('BEGIN');
    try {
      await expect(admin.query("UPDATE public.privacy_retention_policies SET amount = 1 WHERE policy_class = 'titulo'")).rejects.toThrow(/DZ23_AUDIT_APPEND_ONLY/u);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('TS e SQL dão a mesma data: grade de datas × todas as classes, com ligados e com trava', async () => {
    const facts = ['2019-12-31', '2020-01-01', '2020-02-29', '2020-03-15', '2024-09-01', '2026-08-31', '2027-08-31', '2026-12-31'];
    const linkedCases: Array<Array<string | null> | undefined> = [undefined, ['2027-12-31'], ['2021-06-30', '2030-12-31'], ['2028-12-31', null]];
    const cases: Array<{ cls: RetentionPolicyClass; fact: string; linked: Array<string | null> | undefined; held: boolean }> = [];
    for (const policy of RETENTION_POLICIES) {
      for (const fact of facts) {
        for (const linked of linkedCases) {
          for (const held of [false, true]) cases.push({ cls: policy.policyClass, fact, linked, held });
        }
      }
    }
    const literal = (values: Array<string | null> | undefined) => (values === undefined ? null : `{${values.map((value) => value ?? 'NULL').join(',')}}`);
    const rows = await asApp<{ i: number; until: string | null }>(scopeA, sql`
      SELECT c.i, dz23_private.privacy_retention_until(c.cls, c.fact::date, c.linked::date[], c.held)::text AS until
        FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(cases.map((item, i) => ({ i, cls: item.cls, fact: item.fact, linked: literal(item.linked), held: item.held })))}::jsonb)
          AS c(i integer, cls text, fact text, linked text, held boolean)
       ORDER BY c.i`);
    expect(rows).toHaveLength(cases.length);
    const differences = cases.map((item, i) => {
      const expected = retentionUntil(item.cls, { factDate: item.fact, ...(item.linked ? { linkedUntil: item.linked } : {}), ...(item.held ? { holds: ['processo' as const] } : {}) }).until;
      return rows[i]!.until === expected ? null : { ...item, sql: rows[i]!.until, ts: expected };
    }).filter(Boolean);
    expect(differences).toEqual([]);
    // Classe desconhecida e data fora da faixa: o banco recusa, como o TypeScript.
    expect(await pgError(asApp(scopeA, sql`SELECT dz23_private.privacy_retention_until('inexistente', DATE '2026-01-01')`))).toMatch(/PRIVACY_RETENTION_CLASS_UNKNOWN/u);
    expect(await pgError(asApp(scopeA, sql`SELECT dz23_private.privacy_retention_until('titulo', NULL::date)`))).toMatch(/PRIVACY_RETENTION_DATE_INVALID/u);
  });

  it('título com a última baixa em 2020 → 31/12/2025; título em aberto não expira; o fato é o mesmo no TS e no SQL', async () => {
    const [row] = await asApp<{ fact: string; until: string | null; holds: string[] }>(scopeA, sql`
      SELECT dz23_private.privacy_document_fact_date(${tenantId}, ${scopeA.companyId}, ${docs.t1}::uuid)::text AS fact,
             dz23_private.privacy_document_retention(${tenantId}, ${scopeA.companyId}, ${docs.t1}::uuid)::text AS until,
             dz23_private.privacy_document_holds(${tenantId}, ${scopeA.companyId}, ${docs.t1}::uuid) AS holds`);
    expect(row).toEqual({ fact: '2020-03-15', until: '2025-12-31', holds: [] });
    expect(retentionUntil('titulo', { factDate: row!.fact }).until).toBe(row!.until);
    const [open] = await asApp<{ until: string | null; holds: string[] }>(scopeA, sql`
      SELECT dz23_private.privacy_document_retention(${tenantId}, ${scopeA.companyId}, ${docs.open}::uuid)::text AS until,
             dz23_private.privacy_document_holds(${tenantId}, ${scopeA.companyId}, ${docs.open}::uuid) AS holds`);
    expect(open).toEqual({ until: null, holds: ['titulo_aberto'] });
    expect(retentionUntil('titulo', { factDate: '2020-02-10', holds: ['titulo_aberto'] }).until).toBeNull();
    // O estornado depois da anonimização voltou a ficar aberto: trava (e o fato andou para o dia do estorno).
    const [reopened] = await asApp<{ holds: string[] }>(scopeA, sql`SELECT dz23_private.privacy_document_holds(${tenantId}, ${scopeA.companyId}, ${docs.t4}::uuid) AS holds`);
    expect(reopened!.holds).toEqual(['titulo_aberto']);
  });

  it('anonimização: classe, versão e a base legal da classe em cada registro; extrato conciliado segue o título', async () => {
    const rows = (await records(scopeA)).filter((row) => [docs.t1, docs.t2, lines.l1, lines.l2].includes(row.source_id));
    expect(rows.map((row) => [row.source, row.source_id, row.policy_class, row.policy_version, row.retention_until])).toEqual([
      ['fin_bank_transaction', lines.l1, 'extrato', 1, '2025-12-31'],
      ['fin_document', docs.t1, 'titulo', 1, '2025-12-31'],
      // L2 é de 2020, mas conciliada com a baixa do T2 (2023): segue o título.
      ['fin_bank_transaction', lines.l2, 'extrato', 1, '2028-12-31'],
      ['fin_document', docs.t2, 'titulo', 1, '2028-12-31'],
    ]);
    for (const row of rows) expect(row.legal_basis, row.source).toBe(retentionPolicy(row.policy_class as RetentionPolicyClass).legalBasis);
    expect(rows.every((row) => !/5 anos/u.test(row.legal_basis))).toBe(true);
    // O pedido fechado cita a matriz (base geral do art. 16, I).
    const [request] = await asApp<{ legal_basis: string }>(scopeA, sql`SELECT legal_basis FROM public.privacy_subject_requests WHERE id = ${requests.maria}::uuid`);
    expect(request!.legal_basis).toMatch(/classe documental/u);
  });

  it('o banco recusa registro de guarda novo sem classe, com classe que não é a da fonte ou com a base legal errada', async () => {
    const insert = (cls: string | null, basis: string | null) => run(scopeA, (tx) => tx.execute(sql`
      INSERT INTO public.privacy_retention_records (tenant_id, company_id, request_id, party_id, source, source_id, retained_name, retention_until, legal_basis,
        policy_class, policy_version, created_by, updated_by)
      VALUES (${tenantId}, ${scopeA.companyId}, ${requests.maria}::uuid, ${parties.maria}::uuid, 'fin_document', ${randomUUID()}, 'Teste', DATE '2030-12-31', ${basis},
        ${cls}, ${cls === null ? null : 1}, ${owner}, ${owner})`));
    expect(await pgError(insert(null, 'qualquer'))).toMatch(/PRIVACY_RETENTION_POLICY_REQUIRED/u);
    expect(await pgError(insert('extrato', retentionPolicy('extrato').legalBasis))).toMatch(/PRIVACY_RETENTION_POLICY_CLASS_MISMATCH/u);
    expect(await pgError(insert('titulo', 'LGPD art. 16, I — guarda fiscal e contábil, 5 anos'))).toMatch(/PRIVACY_RETENTION_LEGAL_BASIS_MISMATCH/u);
  });

  /* --------------------------------------------- expurgo --------------------------------------------- */

  it('SIMULAR: conta o que eliminaria e não apaga nada', async () => {
    const before = { records: await records(scopeA), ledger: await ledgerFingerprint(), audit: await auditFingerprint() };
    const counts = await purge(scopeA, 'simular');
    expect(counts).toMatchObject({
      mode: 'simular', policyVersion: RETENTION_POLICY_VERSION, remaining: 0,
      // T1 e L1 venceram; João (processo) e Pedro (título reaberto) estão travados.
      retentionRecords: { expired: 2, held: 2, postponed: 0, eliminated: 0 },
      // I1 venceu; I2 (linha conciliada com o T2) segue o título: adiado.
      statementFiles: { expired: 1, held: 0, postponed: 1, eliminated: 0 },
      providerNotices: { pastPolicy: 0, bodyStored: false, eliminated: 0 },
    });
    const [ledgerPast] = (await admin.query("SELECT count(*)::int AS n FROM public.fin_ledger_entries WHERE tenant_id = $1 AND company_id = $2 AND entry_date < DATE '2021-01-01'",
      [tenantId, scopeA.companyId])).rows as Array<{ n: number }>;
    expect(counts.ledgerPendingDecision).toBe(ledgerPast!.n);
    expect(counts.ledgerPendingDecision).toBeGreaterThan(0);
    expect(await records(scopeA)).toEqual(before.records);
    expect((await admin.query('SELECT file_name FROM public.fin_statement_imports WHERE id = $1', [imports.i1])).rows[0]).toEqual({ file_name: 'extrato-cliente.ofx' });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.privacy_purge_events WHERE tenant_id = $1', [tenantId])).rows[0]).toEqual({ n: 0 });
    // A simulação fica registrada (contagens, sem dado pessoal).
    const runs = (await admin.query('SELECT mode, counts FROM public.privacy_purge_runs WHERE tenant_id = $1 AND company_id = $2', [tenantId, scopeA.companyId])).rows;
    expect(runs).toHaveLength(1);
    expect(runs[0].mode).toBe('simular');
    expect(JSON.stringify(runs)).not.toMatch(NAMES);
    expect(await ledgerFingerprint()).toEqual(before.ledger);
    expect(await auditFingerprint()).toEqual(before.audit);
  });

  it('escopo: só a empresa da transação; modo e lote inválidos recusados', async () => {
    expect(await pgError(purge(scopeA, 'real', scopeB.companyId))).toMatch(/PRIVACY_PURGE_SCOPE_MISMATCH/u);
    expect(await pgError(asApp(scopeA, sql`SELECT dz23_private.privacy_purge_expired(${tenantId}, ${scopeA.companyId}, 'apagar', 100)`))).toMatch(/PRIVACY_PURGE_MODE_INVALID/u);
    expect(await pgError(asApp(scopeA, sql`SELECT dz23_private.privacy_purge_expired(${tenantId}, ${scopeA.companyId}, 'real', 0)`))).toMatch(/PRIVACY_PURGE_LIMIT_INVALID/u);
    // O app não apaga a guarda nem os eventos do expurgo por conta própria.
    expect(await pgError(run(scopeA, (tx) => tx.execute(sql`DELETE FROM public.privacy_retention_records WHERE party_id = ${parties.maria}::uuid`)))).toMatch(/permission denied/u);
    expect(await pgError(run(scopeA, (tx) => tx.execute(sql`DELETE FROM public.privacy_purge_runs`)))).toMatch(/permission denied/u);
  });

  it('REAL: elimina só o vencido sem trava, mantém o hash do arquivo, grava trilha sem dado pessoal; razão e audit_trail intocados', async () => {
    const ledgerBefore = await ledgerFingerprint();
    const auditBefore = await auditFingerprint();
    const hashBefore = (await admin.query('SELECT file_sha256 FROM public.fin_statement_imports WHERE id = $1', [imports.i1])).rows[0];
    const recordsB = await records(scopeB);
    // A confirmação guardada no banco é de quem administra; sem ela, nada sai.
    expect(await pgError(purge(scopeA, 'real'))).toMatch(/PRIVACY_PURGE_NOT_CONFIRMED/u);
    await confirmPrivacyPurge(admin, true);
    const runtime = postgresPrivacyPurgeRuntime(database, (scope, event, tx) => auditService.recordInTransaction(auditRequest, { ...event, scope, actorId: 'sistema:lgpd-expurgo' }, tx as DatabaseTransaction));
    const report = await runPrivacyPurge(runtime, scopeA, 'real', async () => undefined, { limit: 1 });
    expect(report).toMatchObject({ mode: 'real', eliminated: 3, remaining: 0 });
    expect(report.batches).toBeGreaterThanOrEqual(2);

    const left = (await records(scopeA)).map((row) => row.source_id);
    expect(left).not.toContain(docs.t1);
    expect(left).not.toContain(lines.l1);
    expect(left).toEqual(expect.arrayContaining([docs.t2, lines.l2, docs.t3, docs.t4]));
    expect((await admin.query('SELECT file_name, file_sha256 FROM public.fin_statement_imports WHERE id = $1', [imports.i1])).rows[0])
      .toEqual({ file_name: 'arquivo original eliminado ao fim da guarda (LGPD)', file_sha256: hashBefore.file_sha256 });
    expect((await admin.query('SELECT file_name FROM public.fin_statement_imports WHERE id = $1', [imports.i2])).rows[0]).toEqual({ file_name: 'extrato-cliente.ofx' });

    // Trilha da eliminação: por empresa, sem o dado eliminado.
    const events = (await admin.query(`SELECT company_id, policy_class, source, action, retention_until::text AS until FROM public.privacy_purge_events
      WHERE tenant_id = $1 ORDER BY action, source, until, policy_class`, [tenantId])).rows;
    expect(events).toEqual([
      { company_id: scopeA.companyId, policy_class: 'extrato', source: 'fin_statement_import', action: 'arquivo_eliminado', until: '2025-12-31' },
      { company_id: scopeA.companyId, policy_class: 'extrato', source: 'privacy_retention_record', action: 'eliminado', until: '2025-12-31' },
      { company_id: scopeA.companyId, policy_class: 'titulo', source: 'privacy_retention_record', action: 'eliminado', until: '2025-12-31' },
    ]);
    const allEvents = (await admin.query('SELECT * FROM public.privacy_purge_events WHERE tenant_id = $1', [tenantId])).rows;
    expect(JSON.stringify(allEvents)).not.toMatch(NAMES);
    const audit = (await admin.query("SELECT company_id, actor_kind, summary, changes FROM public.audit_trail WHERE tenant_id = $1 AND action = 'privacy.retention.purge'", [tenantId])).rows;
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect(audit.every((row) => row.company_id === scopeA.companyId && row.actor_kind === 'system')).toBe(true);
    expect(JSON.stringify(audit)).not.toMatch(NAMES);

    // Razão intocado; a trilha antiga intocada (só entrou o evento do expurgo).
    expect(await ledgerFingerprint()).toEqual(ledgerBefore);
    expect(await auditFingerprint('not-purge')).toEqual(auditBefore);
    // Empresa B intocada.
    expect(await records(scopeB)).toEqual(recordsB);
  });

  it('REAL de novo: idempotente (nada a eliminar, nenhuma trilha nova); B só é eliminada na rodada de B', async () => {
    const eventsBefore = (await admin.query('SELECT count(*)::int AS n FROM public.privacy_purge_events WHERE tenant_id = $1', [tenantId])).rows[0];
    const auditBefore = await auditFingerprint();
    const again = await purge(scopeA, 'real');
    expect(again).toMatchObject({ retentionRecords: { expired: 0, held: 2, eliminated: 0 }, statementFiles: { expired: 0, eliminated: 0 }, remaining: 0 });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.privacy_purge_events WHERE tenant_id = $1', [tenantId])).rows[0]).toEqual(eventsBefore);
    expect(await auditFingerprint()).toEqual(auditBefore);
    const simulatedB = await purge(scopeB, 'simular');
    expect(simulatedB.retentionRecords).toMatchObject({ expired: 1, eliminated: 0 });
    const realB = await purge(scopeB, 'real');
    expect(realB.retentionRecords).toMatchObject({ expired: 1, eliminated: 1 });
    expect(await records(scopeB)).toEqual([]);
  });

  it('processo encerrado libera: a próxima rodada elimina a guarda do João; a do Pedro (título reaberto) continua', async () => {
    await run(scopeA, (tx) => tx.execute(sql`UPDATE public.privacy_legal_holds SET released_at = now(), released_by = ${owner}, updated_by = ${owner}
      WHERE party_id = ${parties.joao}::uuid AND released_at IS NULL`));
    // Encerrada é final.
    expect(await pgError(run(scopeA, (tx) => tx.execute(sql`UPDATE public.privacy_legal_holds SET released_at = NULL, released_by = NULL WHERE party_id = ${parties.joao}::uuid`))))
      .toMatch(/PRIVACY_LEGAL_HOLD_IMMUTABLE/u);
    const counts = await purge(scopeA, 'real');
    expect(counts.retentionRecords).toMatchObject({ expired: 1, held: 1, eliminated: 1 });
    const left = (await records(scopeA)).map((row) => row.source_id);
    expect(left).not.toContain(docs.t3);
    expect(left).toContain(docs.t4);
  });
});
