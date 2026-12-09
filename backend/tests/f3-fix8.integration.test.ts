import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PostgresAccountingEventRepository, accountingEventId, buildAccountingEvent, openingBalanceFactId } from '../api/src/accounting-events/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleFinanceSetupRepository, defaultBankAccountId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresBankAccountLedgerProbe } from '../api/src/finance/setup/setup.service.js';
import { bankBalancesImportWriter } from '../api/src/imports/targets/bank-opening-balances.target.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { validEnv } from './helpers/env.js';
import { apiActor } from './helpers/finance-ledger-service-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AccountingEvent, AccountingEventPayload } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { BankBalanceRecord } from '../api/src/imports/targets/bank-opening-balances.target.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';

/*
 * F3-FIX8 no Postgres real (banco descartável dz23_f3_fix8, como dz23_app; migrações até a 20261203001797):
 *   A. o gatilho do evento contábil recusa payload adulterado que o TypeScript nunca monta (inserido direto, com o
 *      SHA-256 certo): chave fora do contrato em source/audit/correlation/ruleVersion, linha sem papel ou com papel
 *      fora do catálogo, valor não inteiro e estorno apontando evento de outro tipo;
 *   C. importação de saldo inicial: o evento opening_balance_set na MESMA transação (importar e desfazer; falha da
 *      trilha desfaz saldo e evento juntos);
 *   E. LGPD (001797): registro de guarda sem nome nem documento NÃO recusa pessoa sem financeiro; o documento guardado
 *      em QUALQUER registro do pedido (não só o primeiro) mascara o título; linha de extrato ligada pela CONCILIAÇÃO
 *      (sem documento nem nome dela) entra na exportação do titular — e sai quando a conciliação é desfeita.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const owner = 'usuario-fix8';
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments', 'fin_installments',
  'fin_allocations', 'fin_documents', 'fin_renegotiations', 'accounting_events'] as const;
const RECONCILIATION_TABLES = ['fin_reconciliation_undos', 'fin_reconciliation_items', 'fin_reconciliations'] as const;

describeWithDatabase('F3-FIX8: evento contábil endurecido, saldo inicial importado com evento e LGPD (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let privacy: PrivacySubjectsService<DatabaseTransaction>;
  const repository = new PostgresAccountingEventRepository();

  const run = <T>(scope: FinanceScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const context = (scope: FinanceScope): PrivacyContext => ({ scope, actorId: owner, authorizeParty: () => undefined, audit: async () => undefined });

  async function company(): Promise<FinanceScope> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-FIX8', 'active')",
      [scope.companyId, scope.tenantId, `company-fix8-${scope.companyId}`]);
    await run(scope, async (tx) => {
      await provisionFinanceDefaults(tx, scope);
      // A conta padrão abre em 2025 (os fatos de teste são de 2025 em diante).
      await new DrizzleFinanceSetupRepository().saveBankAccount(tx, scope, { id: defaultBankAccountId(scope), openingDate: '2025-01-01' }, owner);
    });
    return scope;
  }

  const party = async (scope: FinanceScope, name: string, cpf: string | null) => {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, $6, $7)`, [id, scope.tenantId, scope.companyId, name, owner, cpf ? 'cpf' : null, cpf]);
    return id;
  };

  /** Título a receber pago na hora (sem pendência, para a anonimização passar). */
  async function paidTitle(scope: FinanceScope, partyId: string, description: string) {
    const view = await run(scope, (tx) => ledger.createDocument(tx, apiActor, scope, {
      direction: 'receber', partyId, description, competenceDate: '2025-06-01', origin: 'manual', ownerId: owner,
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 30_000 }], installments: { count: 1, firstDueDate: '2025-06-10', every: 'mes' },
      fineBp: 0, interestMonthlyBp: 0, idempotencyKey: `fix8-titulo-${randomUUID()}`,
      settleNow: { paidOn: '2025-06-10', bankAccountId: defaultBankAccountId(scope), method: 'pix' as const },
    }));
    const settlement = (await admin.query('SELECT id::text AS id FROM public.fin_settlements WHERE installment_id = $1', [view.installments[0]!.id])).rows[0] as { id: string };
    return { documentId: view.document.id, settlementId: settlement.id };
  }

  async function bankLine(scope: FinanceScope, line: { name: string | null; document: string | null; description: string }) {
    const id = randomUUID();
    const importId = randomUUID();
    await admin.query(`INSERT INTO public.fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to, total_lines, new_lines, duplicate_lines, created_by)
      VALUES ($1, $2, $3, $4, 'ofx', 'extrato.ofx', $5, '2025-06-10', '2025-06-10', 1, 1, 0, $6)`,
    [importId, scope.tenantId, scope.companyId, defaultBankAccountId(scope), randomUUID().replace(/-/gu, '').padEnd(64, '0'), owner]);
    await admin.query(`INSERT INTO public.fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, counterparty_name, counterparty_document, fitid, dedupe_key, created_by)
      VALUES ($1, $2, $3, $4, $5, '2025-06-10', 30000, $6, $7, $8, $9, $10, $11)`,
    [id, scope.tenantId, scope.companyId, defaultBankAccountId(scope), importId, line.description, line.name, line.document, id, `fitid:${id}`, owner]);
    return id;
  }

  /** Conciliação da linha com a baixa (gravada como dono, sem as guardas da conciliação: só o vínculo importa aqui). */
  async function reconcile(scope: FinanceScope, bankTransactionId: string, settlementId: string): Promise<string> {
    const id = randomUUID();
    await admin.query('BEGIN');
    try {
      for (const table of RECONCILIATION_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(`INSERT INTO public.fin_reconciliations (id, tenant_id, company_id, bank_transaction_id, group_id, kind, created_by)
        VALUES ($1, $2, $3, $4, $5, 'baixa_existente', $6)`, [id, scope.tenantId, scope.companyId, bankTransactionId, randomUUID(), owner]);
      await admin.query(`INSERT INTO public.fin_reconciliation_items (tenant_id, company_id, reconciliation_id, line, settlement_id) VALUES ($1, $2, $3, 1, $4)`,
        [scope.tenantId, scope.companyId, id, settlementId]);
      for (const table of RECONCILIATION_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    return id;
  }

  /** Pessoa anonimizada pelo protocolo do pedido aberto (o cadastro), como o serviço faz antes de chamar a função do financeiro. */
  async function anonymizedWithOpenRequest(scope: FinanceScope, partyId: string, requesterName: string) {
    const { request } = await privacy.open(context(scope), { requesterName, channel: 'email', type: 'anonimizacao', partyId });
    const label = `Titular anonimizado ${request.protocol}`;
    await admin.query('UPDATE public.parties SET name = $2, anonymized_at = now(), document_kind = NULL, document_value = NULL WHERE id = $1', [partyId, label]);
    return { request, label };
  }

  // F3-GUARDA (001800): registro de guarda novo diz a classe e a versão; a base legal vem da classe (o gatilho preenche).
  const retention = (scope: FinanceScope, record: { requestId: string; partyId: string; source: string; sourceId: string; name: string; cpf: string | null }) => admin.query(
    `INSERT INTO public.privacy_retention_records (tenant_id, company_id, request_id, party_id, source, source_id, retained_name, retained_document_kind, retained_document_value,
       retention_until, legal_basis, policy_class, policy_version, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '2030-12-31', NULL, dz23_private.privacy_retention_source_class($5), 1, $10, $10)`,
    [scope.tenantId, scope.companyId, record.requestId, record.partyId, record.source, record.sourceId, record.name, record.cpf ? 'cpf' : null, record.cpf, owner]);

  const anonymizeFinance = (scope: FinanceScope, partyId: string, protocol: string) => run(scope, (tx) => tx.execute(
    sql`SELECT dz23_private.f3_anonymize_party_finance(${scope.tenantId}, ${scope.companyId}, ${partyId}::uuid, ${protocol}) AS counts`));

  /** Insere o payload DIRETO (como o app, pelo RLS), com o SHA-256 do texto canônico calculado pelo próprio banco. */
  const insertRaw = (scope: FinanceScope, payload: Record<string, unknown>) => run(scope, (tx) => tx.execute(sql`
    INSERT INTO public.accounting_events (id, tenant_id, company_id, event_type, type_version, schema_version, occurred_on, competence, timezone, source_domain, source_entity,
                                          source_entity_id, source_event_id, direction, currency, total_cents, payload, payload_sha256, reversal_of, correlation_id,
                                          causation_id, actor_id, actor_kind, created_by)
    SELECT (p ->> 'id')::uuid, p ->> 'tenantId', p ->> 'companyId', p ->> 'type', (p ->> 'typeVersion')::integer, (p ->> 'schemaVersion')::integer, (p ->> 'occurredOn')::date,
           p ->> 'competence', p ->> 'timezone', p -> 'source' ->> 'domain', p -> 'source' ->> 'entity', p -> 'source' ->> 'entityId', p -> 'source' ->> 'eventId',
           p ->> 'direction', p ->> 'currency', (p ->> 'totalCents')::bigint, p, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p::text, 'UTF8')), 'hex'),
           (p ->> 'reversalOf')::uuid, p -> 'correlation' ->> 'correlationId', p -> 'correlation' ->> 'causationId', p -> 'audit' ->> 'actorId', p -> 'audit' ->> 'actorKind',
           p -> 'audit' ->> 'actorId'
      FROM (SELECT ${JSON.stringify(payload)}::jsonb AS p) AS x`));

  const outcome = (promise: Promise<unknown>) => promise.then(() => 'GRAVOU', (error: unknown) => errorText(error));

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    privacy = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-10T12:00:00.000Z'));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-FIX8', 'active')", [tenantId, `tenant-fix8-${tenantId}`]);
  }, 120_000);

  afterAll(async () => {
    try {
      await cleanup();
    } finally {
      await database?.shutdown();
      await admin.end();
    }
  }, 120_000);

  /** Limpa como dono (as só-inserção recusam DELETE até do dono: os gatilhos saem só dentro desta transação). Erro de limpeza falha o teste. */
  async function cleanup(): Promise<void> {
    const guarded = [...LEDGER_TABLES, ...RECONCILIATION_TABLES, 'fin_bank_transactions'];
    await admin.query('BEGIN');
    try {
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of guarded) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of [...RECONCILIATION_TABLES, 'fin_bank_transactions', 'fin_statement_imports', ...LEDGER_TABLES]) {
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
    for (const table of ['fin_dre_lines', 'fin_dre_layouts']) {
      if ((await admin.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${table}`])).rows[0].ok) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]);
  }

  /* ------------------------------------------------- A ------------------------------------------------- */

  it('A. gatilho recusa payload adulterado (chave fora do contrato, papel nulo/fora do catálogo, valor não inteiro); o íntegro passa', async () => {
    const scope = await company();
    const base = (): AccountingEventPayload => {
      const fact = randomUUID();
      return buildAccountingEvent(scope, { type: 'finance.bank_account.opening_balance_set', occurredOn: '2027-01-01', competence: '2027-01',
        source: { domain: 'finance', entity: 'fin_bank_accounts', entityId: defaultBankAccountId(scope), eventId: fact },
        lines: [{ role: 'saldo_inicial', amountCents: 1_000, basis: null, categoryId: null, costCenterId: null, bankAccountId: defaultBankAccountId(scope), ledgerEntryId: null }],
        actor: { actorId: owner, actorKind: 'user' }, auditAction: 'teste.fix8' });
    };
    // Payload solto (JSON qualquer): o adulterado foge do tipo de propósito.
    type Loose = { source: Record<string, unknown>; audit: Record<string, unknown>; correlation: Record<string, unknown>; ruleVersion: unknown;
      lines: Array<Record<string, unknown>> } & Record<string, unknown>;
    const tampered = (change: (payload: Loose) => void) => {
      const payload = structuredClone(base()) as unknown as Loose;
      change(payload);
      return payload as Record<string, unknown>;
    };
    // O íntegro (montado pelo TypeScript) passa pelo mesmo caminho direto.
    expect(await outcome(insertRaw(scope, base() as unknown as Record<string, unknown>))).toBe('GRAVOU');

    const cases: Array<[string, Record<string, unknown>]> = [
      ['source com nome', tampered((p) => { p.source.name = 'Maria da Silva'; })],
      ['audit com e-mail', tampered((p) => { p.audit.email = 'maria@exemplo.test'; })],
      ['correlation com documento', tampered((p) => { p.correlation.document = '52998224725'; })],
      ['ruleVersion com campo livre', tampered((p) => { p.ruleVersion = { ...(p.ruleVersion as object), note: 'texto livre' }; })],
      ['ruleVersion que não é objeto', tampered((p) => { p.ruleVersion = 'half-away-v1'; })],
      ['linha sem papel (null)', tampered((p) => { p.lines[0].role = null; })],
      ['linha com papel fora do catálogo', tampered((p) => { p.lines[0].role = 'conta_contabil_1_1_01'; })],
      ['valor não inteiro (soma inteira)', tampered((p) => {
        p.lines = [{ ...p.lines[0], amountCents: 1.5 }, { ...p.lines[0], amountCents: 998.5 }];
      })],
      ['valor em texto', tampered((p) => { p.lines[0].amountCents = '1000'; })],
    ];
    const results = Object.fromEntries(await Promise.all(cases.map(async ([label, payload]) => [label, await outcome(insertRaw(scope, payload))] as const)));
    // Um só expect com o mapa inteiro: o relatório mostra cada caso (no HEAD sem a 001797, todos 'GRAVOU').
    expect(results).toEqual(Object.fromEntries(cases.map(([label]) => [label, expect.stringMatching(/ACCOUNTING_EVENT_INVALID/u)])));
  });

  it('A. estorno de baixa apontando um evento de TÍTULO (tipo incompatível): o banco recusa', async () => {
    const scope = await company();
    const view = await run(scope, (tx) => ledger.createDocument(tx, apiActor, scope, {
      direction: 'receber', partyId: null, description: 'Venda FIX8 c', competenceDate: '2027-01-01', origin: 'manual', ownerId: owner,
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 10_000 }], installments: { count: 1, firstDueDate: '2027-01-10', every: 'mes' },
      fineBp: 0, interestMonthlyBp: 0, idempotencyKey: `fix8-c-${randomUUID()}`,
    }));
    const documentEvent = (await run(scope, (tx) => repository.list(tx, scope, {}))).items.find((event) => event.source.entityId === view.document.id)!;
    expect(documentEvent.type).toBe('finance.document.created');
    const fact = randomUUID();
    const wrongReversal = buildAccountingEvent(scope, { type: 'finance.settlement.reversed', occurredOn: '2027-01-11', competence: '2027-01',
      source: { domain: 'finance', entity: 'fin_settlements', entityId: fact, eventId: fact }, direction: 'receber', lines: [], refs: {},
      reversalOf: documentEvent.id, actor: { actorId: owner, actorKind: 'user' }, auditAction: 'teste.fix8' });
    const reversalOutcome = await outcome(run(scope, (tx) => repository.record(tx, wrongReversal)));
    expect(reversalOutcome).toMatch(/ACCOUNTING_EVENT_INVALID/u);
    expect(reversalOutcome).toMatch(/DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE|outro tipo/u);
    expect(accountingEventId(scope, 'finance', fact)).toBe(wrongReversal.id);
  });

  it('A. preenchimento (backfill) com linha do razão sem papel conhecido recusa (nunca grava papel nulo)', async () => {
    const scope = await company();
    const partyId = await party(scope, 'Cliente Backfill FIX8', null);
    const { settlementId } = await paidTitle(scope, partyId, 'Venda FIX8 b');
    await admin.query('BEGIN');
    try {
      // Um fato "legado" sem evento, com origem de linha que o catálogo de papéis não conhece.
      await admin.query('ALTER TABLE public.accounting_events DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.accounting_events WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
      await admin.query('ALTER TABLE public.accounting_events ENABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.fin_ledger_entries DISABLE TRIGGER USER');
      // A baixa (d) junta TODAS as linhas da baixa, sem filtrar a origem: é onde um papel desconhecido apareceria.
      await admin.query("UPDATE public.fin_ledger_entries SET source_kind = 'ajuste_legado' WHERE tenant_id = $1 AND company_id = $2 AND settlement_id = $3",
        [scope.tenantId, scope.companyId, settlementId]);
      await admin.query('ALTER TABLE public.fin_ledger_entries ENABLE TRIGGER USER');
      await admin.query('SAVEPOINT backfill');
      const failure = await admin.query('SELECT dz23_private.f3_accounting_events_backfill($1, $2)', [scope.tenantId, scope.companyId])
        .then(() => 'GRAVOU', (error: { message?: string }) => error.message ?? 'erro');
      await admin.query('ROLLBACK TO SAVEPOINT backfill');
      expect(failure).toMatch(/DZ23_F3_EVENTOS_CONTABEIS_BACKFILL_ROLE|ACCOUNTING_EVENT_INVALID/u);
      const nullRoles = await admin.query(`SELECT count(*)::int AS n FROM public.accounting_events e, jsonb_array_elements(e.payload -> 'lines') AS line
        WHERE e.tenant_id = $1 AND e.company_id = $2 AND (line ->> 'role') IS NULL`, [scope.tenantId, scope.companyId]);
      expect(nullRoles.rows[0].n).toBe(0);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  /* ------------------------------------------------- C ------------------------------------------------- */

  it('C. importação de saldo inicial: evento opening_balance_set na mesma transação (importar e desfazer); trilha falhou → saldo e evento desfeitos', async () => {
    const scope = await company();
    const accountId = defaultBankAccountId(scope);
    const setup = new DrizzleFinanceSetupRepository();
    const writer = bankBalancesImportWriter<DatabaseTransaction, DatabaseTransaction>({ read: (s, work) => run(s, work), pick: (tx) => tx, setup, probe: new PostgresBankAccountLedgerProbe() });
    const accountNow = async () => (await run(scope, (tx) => setup.listBankAccounts(tx, scope))).find((item) => item.id === accountId)!;
    const before = await accountNow();
    const record: BankBalanceRecord = { accountId, openingDate: '2026-10-01', openingBalanceCents: 100_000, previousOpeningDate: before.openingDate,
      previousOpeningBalanceCents: before.openingBalanceCents };
    const openingEvents = async () => (await run(scope, (tx) => repository.list(tx, scope, { types: ['finance.bank_account.opening_balance_set'] }))).items;

    // Trilha falhou depois do saldo e do evento: a transação inteira volta (nem saldo, nem evento).
    const failed = await outcome(run(scope, (tx) => writer.createMany(tx, scope, [record as unknown as Record<string, unknown>], owner, randomUUID(),
      { audit: async () => { throw new Error('trilha fora do ar'); } })));
    expect(failed).toMatch(/trilha fora do ar/u);
    expect(await openingEvents()).toEqual([]);
    expect((await accountNow()).openingBalanceCents).toBe(before.openingBalanceCents);

    await run(scope, (tx) => writer.createMany(tx, scope, [record as unknown as Record<string, unknown>], owner, randomUUID(), { audit: async () => undefined }));
    const imported = await accountNow();
    await run(scope, (tx) => writer.remove(tx, scope, accountId, owner, { audit: async () => undefined, record: record as unknown as Record<string, unknown> }));
    const events: AccountingEvent[] = await openingEvents();
    expect(events.map((event) => [event.totalCents, event.audit.auditAction, event.source.eventId])).toEqual([
      [100_000 - before.openingBalanceCents, 'finance.bank_account.opening_import', openingBalanceFactId(before, { id: accountId, openingBalanceCents: 100_000, openingDate: '2026-10-01' })],
      [before.openingBalanceCents - 100_000, 'finance.bank_account.opening_import_undo',
        openingBalanceFactId(imported, { id: accountId, openingBalanceCents: before.openingBalanceCents, openingDate: before.openingDate })],
    ]);
  });

  /* ------------------------------------------------- E ------------------------------------------------- */

  it('E. registro de guarda sem nome nem documento NÃO recusa pessoa SEM financeiro (o cabeçalho da 001795 promete passar)', async () => {
    const scope = await company();
    const partyId = await party(scope, 'Sem Financeiro FIX8', null);
    const { request } = await anonymizedWithOpenRequest(scope, partyId, 'Sem Financeiro FIX8');
    // Nome só com tabulação: passa no CHECK do registro (btrim tira só espaço) e a normalização deixa vazio.
    await retention(scope, { requestId: request.id, partyId, source: 'sales_contract', sourceId: randomUUID(), name: '\t', cpf: null });
    expect(await outcome(anonymizeFinance(scope, partyId, request.protocol))).toBe('GRAVOU');
  });

  it('E. pessoa COM financeiro e registro vazio continua recusando (PRIVACY_RETENTION_RECORD_EMPTY)', async () => {
    const scope = await company();
    const partyId = await party(scope, 'Com Financeiro FIX8', null);
    const { documentId } = await paidTitle(scope, partyId, 'Serviço FIX8');
    const { request } = await anonymizedWithOpenRequest(scope, partyId, 'Com Financeiro FIX8');
    await retention(scope, { requestId: request.id, partyId, source: 'fin_document', sourceId: documentId, name: '\t', cpf: null });
    expect(await outcome(anonymizeFinance(scope, partyId, request.protocol))).toMatch(/PRIVACY_RETENTION_RECORD_EMPTY/u);
  });

  it('E. documento guardado em OUTRO registro do pedido (linha do extrato) também mascara o título (antes: só o 1º registro valia — LIMIT 1)', async () => {
    const scope = await company();
    const cpf = '39053344705';
    const partyId = await party(scope, 'Quitéria Fixoito Lopes', null);
    const { documentId, settlementId } = await paidTitle(scope, partyId, 'Recibo do CPF 390.533.447-05 referente a junho');
    const line = await bankLine(scope, { name: 'Q F LOPES', document: cpf, description: 'PIX RECEBIDO' });
    await reconcile(scope, line, settlementId);
    const { request, label } = await anonymizedWithOpenRequest(scope, partyId, 'Quitéria Fixoito Lopes');
    // O cadastro não tinha documento; o CPF só veio na linha do extrato conciliada (registro dela, o 2º do pedido).
    await retention(scope, { requestId: request.id, partyId, source: 'fin_document', sourceId: documentId, name: 'Quitéria Fixoito Lopes', cpf: null });
    await retention(scope, { requestId: request.id, partyId, source: 'fin_bank_transaction', sourceId: line, name: 'Q F LOPES', cpf });
    expect(await outcome(anonymizeFinance(scope, partyId, request.protocol))).toBe('GRAVOU');
    const title = (await admin.query('SELECT description FROM public.fin_documents WHERE id = $1', [documentId])).rows[0] as { description: string };
    expect(title.description).toBe(label);
  });

  it('E. exportação do titular: linha de extrato ligada pela CONCILIAÇÃO (sem documento nem nome dela) entra; desfeita a conciliação, sai', async () => {
    const scope = await company();
    const partyId = await party(scope, 'Rosana Conciliada Fix', '52998224725');
    const { settlementId } = await paidTitle(scope, partyId, 'Serviço conciliado FIX8');
    const reconciled = await bankLine(scope, { name: 'PAGAMENTOS DIVERSOS LTDA', document: '11222333000181', description: 'TED RECEBIDA' });
    const unrelated = await bankLine(scope, { name: 'OUTRO PAGADOR', document: null, description: 'TED RECEBIDA' });
    const reconciliationId = await reconcile(scope, reconciled, settlementId);
    const exported = async () => (await privacy.exportPersonalData(context(scope), partyId)).finance.bankTransactions.map((item) => item.id).sort();
    expect(await exported()).toEqual([reconciled]);
    expect(await exported()).not.toContain(unrelated);
    await admin.query('INSERT INTO public.fin_reconciliation_undos (reconciliation_id, tenant_id, company_id, reason, undone_by) VALUES ($1, $2, $3, $4, $5)',
      [reconciliationId, scope.tenantId, scope.companyId, 'Conciliação errada (teste)', owner]);
    expect(await exported()).toEqual([]);
  });
});

function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const value = current as { message?: unknown; hint?: unknown; detail?: unknown };
    parts.push([value.message, value.hint, value.detail].filter((item) => item !== undefined && item !== null).map(String).join(' '));
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(' | ');
}
