import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { retentionPolicy } from '../api/src/privacy/retention/retention-policy.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { validEnv } from './helpers/env.js';
import { apiActor } from './helpers/finance-ledger-service-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceLedgerAuditWriter } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';

/*
 * F3-H1 no Postgres real (banco descartável dz23_f3_h1, como dz23_app):
 *   - exportação ANTES da anonimização traz os títulos (a receber e a pagar), baixas, cobranças, Pix
 *     Automático, linhas de extrato da pessoa (e as mensagens da régua, quando a tabela da E7 existe) — e nada
 *     da outra pessoa nem da empresa B;
 *   - título a pagar em aberto → 409 PARTY_HAS_OPEN_FINANCE e nada muda; a função recusa pessoa não
 *     anonimizada e empresa que não é a da transação;
 *   - sem pendência: cobrança sem e-mail nem telefone (pagador vira { anonymized, protocol }), extrato mostra
 *     "Titular anonimizado LGPD-…", a busca pelo nome antigo não acha nada no financeiro, o razão (e portanto o
 *     DRE, o fluxo e os saldos) não muda um centavo, retention_until = 31/12 do 5º ano depois do fato e a guarda
 *     tem o nome e o documento; B não é afetada;
 *   - a exceção às guardas vale só para a função: app direto, dono sem a chave e dono com a chave fora da regra
 *     continuam recusados.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA: FinanceScope = { tenantId, companyId: companyA };
const scopeB: FinanceScope = { tenantId, companyId: companyB };
const MARIA = randomUUID();
const OUTRA = randomUUID();
const MARIA_B = randomUUID();
const MARIA_CPF = '52998224725';
const OUTRA_CPF = '11144477735';
const CONTRACT = randomUUID();
const MANDATE = randomUUID();
const CHARGE = randomUUID();
const RULE = randomUUID();
const BATCH = randomUUID();
const TX_MARIA = randomUUID();
const TX_BY_NAME = randomUUID();
const TX_OUTRA = randomUUID();
const TX_MARIA_B = randomUUID();
const DUNNING_MESSAGE = randomUUID();
const DDA_BY_PARTY = randomUUID();
const DDA_BY_DOCUMENT = randomUUID();
const DDA_OUTRA = randomUUID();
const owner = 'usuario-h1';
/** Tudo o que identifica a Maria no financeiro (nome, partes, CPF com e sem máscara e e-mail do pagador). */
const MARIA_TRACES = /maria|silva|52998224725|529\.982\.247-25|maria@exemplo|99999-0000|11999990000/iu;
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;

const auditRequest = { id: 'req-f3-h1', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

describeWithDatabase('F3-H1: LGPD do titular cobre o financeiro (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let service: PrivacySubjectsService<DatabaseTransaction>;
  let dunning = false;
  let anonymized: { protocol: string; ddaBoletos: number | undefined } | null = null;
  const docs = { receivable: '', payable: '', outra: '', mariaB: '', payableInstallment: '', receivableInstallment: '' };
  const accounts = { a: '', b: '' };
  const events: AuditEvent[] = [];

  const context = (scope: FinanceScope = scopeA): PrivacyContext => ({
    scope,
    actorId: owner,
    authorizeParty: () => undefined,
    // A trilha de verdade (mesma transação; a mesma redação de dado pessoal da API).
    audit: async (event, transaction) => {
      events.push(event);
      if (transaction) await auditService.recordInTransaction(auditRequest, { ...event, actorId: owner }, transaction);
    },
  });

  async function addCompany(scope: FinanceScope, label: string): Promise<void> {
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')",
      [scope.companyId, scope.tenantId, `company-f3h1-${scope.companyId}`, label]);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
  }

  const party = (id: string, scope: FinanceScope, name: string, cpf: string) => admin.query(
    `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value, email, phone)
     VALUES ($1, $2, $3, 'pf', ARRAY['customer', 'supplier'], $4, $5, $5, $5, 'cpf', $6, 'maria@exemplo.test', '11999990000')`,
    [id, scope.tenantId, scope.companyId, name, owner, cpf],
  );

  async function title(scope: FinanceScope, input: { direction: 'receber' | 'pagar'; partyId: string; description: string; competence: string; due: string;
    amountCents: number; account: string; paidOn?: string; notes?: string }) {
    const categoryId = defaultCategoryId(scope, input.direction === 'receber' ? 'servicos' : 'aluguel');
    return database.withTenantScope(scope, (tx) => ledger.createDocument(tx, apiActor, scope, {
      direction: input.direction, partyId: input.partyId, description: input.description, competenceDate: input.competence, origin: 'manual', ownerId: owner,
      allocations: [{ categoryId, amountCents: input.amountCents }], installments: { count: 1, firstDueDate: input.due, every: 'mes' },
      fineBp: 0, interestMonthlyBp: 0, idempotencyKey: `h1-titulo-${randomUUID()}`, ...(input.notes ? { notes: input.notes } : {}),
      ...(input.paidOn ? { settleNow: { paidOn: input.paidOn, bankAccountId: input.account, method: 'pix' as const } } : {}),
    }));
  }

  async function bankTransaction(scope: FinanceScope, id: string, account: string, line: { postedOn: string; amountCents: number; description: string; name: string | null; document: string | null }) {
    const importId = randomUUID();
    await admin.query(`INSERT INTO public.fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to, total_lines, new_lines, duplicate_lines, created_by)
      VALUES ($1, $2, $3, $4, 'ofx', 'extrato.ofx', $5, $6, $6, 1, 1, 0, $7)`,
    [importId, scope.tenantId, scope.companyId, account, randomUUID().replace(/-/gu, '').padEnd(64, '0'), line.postedOn, owner]);
    await admin.query(`INSERT INTO public.fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, counterparty_name, counterparty_document, fitid, dedupe_key, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [id, scope.tenantId, scope.companyId, account, importId, line.postedOn, line.amountCents, line.description, line.name, line.document, id, `fitid:${id}`, owner]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const auditWriter: FinanceLedgerAuditWriter<DatabaseTransaction> = (event, tx, actor) => auditService.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: auditWriter }));
    service = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-10T12:00:00.000Z'));
    dunning = (await admin.query("SELECT to_regclass('public.fin_dunning_messages') IS NOT NULL AS ok")).rows[0].ok === true;

    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-H1', 'active')", [tenantId, `tenant-f3h1-${tenantId}`]);
    await addCompany(scopeA, 'Empresa A F3-H1');
    await addCompany(scopeB, 'Empresa B F3-H1');
    const setup = new DrizzleFinanceSetupRepository();
    for (const [scope, key] of [[scopeA, 'a'], [scopeB, 'b']] as const) {
      accounts[key] = (await database.withTenantScope(scope, (tx) => setup.saveBankAccount(tx, scope, { name: `Banco H1 ${key}`, kind: 'corrente', openingDate: '2025-01-01' }, owner))).id;
    }
    await party(MARIA, scopeA, 'Maria da Silva', MARIA_CPF);
    await party(OUTRA, scopeA, 'Outra Pessoa Lima', OUTRA_CPF);
    await party(MARIA_B, scopeB, 'Maria da Silva', MARIA_CPF);

    // A receber da Maria, pago (fato mais recente: a baixa de 12/06/2025 → guarda até 31/12/2030), com a cobrança paga.
    const receivable = await title(scopeA, { direction: 'receber', partyId: MARIA, description: 'Consultoria de junho', competence: '2025-06-01', due: '2025-06-10',
      amountCents: 50_000, account: accounts.a, paidOn: '2025-06-12', notes: 'Maria pediu recibo no e-mail maria@exemplo.test' });
    docs.receivable = receivable.document.id;
    docs.receivableInstallment = receivable.installments[0]!.id;
    // A pagar da Maria (reembolso), em aberto: bloqueia até ser pago. O nome está na descrição (e no razão).
    const payable = await title(scopeA, { direction: 'pagar', partyId: MARIA, description: 'Reembolso Maria da Silva', competence: '2026-01-05', due: '2026-01-10',
      amountCents: 12_345, account: accounts.a });
    docs.payable = payable.document.id;
    docs.payableInstallment = payable.installments[0]!.id;
    docs.outra = (await title(scopeA, { direction: 'receber', partyId: OUTRA, description: 'Serviço Outra Pessoa', competence: '2025-06-01', due: '2025-06-10',
      amountCents: 7_000, account: accounts.a, paidOn: '2025-06-10' })).document.id;
    docs.mariaB = (await title(scopeB, { direction: 'pagar', partyId: MARIA_B, description: 'Reembolso Maria da Silva', competence: '2026-01-05', due: '2026-01-10',
      amountCents: 12_345, account: accounts.b, paidOn: '2026-01-10' })).document.id;

    // Cobrança paga da parcela a receber, com o retrato do pagador (nome, CPF, e-mail, telefone e endereço).
    const payer = { name: 'Maria da Silva', document: { kind: 'cpf', value: MARIA_CPF }, email: 'maria@exemplo.test', phone: '11999990000',
      address: { street: 'Rua das Flores', number: '10', postalCode: '13010000', city: 'Campinas', state: 'SP' } };
    await admin.query(`INSERT INTO public.fin_charges (id, tenant_id, company_id, installment_id, kind, provider, simulated, amount_cents, due_date, description, terms, payer,
        public_token_hash, idempotency_key, created_by)
      VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', true, 50000, '2025-06-10', 'Consultoria de junho — Maria da Silva — parcela 1/1', '{}'::jsonb, $5::jsonb, $6, $7, $8)`,
    [CHARGE, tenantId, companyA, docs.receivableInstallment, JSON.stringify(payer), randomUUID().replace(/-/gu, '').repeat(2), `h1-cobranca-${randomUUID()}`, owner]);
    await admin.query(`UPDATE public.fin_charges SET status = 'paga', provider_charge_id = $2, txid = $2, paid_at = '2025-06-12T13:00:00Z', paid_cents = 50000 WHERE id = $1`,
      [CHARGE, `txidh1${randomUUID().replace(/-/gu, '').slice(0, 20)}`]);

    // Extrato: a linha da Maria pelo CPF; outra só pelo nome (sem documento); a da Outra e a da Maria na B ficam.
    await bankTransaction(scopeA, TX_MARIA, accounts.a, { postedOn: '2025-06-12', amountCents: 50_000, description: 'PIX RECEBIDO MARIA DA SILVA', name: 'MARIA DA SILVA', document: '529.982.247-25' });
    await bankTransaction(scopeA, TX_BY_NAME, accounts.a, { postedOn: '2026-01-10', amountCents: -12_345, description: 'TED ENVIADA', name: 'Maria da Silva', document: null });
    await bankTransaction(scopeA, TX_OUTRA, accounts.a, { postedOn: '2025-06-10', amountCents: 7_000, description: 'PIX RECEBIDO OUTRA PESSOA', name: 'OUTRA PESSOA LIMA', document: OUTRA_CPF });
    await bankTransaction(scopeB, TX_MARIA_B, accounts.b, { postedOn: '2026-01-10', amountCents: -12_345, description: 'PIX ENVIADO MARIA DA SILVA', name: 'MARIA DA SILVA', document: MARIA_CPF });

    // Pix Automático da Maria que falhou (não bloqueia; fica guardado), num contrato encerrado.
    await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_day, start_date, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 1, $4, 'encerrado', 5, '2025-07-01', $5, $5, $5)`, [CONTRACT, tenantId, companyA, MARIA, owner]);
    await admin.query(`INSERT INTO public.fin_pix_mandates (id, tenant_id, company_id, contract_id, party_id, provider, simulated, frequency, start_date, idempotency_key, created_by)
      VALUES ($1, $2, $3, $4, $5, 'pix_bcb', true, 'mensal', '2025-07-01', $6, $7)`, [MANDATE, tenantId, companyA, CONTRACT, MARIA, `h1-mandato-${randomUUID()}`, owner]);
    await admin.query(`UPDATE public.fin_pix_mandates SET status = 'falhou', failure_code = 'PSP_FORA', failure_message = 'PSP fora do ar' WHERE id = $1`, [MANDATE]);

    // Regra aprendida da conciliação com o nome da Maria e a linha da planilha importada (C7) que criou o título.
    await admin.query(`INSERT INTO public.fin_reconciliation_rules (id, tenant_id, company_id, match_text, direction, party_id, category_id, created_by)
      VALUES ($1, $2, $3, 'maria da silva', 'receber', $4, $5, $6)`, [RULE, tenantId, companyA, MARIA, defaultCategoryId(scopeA, 'servicos'), owner]);
    await admin.query(`INSERT INTO public.data_import_batches (id, tenant_id, company_id, target, source, status, file_name, file_sha256, total, created_by)
      VALUES ($1, $2, $3, 'finance-titles', 'planilha', 'concluida', 'titulos.csv', $4, 1, $5)`, [BATCH, tenantId, companyA, 'c'.repeat(64), owner]);
    await admin.query(`INSERT INTO public.data_import_rows (tenant_id, company_id, batch_id, row_number, status, raw, normalized, record_id, errors, created_by)
      VALUES ($1, $2, $3, 2, 'criada', $4::jsonb, $5::jsonb, $6, '[]'::jsonb, $7)`,
    [tenantId, companyA, BATCH, JSON.stringify(['Maria da Silva', 'Consultoria de junho', '500,00']), JSON.stringify({ partyId: MARIA, description: 'Consultoria de junho' }), docs.receivable, owner]);

    if (dunning) await seedDunning();

    // F3-FIX4 (H1): boletos do DDA (D6) emitidos pela Maria como beneficiária — um já ligado a ela (party_id), outro
    // só pelo CPF (ainda "novo"); e um da Outra, que não muda.
    const dda = (id: string, name: string, document: string, dueDate: string, partyId: string | null) => admin.query(
      `INSERT INTO public.fin_dda_boletos (id, tenant_id, company_id, provider, provider_boleto_id, beneficiary_name, beneficiary_document, amount_cents, due_date,
         linha_digitavel, linha_valida, party_id, created_by)
       VALUES ($1, $2, $3, 'parceiro_asaas', $4, $5, $6, 12345, $7, '', false, $8, $9)`,
      [id, tenantId, companyA, `dda-${id}`, name, document, dueDate, partyId, owner]);
    await dda(DDA_BY_PARTY, 'MARIA DA SILVA ME', MARIA_CPF, '2026-03-10', MARIA);
    await dda(DDA_BY_DOCUMENT, 'Maria da Silva', MARIA_CPF, '2027-02-01', null);
    await dda(DDA_OUTRA, 'OUTRA PESSOA LIMA', OUTRA_CPF, '2026-03-10', null);
  }, 120_000);

  /**
   * E7 (mesma onda, migração 001600): uma mensagem enviada da parcela a receber (passo da política padrão que
   * a função de padrões cria) e a preferência da Maria (não quer SMS). Só roda com as tabelas da E7.
   */
  async function seedDunning(): Promise<void> {
    const [step] = (await admin.query('SELECT id::text AS id FROM public.fin_dunning_steps WHERE tenant_id = $1 AND company_id = $2 ORDER BY offset_days LIMIT 1',
      [tenantId, companyA])).rows as Array<{ id: string }>;
    await admin.query(`INSERT INTO public.fin_dunning_messages (id, tenant_id, company_id, installment_id, step_id, party_id, channel, status, scheduled_for, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'email', 'agendada', '2025-06-07T11:00:00Z', $7)`, [DUNNING_MESSAGE, tenantId, companyA, docs.receivableInstallment, step!.id, MARIA, owner]);
    await admin.query(`UPDATE public.fin_dunning_messages SET status = 'enviada', sent_at = '2025-06-07T11:00:00Z', provider = 'simulador', provider_message_id = 'msg-h1',
      body_sha256 = $2, updated_by = $3 WHERE id = $1`, [DUNNING_MESSAGE, 'd'.repeat(64), owner]);
    await admin.query(`INSERT INTO public.fin_party_dunning_prefs (party_id, tenant_id, company_id, opted_out, channels, reason, opted_out_at, opted_out_via, created_by, updated_by)
      VALUES ($1, $2, $3, true, ARRAY['sms'], 'Prefere não receber SMS', now(), 'usuario', $4, $4)`, [MARIA, tenantId, companyA, owner]);
  }

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 120_000);

  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      // Os gatilhos de restrição adiados (rateio e parcelas) não podem ficar pendentes para o ENABLE.
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      if (dunning) await admin.query('DELETE FROM public.fin_dunning_messages WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.fin_dda_boletos WHERE tenant_id = $1', [tenantId]);
      for (const table of [...LEDGER_TABLES, 'fin_charges', 'fin_pix_mandates', 'fin_bank_transactions']) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of ['outside_sends', 'fin_charges', 'fin_pix_mandates', 'fin_bank_transactions', 'fin_statement_imports', ...LEDGER_TABLES]) {
        await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      }
      for (const table of [...LEDGER_TABLES, 'fin_charges', 'fin_pix_mandates', 'fin_bank_transactions']) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    for (const table of ['audit_trail', 'privacy_retention_records', 'privacy_subject_requests', 'fin_reconciliation_rules', 'data_import_rows', 'data_import_batches', 'sales_contracts',
      ...(dunning ? ['fin_dunning_dispatches', 'fin_party_dunning_prefs', 'fin_dunning_steps', 'fin_dunning_policies'] : [])]) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_dre_lines', 'fin_dre_layouts']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  const asApp = <T>(scope: FinanceScope, statement: ReturnType<typeof sql>) => database.withTenantScope(scope, async (tx) => (await tx.execute(statement)).rows as T[]);

  async function pgError(work: Promise<unknown>): Promise<string | undefined> {
    try {
      await work;
      return undefined;
    } catch (error) {
      let current: unknown = error;
      for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
        const { code, message } = current as { code?: unknown; message?: unknown };
        if (typeof message === 'string' && /(PRIVACY_[A-Z_]+|DZ23_[A-Z_]+|PARTY_[A-Z_]+|[A-Z]+_IMMUTABLE)/u.test(message)) return message.match(/(PRIVACY_[A-Z_]+|DZ23_[A-Z_]+|PARTY_[A-Z_]+|[A-Z]+_IMMUTABLE)/u)![0];
        if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) return code;
        current = (current as { cause?: unknown }).cause;
      }
      return (error as Error).message;
    }
  }

  const open = (scope: FinanceScope = scopeA, partyId = MARIA) => service.open(context(scope), {
    requesterName: 'Maria da Silva', channel: 'email', type: 'anonimizacao', partyId,
  });

  /** O razão inteiro da empresa A, somado por base, data, categoria e conta (é dele que saem DRE, fluxo e saldos). */
  const ledgerTotals = () => admin.query(`
    SELECT basis, entry_date::text AS entry_date, category_id::text AS category, bank_account_id::text AS account, pg_catalog.sum(amount_cents)::text AS total, pg_catalog.count(*)::int AS lines
      FROM public.fin_ledger_entries WHERE tenant_id = $1 AND company_id = $2
     GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`, [tenantId, companyA]).then((result) => result.rows);

  it('exportação antes da anonimização: títulos, baixas, cobranças, Pix Automático e extrato só da pessoa', async () => {
    const exported = await service.exportPersonalData(context(), MARIA);
    const finance = exported.finance;
    expect(finance.titles.map((item) => item.id).sort()).toEqual([docs.receivable, docs.payable].sort());
    expect(finance.titles.find((item) => item.id === docs.payable)).toMatchObject({ direction: 'pagar', description: 'Reembolso Maria da Silva', totalCents: 12_345, status: 'ativo',
      installments: [expect.objectContaining({ id: docs.payableInstallment, status: 'aberta', amountCents: 12_345, paidCents: 0, dueDate: '2026-01-10' })] });
    expect(finance.settlements).toEqual([expect.objectContaining({ installmentId: docs.receivableInstallment, kind: 'baixa', paidOn: '2025-06-12', totalCents: 50_000, method: 'pix' })]);
    expect(finance.charges).toEqual([expect.objectContaining({ id: CHARGE, installmentId: docs.receivableInstallment, kind: 'pix', status: 'paga', amountCents: 50_000,
      payer: expect.objectContaining({ email: 'maria@exemplo.test' }) })]);
    expect(finance.pixMandates).toEqual([expect.objectContaining({ id: MANDATE, status: 'falhou', frequency: 'mensal', startDate: '2025-07-01' })]);
    // F3-FIX7a: só a linha ligada pelo documento (ou conciliação); a linha só com o nome não vai para o titular.
    expect(finance.bankTransactions.map((item) => item.id)).toEqual([TX_MARIA]);
    expect(finance.bankTransactions.find((item) => item.id === TX_MARIA)).toMatchObject({ postedOn: '2025-06-12', amountCents: 50_000, counterpartyName: 'MARIA DA SILVA' });
    // Régua (E7): só canal, situação e envio (o corpo e o destinatário nunca são guardados).
    if (dunning) expect(finance.dunningMessages).toEqual([{ channel: 'email', status: 'enviada', sentAt: '2025-06-07T11:00:00.000Z' }]);
    else expect(finance.dunningMessages).toEqual([]);
    // Os títulos a receber continuam no campo antigo (agora lidos do razão).
    expect(exported.receivables).toMatchObject({ count: 1, openCount: 0, items: [expect.objectContaining({ id: docs.receivableInstallment, amountCents: 50_000, dueDate: '2025-06-10', status: 'paga' })] });
    const text = JSON.stringify(exported);
    expect(text).not.toMatch(/Outra Pessoa|11144477735/u);
    expect(text).not.toContain(docs.mariaB);
  });

  it('título a PAGAR em aberto: 409 PARTY_HAS_OPEN_FINANCE (dizendo o que resolver) e nada muda', async () => {
    const before = await ledgerTotals();
    const { request } = await open();
    const failure = await service.anonymize(context(), MARIA, { requestId: request.id, confirm: true }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'PARTY_HAS_OPEN_FINANCE', statusCode: 409, details: { openPayables: 1, openReceivables: 0, activeCharges: 0, activePixMandates: 0, pendingUnappliedPayments: 0 } });
    expect((failure as Error).message).toMatch(/1 parcela\(s\) a pagar em aberto/u);
    expect((await admin.query('SELECT name, anonymized_at FROM public.parties WHERE id = $1', [MARIA])).rows[0]).toEqual({ name: 'Maria da Silva', anonymized_at: null });
    expect((await admin.query('SELECT status FROM public.privacy_subject_requests WHERE id = $1', [request.id])).rows[0]).toEqual({ status: 'aberto' });
    expect((await admin.query('SELECT description FROM public.fin_documents WHERE id = $1', [docs.payable])).rows[0]).toEqual({ description: 'Reembolso Maria da Silva' });
    expect(await ledgerTotals()).toEqual(before);
  });

  it('a função recusa pessoa não anonimizada, empresa que não é a da transação, protocolo de outro pedido e quem não é dz23_app', async () => {
    const { request } = await open();
    expect(await pgError(asApp(scopeA, sql`SELECT dz23_private.f3_anonymize_party_finance(${tenantId}, ${companyA}, ${MARIA}::uuid, ${request.protocol})`))).toBe('PRIVACY_PARTY_NOT_ANONYMIZED');
    expect(await pgError(asApp(scopeB, sql`SELECT dz23_private.f3_anonymize_party_finance(${tenantId}, ${companyA}, ${MARIA}::uuid, ${request.protocol})`))).toBe('PRIVACY_PURGE_SCOPE_MISMATCH');
    expect(await pgError(asApp(scopeA, sql`SELECT dz23_private.f3_anonymize_party_finance(${tenantId}, ${companyA}, ${MARIA}::uuid, 'qualquer coisa')`))).toBe('PRIVACY_PURGE_SCOPE_MISMATCH');
    const grants = (await admin.query(`
      SELECT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)', 'EXECUTE') AS app,
             pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)', 'EXECUTE') AS scheduler,
             pg_catalog.has_function_privilege('dz23_omnichannel_worker', 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)', 'EXECUTE') AS worker`)).rows[0];
    expect(grants).toEqual({ app: true, scheduler: false, worker: false });
  });

  it('anonimiza com o financeiro: pagador e extrato mascarados, busca não acha o nome, razão igual ao centavo, guarda com retention_until — e B intacta', async () => {
    await database.withTenantScope(scopeA, (tx) => ledger.settle(tx, apiActor, scopeA, { installmentId: docs.payableInstallment, paidOn: '2026-01-10', bankAccountId: accounts.a,
      method: 'pix', source: 'manual', idempotencyKey: `h1-baixa-${randomUUID()}` }));
    const before = await ledgerTotals();
    const outraBefore = (await admin.query('SELECT description, search_text, counterparty_name, counterparty_document FROM public.fin_bank_transactions WHERE id = $1', [TX_OUTRA])).rows[0];
    const bBefore = (await admin.query('SELECT description, counterparty_name, counterparty_document, retention_until FROM public.fin_bank_transactions WHERE id = $1', [TX_MARIA_B])).rows[0];

    const { request } = await open();
    const label = `Titular anonimizado ${request.protocol}`;
    const result = await service.anonymize(context(), MARIA, { requestId: request.id, confirm: true });
    anonymized = { protocol: request.protocol, ddaBoletos: result.cleared.finance.ddaBoletos };
    expect(result.party).toMatchObject({ id: MARIA, name: label, retentionUntil: '2031-12-31' });
    expect(result.cleared.finance).toMatchObject({ documents: 2, documentTexts: 2, ledgerEntries: expect.any(Number), charges: 1, bankTransactions: 2, pixMandates: 1,
      reconciliationRules: 1, importRows: 1 });
    expect(result.cleared.finance.ledgerEntries).toBeGreaterThan(0);
    // Régua (E7): a preferência da Maria (canais, motivo, token do link) sai; a mensagem fica, sem dado pessoal.
    if (dunning) {
      expect(result.cleared.finance.dunningPreferences).toBe(1);
      expect((await admin.query('SELECT count(*)::int AS n FROM public.fin_party_dunning_prefs WHERE party_id = $1', [MARIA])).rows[0]).toEqual({ n: 0 });
      expect((await admin.query('SELECT channel, status FROM public.fin_dunning_messages WHERE id = $1', [DUNNING_MESSAGE])).rows[0]).toEqual({ channel: 'email', status: 'enviada' });
    }

    // Razão (e com ele DRE, fluxo e saldos): nem um centavo, nem uma linha a mais ou a menos.
    expect(await ledgerTotals()).toEqual(before);

    // Títulos: ficam (guarda), descrição/observação com o nome viram o rótulo; a sem nome fica.
    const titles = Object.fromEntries((await admin.query(`SELECT id::text AS id, description, notes, retention_until::text AS retention_until, party_id::text AS party, search_text
      FROM public.fin_documents WHERE id = ANY ($1::uuid[])`, [[docs.receivable, docs.payable]])).rows.map((row) => [row.id, row]));
    expect(titles[docs.payable]).toMatchObject({ description: label, retention_until: '2031-12-31', party: MARIA });
    expect(titles[docs.receivable]).toMatchObject({ description: 'Consultoria de junho', notes: label, retention_until: '2030-12-31', party: MARIA });

    // Cobrança: o pagador vira { anonymized, protocol } (com o rótulo no nome, para as telas), sem e-mail nem telefone.
    const [charge] = (await admin.query('SELECT payer, description, retention_until::text AS retention_until, status, paid_cents FROM public.fin_charges WHERE id = $1', [CHARGE])).rows;
    expect(charge.payer).toEqual({ anonymized: true, protocol: request.protocol, name: label, document: null, email: null, phone: null, address: null });
    expect(charge).toMatchObject({ description: label, retention_until: '2030-12-31', status: 'paga', paid_cents: '50000' });

    // Extrato: "Titular anonimizado LGPD-…" no lugar do nome; documento sai; valor e data ficam; guarda pela data da linha.
    const lines = Object.fromEntries((await admin.query(`SELECT id::text AS id, description, counterparty_name, counterparty_document, amount_cents::int AS amount, posted_on::text AS posted_on,
      retention_until::text AS retention_until, search_text FROM public.fin_bank_transactions WHERE id = ANY ($1::uuid[])`, [[TX_MARIA, TX_BY_NAME]])).rows.map((row) => [row.id, row]));
    expect(lines[TX_MARIA]).toMatchObject({ description: label, counterparty_name: label, counterparty_document: null, amount: 50_000, posted_on: '2025-06-12', retention_until: '2030-12-31' });
    expect(lines[TX_BY_NAME]).toMatchObject({ description: 'TED ENVIADA', counterparty_name: label, counterparty_document: null, amount: -12_345, retention_until: '2031-12-31' });

    // Pix Automático: fica, com a guarda.
    expect((await admin.query('SELECT status, retention_until::text AS retention_until FROM public.fin_pix_mandates WHERE id = $1', [MANDATE])).rows[0])
      .toEqual({ status: 'falhou', retention_until: '2030-12-31' });
    // Regra aprendida desligada e sem o nome; linha da planilha esvaziada.
    expect((await admin.query('SELECT match_text, active, party_id::text AS party FROM public.fin_reconciliation_rules WHERE id = $1', [RULE])).rows[0])
      .toEqual({ match_text: 'titular anonimizado', active: false, party: MARIA });
    expect((await admin.query('SELECT raw, normalized, errors FROM public.data_import_rows WHERE batch_id = $1', [BATCH])).rows[0]).toEqual({ raw: [], normalized: null, errors: [] });

    // Busca pelo nome antigo (e o CPF, o e-mail e o telefone) não acha nada no financeiro da A, como dz23_app.
    const found = await asApp<{ hits: string | null }>(scopeA, sql`
      SELECT pg_catalog.string_agg(t.what, ', ') AS hits FROM (
        SELECT 'titulo' AS what, pg_catalog.concat_ws(' ', d.description, d.notes, d.search_text) AS body FROM public.fin_documents d
        UNION ALL SELECT 'razao', e.description FROM public.fin_ledger_entries e
        UNION ALL SELECT 'cobranca', c.description || ' ' || c.payer::text FROM public.fin_charges c
        UNION ALL SELECT 'extrato', pg_catalog.concat_ws(' ', b.description, b.counterparty_name, b.counterparty_document, b.search_text) FROM public.fin_bank_transactions b
        UNION ALL SELECT 'regra', r.match_text FROM public.fin_reconciliation_rules r
        UNION ALL SELECT 'pessoa', p.name FROM public.parties p
      ) t WHERE t.body ~* 'maria|silva|52998224725|529\\.982\\.247-25|maria@exemplo|11999990000'`);
    expect(found[0]!.hits).toBeNull();
    // A Outra continua achável e igual.
    expect((await admin.query('SELECT description, search_text, counterparty_name, counterparty_document FROM public.fin_bank_transactions WHERE id = $1', [TX_OUTRA])).rows[0]).toEqual(outraBefore);

    // Guarda: o nome e o documento que saíram das telas, por título, linha de extrato e Pix Automático.
    const retained = await asApp<{ source: string; source_id: string; retained_name: string; retained_document_value: string | null; retention_until: string }>(scopeA, sql`
      SELECT source, source_id, retained_name, retained_document_value, retention_until::text AS retention_until
        FROM public.privacy_retention_records WHERE party_id = ${MARIA}::uuid AND source LIKE 'fin_%' AND source <> 'fin_dda_boleto' ORDER BY source, retention_until, source_id`);
    expect(retained).toEqual([
      { source: 'fin_bank_transaction', source_id: TX_MARIA, retained_name: 'MARIA DA SILVA', retained_document_value: MARIA_CPF, retention_until: '2030-12-31' },
      { source: 'fin_bank_transaction', source_id: TX_BY_NAME, retained_name: 'Maria da Silva', retained_document_value: null, retention_until: '2031-12-31' },
      { source: 'fin_document', source_id: docs.receivable, retained_name: 'Maria da Silva', retained_document_value: MARIA_CPF, retention_until: '2030-12-31' },
      { source: 'fin_document', source_id: docs.payable, retained_name: 'Maria da Silva', retained_document_value: MARIA_CPF, retention_until: '2031-12-31' },
      { source: 'fin_pix_mandate', source_id: MANDATE, retained_name: 'Maria da Silva', retained_document_value: MARIA_CPF, retention_until: '2030-12-31' },
    ]);

    // Trilha: privacy.subject.anonymize com as contagens do financeiro e sem dado pessoal.
    const audit = (await admin.query("SELECT summary, changes FROM public.audit_trail WHERE tenant_id = $1 AND action = 'privacy.subject.anonymize'", [tenantId])).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toMatch(MARIA_TRACES);
    expect(audit[0].summary).toMatch(/financeiro/u);

    // Exportação depois: os títulos continuam lá (guarda), já mascarados.
    const exported = await service.exportPersonalData(context(), MARIA);
    expect(exported.finance.titles).toHaveLength(2);
    expect(JSON.stringify(exported.finance)).not.toMatch(MARIA_TRACES);
    // F3-FIX7a: a linha do CPF (mascarada, guardada com o documento) continua; a só do nome (mascarada, sem homônimo) não.
    expect(exported.finance.bankTransactions.map((item) => item.id)).toEqual([TX_MARIA]);

    // B não é afetada: título e extrato da Maria na B iguais.
    expect((await admin.query('SELECT description, retention_until FROM public.fin_documents WHERE id = $1', [docs.mariaB])).rows[0]).toEqual({ description: 'Reembolso Maria da Silva', retention_until: null });
    expect((await admin.query('SELECT description, counterparty_name, counterparty_document, retention_until FROM public.fin_bank_transactions WHERE id = $1', [TX_MARIA_B])).rows[0]).toEqual(bBefore);
    expect((await admin.query('SELECT name FROM public.parties WHERE id = $1', [MARIA_B])).rows[0]).toEqual({ name: 'Maria da Silva' });
    expect((await asApp<{ n: number }>(scopeB, sql`SELECT count(*)::int AS n FROM public.privacy_retention_records`))[0]!.n).toBe(0);

    // De novo, com o pedido já concluído: a função recusa (só age com o pedido de anonimização em aberto).
    expect(await pgError(asApp(scopeA, sql`SELECT dz23_private.f3_anonymize_party_finance(${tenantId}, ${companyA}, ${MARIA}::uuid, ${request.protocol})`)))
      .toBe('PRIVACY_REQUEST_NOT_OPEN');  });

  it('F3-FIX4 (H1): boletos do DDA da pessoa (ligados a ela ou com o CPF dela) mascaram nome e documento, com a guarda da classe 1 (F3-GUARDA); o da Outra fica', async () => {
    expect(anonymized).not.toBeNull();
    const label = `Titular anonimizado ${anonymized!.protocol}`;
    expect(anonymized!.ddaBoletos).toBe(2);
    const rows = Object.fromEntries((await admin.query(`SELECT id::text AS id, beneficiary_name, beneficiary_document, amount_cents::int AS amount, due_date::text AS due,
      retention_until::text AS retention_until, status FROM public.fin_dda_boletos WHERE id = ANY ($1::uuid[])`, [[DDA_BY_PARTY, DDA_BY_DOCUMENT, DDA_OUTRA]])).rows.map((row) => [row.id, row]));
    expect(rows[DDA_BY_PARTY]).toEqual({ id: DDA_BY_PARTY, beneficiary_name: label, beneficiary_document: '', amount: 12345, due: '2026-03-10', retention_until: '2031-12-31', status: 'novo' });
    expect(rows[DDA_BY_DOCUMENT]).toMatchObject({ beneficiary_name: label, beneficiary_document: '', due: '2027-02-01', retention_until: '2032-12-31' });
    expect(rows[DDA_OUTRA]).toMatchObject({ beneficiary_name: 'OUTRA PESSOA LIMA', beneficiary_document: OUTRA_CPF, retention_until: null });
    // A guarda tem o nome e o documento que saíram da tela (5 anos depois do vencimento).
    const retained = await asApp<{ source_id: string; retained_name: string; retained_document_value: string | null; retention_until: string }>(scopeA, sql`
      SELECT source_id, retained_name, retained_document_value, retention_until::text AS retention_until
        FROM public.privacy_retention_records WHERE party_id = ${MARIA}::uuid AND source = 'fin_dda_boleto' ORDER BY retention_until`);
    expect(retained).toEqual([
      { source_id: DDA_BY_PARTY, retained_name: 'MARIA DA SILVA ME', retained_document_value: MARIA_CPF, retention_until: '2031-12-31' },
      { source_id: DDA_BY_DOCUMENT, retained_name: 'Maria da Silva', retained_document_value: MARIA_CPF, retention_until: '2032-12-31' },
    ]);
    // F3-GUARDA (001800): o DDA grava a classe 1 (título), a versão e a base legal da classe (antes: o texto genérico de 5 anos).
    const policies = await asApp<{ policy_class: string; policy_version: number; legal_basis: string }>(scopeA, sql`
      SELECT DISTINCT policy_class, policy_version, legal_basis FROM public.privacy_retention_records WHERE party_id = ${MARIA}::uuid AND source = 'fin_dda_boleto'`);
    expect(policies).toEqual([{ policy_class: 'titulo', policy_version: 1, legal_basis: retentionPolicy('titulo').legalBasis }]);
    // O app não muda nome/documento do boleto nem com a chave; o dono sem a chave segue barrado pela guarda do DDA.
    expect(await pgError(database.withTenantScope(scopeA, async (tx) => {
      await tx.execute(sql.raw("SELECT pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true)"));
      await tx.execute(sql`UPDATE public.fin_dda_boletos SET beneficiary_name = 'x' WHERE id = ${DDA_OUTRA}::uuid`);
    }))).toBe('42501');
    await admin.query('BEGIN');
    try {
      await expect(admin.query(`UPDATE public.fin_dda_boletos SET beneficiary_name = 'x' WHERE id = '${DDA_OUTRA}'`)).rejects.toThrow(/DZ23_DDA_IMMUTABLE/u);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('a exceção às guardas vale só para a função: app direto, dono sem a chave e dono com a chave fora da regra continuam recusados', async () => {
    const [entry] = (await admin.query('SELECT id::text AS id FROM public.fin_ledger_entries WHERE document_id = $1 LIMIT 1', [docs.payable])).rows as Array<{ id: string }>;
    const on = "SELECT pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true)";
    // App: sem privilégio (42501), nem com a chave ligada por ele mesmo.
    for (const statement of [
      sql`UPDATE public.fin_ledger_entries SET description = 'Titular anonimizado LGPD-2026-000009' WHERE id = ${entry!.id}::uuid`,
      sql`UPDATE public.fin_bank_transactions SET counterparty_name = 'x' WHERE id = ${TX_OUTRA}::uuid`,
      sql`UPDATE public.fin_charges SET payer = '{}'::jsonb WHERE id = ${CHARGE}::uuid`,
    ]) {
      expect(await pgError(database.withTenantScope(scopeA, async (tx) => {
        await tx.execute(sql.raw(on));
        await tx.execute(statement);
      }))).toBe('42501');
    }
    const asOwner = async (statements: string[]): Promise<string | undefined> => {
      await admin.query('BEGIN');
      try {
        for (const statement of statements) await admin.query(statement);
        return undefined;
      } catch (error) {
        return (error as Error).message;
      } finally {
        await admin.query('ROLLBACK');
      }
    };
    // Dono sem a chave: as guardas de sempre.
    expect(await asOwner([`UPDATE public.fin_ledger_entries SET description = 'Titular anonimizado LGPD-2026-000009' WHERE id = '${entry!.id}'`])).toMatch(/DZ23_FIN_APPEND_ONLY/u);
    expect(await asOwner([`UPDATE public.fin_pix_mandates SET retention_until = '2040-12-31' WHERE id = '${MANDATE}'`])).toMatch(/PIX_MANDATE_FINAL/u);
    expect(await asOwner([`UPDATE public.fin_charges SET description = 'outra' WHERE id = '${CHARGE}'`])).toMatch(/CHARGE_IMMUTABLE/u);
    // Dono com a chave, fora da regra: valor, apagar, texto que não é o rótulo, pagador sem a marca.
    expect(await asOwner([on, `UPDATE public.fin_ledger_entries SET amount_cents = amount_cents + 1 WHERE id = '${entry!.id}'`])).toMatch(/DZ23_PRIVACY_FINANCE_REDACTION_INVALID/u);
    expect(await asOwner([on, `DELETE FROM public.fin_ledger_entries WHERE id = '${entry!.id}'`])).toMatch(/DZ23_PRIVACY_FINANCE_REDACTION_INVALID/u);
    expect(await asOwner([on, `UPDATE public.fin_ledger_entries SET description = 'Outro texto' WHERE id = '${entry!.id}'`])).toMatch(/DZ23_PRIVACY_FINANCE_REDACTION_INVALID/u);
    expect(await asOwner([on, `UPDATE public.fin_charges SET payer = '{"name":"x"}'::jsonb WHERE id = '${CHARGE}'`])).toMatch(/DZ23_PRIVACY_FINANCE_REDACTION_INVALID/u);
    expect(await asOwner([on, `UPDATE public.fin_charges SET amount_cents = 1 WHERE id = '${CHARGE}'`])).toMatch(/DZ23_PRIVACY_FINANCE_REDACTION_INVALID/u);
    expect(await asOwner([on, `UPDATE public.fin_bank_transactions SET amount_cents = 1 WHERE id = '${TX_OUTRA}'`])).toMatch(/DZ23_PRIVACY_FINANCE_REDACTION_INVALID/u);
    expect(await asOwner([on, `UPDATE public.fin_pix_mandates SET status = 'ativa' WHERE id = '${MANDATE}'`])).toMatch(/DZ23_PRIVACY_FINANCE_REDACTION_INVALID/u);
    // Nada mudou com as tentativas.
    expect((await admin.query('SELECT counterparty_name FROM public.fin_bank_transactions WHERE id = $1', [TX_OUTRA])).rows[0]).toEqual({ counterparty_name: 'OUTRA PESSOA LIMA' });
  });
});
