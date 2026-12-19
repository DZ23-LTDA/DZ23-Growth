import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { deterministicUuid } from '../shared/src/deterministic-id.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { CashFlowService, PostgresCashFlowRepository } from '../api/src/finance/cash-flow/index.js';
import { DreService, postgresDreBackend } from '../api/src/finance/dre/dre.service.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { documentEntries, FIN_ENTRY_ID_INFO, settlementEntries } from '../api/src/finance/ledger/ledger-postings.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { transactionalFinanceAuditWriter } from '../api/src/finance/pos-finance-ledger.service.js';
import { postgresLegacyMigrationReportReader } from '../api/src/legacy-migration-report/legacy-migration-report.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

/*
 * F3-C3 no Postgres real (banco descartável dz23_f3_c3, migrações até a 000900 + 001000): a cópia do
 * financeiro antigo (workspace_records) para o razão, chamada como a C5 chamará de novo, como dz23_migrator.
 * Registros antigos sintéticos de cada formato na empresa A — manual pago (reais), manual aberto, pago em
 * parte, cancelado, excluído, excluído com pagamento, duas parcelas de venda (com vínculo), comissão (com
 * pagamento), PDV dinheiro + fiado (com efeito do PDV), formato da ferramenta de agente (a receber e a pagar)
 * e os inválidos (valor ausente, zero, negativo, não numérico; vencimento ausente e inválido) — e um título
 * na empresa B. Confere: contagens; mesmo id na parcela; ids iguais aos do TypeScript; rodar duas vezes não
 * duplica nem muda; vínculos de venda/comissão/PDV ligados; título de venda travado; DRE e saldo pelo razão
 * batem com a soma dos registros migrados; relatório lido pelo leitor da tela; B não recebe nada da A;
 * dz23_app não executa a função.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const PARTY_A = randomUUID();
const ITEM_A = randomUUID();
const SALE = randomUUID();
const LUCAS = randomUUID();
const PAYOUT = randomUUID();
const REGISTER = randomUUID();
const POS_SALE = randomUUID();
const CAT_REC = randomUUID();
const CAT_ALUGUEL = randomUUID();
const CAT_BOTH = randomUUID();
const CAT_UNUSED = randomUUID();
const CC_COMERCIAL = randomUUID();
const ACCOUNT_RAW = randomUUID();
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;

const R = Object.fromEntries(['pago', 'aberto', 'parcial', 'cancelado', 'excluido', 'excluidoPago', 'venda1', 'venda2', 'comissao', 'pdvDinheiro', 'pdvFiado',
  'agenteReceber', 'agentePagar', 'naoNumerico', 'semVencimento', 'zero', 'negativo', 'semValor', 'vencimentoInvalido', 'pagoPagar', 'tituloB']
  .map((key) => [key, randomUUID()])) as Record<string, string>;

type Legacy = { id: string; company: string; resource: string; data: Record<string, unknown>; deleted?: boolean; createdBy?: string };

const legacy: Legacy[] = [
  { id: CAT_REC, company: companyA, resource: 'finance-categories', data: { name: 'Consultoria antiga' } },
  { id: CAT_ALUGUEL, company: companyA, resource: 'finance-categories', data: { name: 'Aluguel' } },
  { id: CAT_BOTH, company: companyA, resource: 'finance-categories', data: { name: 'Diversos' } },
  { id: CAT_UNUSED, company: companyA, resource: 'finance-categories', data: { name: 'Nunca usada' } },
  { id: CC_COMERCIAL, company: companyA, resource: 'finance-cost-centers', data: { name: 'Comercial antigo' } },
  { id: R.pago, company: companyA, resource: 'finance', createdBy: 'user-dona', data: { direction: 'receber', customer: 'Maria', description: 'Consultoria outubro',
    amount: 1500.5, dueAt: '2026-10-05', status: 'paga', paidAt: '2026-10-05T15:00:00.000Z', partyId: PARTY_A, categoryId: CAT_REC,
    costCenterId: CC_COMERCIAL, bankAccountId: ACCOUNT_RAW, origin: 'manual' } },
  { id: R.aberto, company: companyA, resource: 'finance', data: { direction: 'pagar', customer: 'Companhia de Luz', description: 'Conta de luz dezembro',
    amountCents: 80_000, dueDate: '2026-12-20', status: 'aberta', category: 'Energia' } },
  { id: R.parcial, company: companyA, resource: 'finance', data: { direction: 'receber', customer: 'João', description: 'Serviço pago em parte',
    amount: '1000,00', paidAmount: 400, paidAt: '2026-11-10', dueAt: '2026-11-01T12:00:00.000Z', status: 'aberta', category: 'diversos', bankAccountId: 'itau-1234' } },
  { id: R.cancelado, company: companyA, resource: 'finance', data: { direction: 'out', description: 'Aluguel cancelado', amount: 200, dueAt: '2026-11-15',
    status: 'cancelada', categoryId: CAT_ALUGUEL } },
  { id: R.excluido, company: companyA, resource: 'finance', deleted: true, data: { direction: 'receber', description: 'Excluído sem pagamento', amount: 300,
    dueAt: '2026-11-20', status: 'aberta' } },
  { id: R.excluidoPago, company: companyA, resource: 'finance', deleted: true, data: { direction: 'receber', description: 'Excluído com pagamento', amount: 50,
    dueAt: '2026-11-20', status: 'paga', paidAt: '2026-11-20' } },
  { id: R.venda1, company: companyA, resource: 'finance', data: { direction: 'receber', customer: 'Maria', partyId: PARTY_A, description: 'Venda nº 930001 · parcela 1/2',
    amount: 100, amountCents: 10_000, dueAt: '2026-11-10T12:00:00.000Z', status: 'paga', paidAt: '2026-11-10T13:00:00.000Z', origin: 'venda', saleId: SALE,
    saleNumber: 930001, installment: 1, installments: 2, paymentMethod: 'pix', ownerId: 'user-vendedor' } },
  { id: R.venda2, company: companyA, resource: 'finance', data: { direction: 'receber', customer: 'Maria', partyId: PARTY_A, description: 'Venda nº 930001 · parcela 2/2',
    amount: 100, amountCents: 10_000, dueAt: '2026-12-10T12:00:00.000Z', status: 'aberta', origin: 'venda', saleId: SALE, saleNumber: 930001, installment: 2,
    installments: 2, paymentMethod: 'boleto', ownerId: 'user-vendedor' } },
  { id: R.comissao, company: companyA, resource: 'finance', data: { direction: 'pagar', customer: 'Lucas', description: 'Comissão de Lucas · 01/11/2026 a 30/11/2026',
    amount: 15, amountCents: 1500, dueAt: '2026-12-10', status: 'aberta', origin: 'comissao', payoutId: PAYOUT, ownerId: 'user-lucas' } },
  { id: R.pdvDinheiro, company: companyA, resource: 'finance', data: { customer: 'Maria', partyId: PARTY_A, description: 'Venda PDV · dinheiro', amount: 50,
    status: 'paga', dueAt: '2026-11-25T14:00:00.000Z', direction: 'receber', origin: 'pdv', saleId: POS_SALE, paymentMethod: 'dinheiro', paymentIndex: 0,
    paidAt: '2026-11-25T14:00:00.000Z' } },
  { id: R.pdvFiado, company: companyA, resource: 'finance', data: { customer: 'Maria', partyId: PARTY_A, description: 'Venda PDV · fiado', amount: 30,
    status: 'aberta', dueAt: '2026-11-25T14:00:00.000Z', direction: 'receber', origin: 'pdv', saleId: POS_SALE, paymentMethod: 'fiado', paymentIndex: 1 } },
  { id: R.agenteReceber, company: companyA, resource: 'finance', data: { recordType: 'receivable', customerId: PARTY_A, customerName: 'Maria pelo agente',
    amount: 250.75, dueDate: '2026-12-30', description: 'Cobrança criada pelo agente', status: 'pending', source: 'agent_tool' } },
  { id: R.agentePagar, company: companyA, resource: 'finance', data: { recordType: 'payable', customerName: 'Fornecedor X', amount: 99.9, dueDate: '2026-12-28',
    status: 'pending', source: 'agent_tool' } },
  { id: R.naoNumerico, company: companyA, resource: 'finance', data: { description: 'Valor estranho', amount: 'abc', dueAt: '2026-12-01' } },
  { id: R.semVencimento, company: companyA, resource: 'finance', data: { customerName: 'Sem data', amount: 10 } },
  { id: R.zero, company: companyA, resource: 'finance', data: { customer: 'Zerado', amount: 0, dueAt: '2026-12-01' } },
  { id: R.negativo, company: companyA, resource: 'finance', data: { description: 'Negativo', amountCents: -1000, dueAt: '2026-12-01' } },
  { id: R.semValor, company: companyA, resource: 'finance', data: { description: 'Sem valor', dueAt: '2026-12-01' } },
  { id: R.vencimentoInvalido, company: companyA, resource: 'finance', data: { description: 'Vencimento errado', amount: 10, dueAt: '31/12/2026' } },
  { id: R.pagoPagar, company: companyA, resource: 'finance', data: { direction: 'pagar', description: 'Material de escritório', amountCents: 12_000, dueAt: '2026-11-20',
    status: 'paid', paidAt: '2026-11-20', categoryId: CAT_BOTH } },
  { id: R.tituloB, company: companyB, resource: 'finance', data: { direction: 'receber', description: 'Título da B', amount: 500, dueAt: '2026-12-15', status: 'aberta' } },
];

/** O que cada registro migrado soma no razão (competência e caixa), com o sinal da direção. */
const migratedCompetence = 150_050 - 80_000 + 100_000 + 20_000 - 1_500 + 5_000 + 3_000 + 25_075 - 9_990 - 12_000;
const migratedCash = 150_050 + 40_000 + 10_000 + 5_000 - 12_000;

describeWithDatabase('F3-C3: financeiro antigo copiado para o razão (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let firstRun: { counts: Record<string, number>; notMigrated: Array<{ resource: string; id: string; code: string; reason: string }> };

  const sync = async (companyId: string) => (await admin.query('SELECT dz23_private.f3_sync_legacy_finance($1, $2) AS result', [tenantId, companyId])).rows[0].result;

  /**
   * F3-C5: desde o corte (20261203001900) vínculo de venda e pagamento de comissão novos exigem a parcela do razão.
   * Este teste semeia o estado de ANTES do corte (só o registro antigo); para isso as duas restrições saem só
   * durante a semente e voltam NOT VALID (como a C5 as deixa quando sobra vínculo antigo); depois que a
   * sincronização liga tudo, e na limpeza, voltam a ser validadas (como no banco migrado).
   */
  const C5_REQUIRED = [['sales_receivable_links', 'sales_receivable_links_fin_installment_required'], ['commission_payouts', 'commission_payouts_fin_installment_required']] as const;
  async function withoutC5Required(work: () => Promise<void>): Promise<void> {
    for (const [table, name] of C5_REQUIRED) await admin.query(`ALTER TABLE public.${table} DROP CONSTRAINT ${name}`);
    try {
      await work();
    } finally {
      for (const [table, name] of C5_REQUIRED) await admin.query(`ALTER TABLE public.${table} ADD CONSTRAINT ${name} CHECK (fin_installment_id IS NOT NULL) NOT VALID`);
    }
  }
  async function revalidateC5Required(): Promise<void> {
    for (const [table, name] of C5_REQUIRED) {
      const pending = await admin.query(`SELECT 1 FROM public.${table} WHERE fin_installment_id IS NULL LIMIT 1`);
      if (pending.rowCount === 0) await admin.query(`ALTER TABLE public.${table} VALIDATE CONSTRAINT ${name}`);
    }
  }

  async function asAppCommit(companyId: string, text: string, params: unknown[]): Promise<void> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      await app.query(text, params);
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  async function snapshot(): Promise<string> {
    const parts: unknown[] = [];
    for (const table of ['fin_documents', 'fin_installments', 'fin_allocations', 'fin_settlements', 'fin_ledger_entries', 'fin_categories', 'fin_cost_centers', 'fin_bank_accounts']) {
      const { rows } = await admin.query(`SELECT to_jsonb(t) - 'updated_at' - 'search_text' AS row FROM public.${table} AS t WHERE t.tenant_id = $1
        ORDER BY to_jsonb(t)::text`, [tenantId]);
      parts.push(table, rows.map((row) => row.row));
    }
    for (const [table, column] of [['sales_receivable_links', 'fin_installment_id'], ['commission_payouts', 'fin_installment_id'], ['pos_finance_ledger_entries', 'fin_installment_id']]) {
      parts.push(table, (await admin.query(`SELECT id::text, ${column}::text FROM public.${table} WHERE tenant_id = $1 ORDER BY id`, [tenantId])).rows);
    }
    return JSON.stringify(parts);
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-C3', 'active')", [tenantId, `tenant-f3c3-${tenantId}`]);
    for (const company of [companyA, companyB]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-C3', 'active')", [company, tenantId, `company-f3c3-${company}`]);
    }
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Maria Cliente C3', 'dono', 'dono', 'dono')`, [PARTY_A, tenantId, companyA]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço C3', $4, 200.00, 'dono')`,
      [ITEM_A, tenantId, companyA, `SKU-C3-${randomUUID()}`]);
    await admin.query('BEGIN');
    await admin.query(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'venda', 930001, 'confirmada', $4, '2026-11-01', 200.00, 200.00, 'user-vendedor', 'user-vendedor', 'user-vendedor')`, [SALE, tenantId, companyA, PARTY_A]);
    await admin.query(`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
      VALUES ($1, $2, $3, 1, $4, 'Serviço C3', 1, 200.00, 200.00)`, [tenantId, companyA, SALE, ITEM_A]);
    await admin.query('COMMIT');
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Lucas', 'user-lucas', 'teste:fixture')`, [LUCAS, tenantId, companyA]);
    // F5-L1 (antigo → novo): o turno entrava sem terminal (o gatilho da D1 o ligava ao "Caixa 1") e o app gravava o dinheiro
    // em reais; desde o corte, terminal_id é NOT NULL e o app grava só centavos (a coluna em reais é só leitura e o banco a
    // calcula). O registro antigo do financeiro (o que este teste copia) é o mesmo.
    const terminal = randomUUID();
    await admin.query("INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, 'Caixa F3-C3', 'F3C3', 'dono', 'dono')",
      [terminal, tenantId, companyA]);
    await asAppCommit(companyA, `INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at)
      VALUES ($1, $2, $3, $4, 'Operadora', 'aberto', 0, now())`, [REGISTER, tenantId, companyA, terminal]);
    await asAppCommit(companyA, `INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, client_id, discount_cents, subtotal_cents, total_cents, status)
      VALUES ($1, $2, $3, $4, $5, 0, 8000, 8000, 'concluida')`, [POS_SALE, tenantId, companyA, REGISTER, PARTY_A]);

    for (const record of legacy) {
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at, deleted_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6, '2026-11-26T12:00:00Z', '2026-11-28T12:00:00Z', $7)`,
        [record.id, tenantId, record.company, record.resource, JSON.stringify(record.data), record.createdBy ?? 'user-antigo', record.deleted ? '2026-11-27T12:00:00Z' : null]);
    }
    await withoutC5Required(async () => {
      for (const [installment, record] of [[1, R.venda1], [2, R.venda2]] as const) {
        await admin.query(`INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by)
          VALUES ($1, $2, $3, $4, $5, $6, 'user-vendedor')`, [tenantId, companyA, SALE, installment, record, `sales-effect-c3-${SALE}`]);
      }
      await admin.query(`INSERT INTO public.commission_payouts (id, tenant_id, company_id, salesperson_id, period_from, period_to, due_date, total, payable_record_id, status,
        idempotency_key, owner_id, created_by) VALUES ($1, $2, $3, $4, '2026-11-01', '2026-11-30', '2026-12-10', 15.00, $5, 'aberto', $6, 'user-lucas', 'dono')`,
      [PAYOUT, tenantId, companyA, LUCAS, R.comissao, `c3-payout-${PAYOUT}`]);
    });
    // F5-L1: o efeito do PDV em centavos inteiros (amount_cents); a coluna antiga em reais é calculada pelo banco.
    for (const [index, record, method, amountCents, status] of [[0, R.pdvDinheiro, 'dinheiro', 5000, 'paid'], [1, R.pdvFiado, 'fiado', 3000, 'receivable']] as const) {
      await admin.query(`INSERT INTO public.pos_finance_ledger_entries (id, tenant_id, company_id, sale_id, workspace_record_id, movement_type, payment_index, payment_method,
        amount_cents, status, effect_key, created_by) VALUES ($1, $2, $3, $4, $5, 'pos_sale', $6, $7, $8, $9, $10, 'operadora')`,
      [randomUUID(), tenantId, companyA, POS_SALE, record, index, method, amountCents, status, `pos-effect-c3-${POS_SALE}`]);
    }
    firstRun = await sync(companyA);
    const runB = await sync(companyB);
    await revalidateC5Required();
    // Evidência (opcional): o retorno das duas empresas, para guardar o JSON de contagens.
    if (process.env.F3_C3_COUNTS_OUT) writeFileSync(process.env.F3_C3_COUNTS_OUT, JSON.stringify({ companyA: firstRun, companyB: runB }, null, 2));
  }, 120_000);

  afterAll(async () => {
    await cleanup().catch((error: unknown) => console.error('limpeza F3-C3', error));
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.legacy_migration_reports WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.pos_finance_ledger_entries WHERE tenant_id = $1', [tenantId]);
    await asAppCommit(companyA, 'DELETE FROM public.pos_sales WHERE tenant_id = $1', [tenantId]);
    await asAppCommit(companyA, 'DELETE FROM public.pos_cash_registers WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.pos_terminals WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.commission_payouts WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
    await revalidateC5Required();
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      // FIX-CI-O12: a FK adiada fin_recurrence_runs -> fin_documents deixa evento pendente; sem isto o ALTER falha com
      // 'pending trigger events' e a limpeza para no meio (mesma solução de helpers/ledger-test-company.ts).
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    for (const table of ['salespeople', 'catalog_items', 'parties', 'fin_dre_layout_lines', 'fin_dre_layouts', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  it('contagens: 12 títulos, 13 parcelas (o mesmo id dos registros), 5 baixas, 11 categorias, 1 centro e 2 contas importadas', () => {
    expect(firstRun.counts).toMatchObject({ documents: 12, installments: 13, settlements: 5, categories: 11, costCenters: 1, bankAccounts: 2, source: 20, unchanged: 0 });
  });

  it('cada parcela tem o id do registro antigo; situação, pago e valor batem; o antigo ganhou a marca e nada foi apagado', async () => {
    const { rows } = await admin.query(`SELECT i.id::text, i.status, i.paid_cents::int AS paid, i.amount_cents::int AS amount, i.legacy_source, d.direction, d.origin
      FROM fin_installments AS i JOIN fin_documents AS d ON d.id = i.document_id WHERE i.tenant_id = $1 AND i.company_id = $2`, [tenantId, companyA]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(R.pago)).toMatchObject({ status: 'paga', paid: 150_050, amount: 150_050, direction: 'receber', origin: 'migracao', legacy_source: 'workspace' });
    expect(byId.get(R.aberto)).toMatchObject({ status: 'aberta', paid: 0, amount: 80_000, direction: 'pagar' });
    expect(byId.get(R.parcial)).toMatchObject({ status: 'parcial', paid: 40_000, amount: 100_000 });
    expect(byId.get(R.cancelado)).toMatchObject({ status: 'cancelada', paid: 0, amount: 20_000, direction: 'pagar' });
    expect(byId.get(R.excluido)).toMatchObject({ status: 'cancelada', paid: 0 });
    expect(byId.get(R.venda1)).toMatchObject({ status: 'paga', origin: 'venda' });
    expect(byId.get(R.venda2)).toMatchObject({ status: 'aberta', origin: 'venda' });
    expect(byId.get(R.comissao)).toMatchObject({ status: 'aberta', origin: 'comissao', direction: 'pagar', amount: 1500 });
    expect(byId.get(R.pdvDinheiro)).toMatchObject({ status: 'paga', origin: 'pdv', amount: 5000 });
    expect(byId.get(R.pdvFiado)).toMatchObject({ status: 'aberta', origin: 'pdv', amount: 3000 });
    expect(byId.get(R.agenteReceber)).toMatchObject({ status: 'aberta', direction: 'receber', amount: 25_075 });
    expect(byId.get(R.agentePagar)).toMatchObject({ status: 'aberta', direction: 'pagar', amount: 9990 });
    expect(byId.get(R.pagoPagar)).toMatchObject({ status: 'paga', direction: 'pagar', paid: 12_000 });
    for (const missing of [R.excluidoPago, R.naoNumerico, R.semVencimento, R.zero, R.negativo, R.semValor, R.vencimentoInvalido]) expect(byId.has(missing)).toBe(false);

    const agent = await admin.query(`SELECT d.party_id::text AS party, d.description FROM fin_installments AS i JOIN fin_documents AS d ON d.id = i.document_id WHERE i.id = $1`, [R.agenteReceber]);
    expect(agent.rows[0]).toEqual({ party: PARTY_A, description: 'Cobrança criada pelo agente' });
    const marks = await admin.query(`SELECT id::text, data ->> '__migratedTo' AS mark FROM workspace_records WHERE tenant_id = $1 AND company_id = $2 ORDER BY id`, [tenantId, companyA]);
    expect(marks.rows).toHaveLength(legacy.filter((record) => record.company === companyA).length);
    const marked = new Map(marks.rows.map((row) => [row.id, row.mark]));
    expect(marked.get(R.pago)).toBe('fin_installments');
    expect(marked.get(R.excluido)).toBe('fin_installments');
    expect(marked.get(CAT_REC)).toBe('fin_categories');
    expect(marked.get(CC_COMERCIAL)).toBe('fin_cost_centers');
    expect(marked.get(R.naoNumerico)).toBeNull();
  });

  it('categorias pelo uso (mesmo id), nome repetido renomeado, usada nos dois lados vira duas, só por nome vai para Importadas; centro e contas', async () => {
    const { rows } = await admin.query(`SELECT c.id::text, c.name, c.kind, c.dre_group, p.name AS parent FROM fin_categories AS c LEFT JOIN fin_categories AS p ON p.id = c.parent_id
      WHERE c.tenant_id = $1 AND c.company_id = $2 AND c.legacy_source = 'workspace'`, [tenantId, companyA]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(CAT_REC)).toMatchObject({ name: 'Consultoria antiga', kind: 'receita', dre_group: 'receita_bruta' });
    expect(byId.get(CAT_ALUGUEL)).toMatchObject({ name: 'Aluguel (importada)', kind: 'despesa', dre_group: 'despesas_operacionais' });
    expect(byId.get(CAT_BOTH)).toMatchObject({ name: 'Diversos', kind: 'receita' });
    const both = deterministicUuid('dz23:f3:legacy-finance-category:v1', [tenantId, companyA, CAT_BOTH, 'despesa']);
    expect(byId.get(both)).toMatchObject({ name: 'Diversos (despesa)', kind: 'despesa' });
    expect(byId.get(CAT_UNUSED)).toMatchObject({ kind: 'receita' });
    expect(rows.filter((row) => row.parent === 'Importadas (despesas)').map((row) => row.name).sort()).toEqual(['Energia', 'Sem categoria']);
    expect(rows.filter((row) => row.parent === 'Importadas (receitas)').map((row) => row.name).sort()).toEqual(['Sem categoria']);

    const allocation = async (record: string) => (await admin.query(`SELECT a.category_id::text AS category, a.cost_center_id::text AS center, c.system_key
      FROM fin_installments AS i JOIN fin_allocations AS a ON a.document_id = i.document_id JOIN fin_categories AS c ON c.id = a.category_id WHERE i.id = $1`, [record])).rows[0];
    expect(await allocation(R.pago)).toEqual({ category: CAT_REC, center: CC_COMERCIAL, system_key: null });
    expect(await allocation(R.pagoPagar)).toMatchObject({ category: both });
    expect(await allocation(R.parcial)).toMatchObject({ category: CAT_BOTH });
    expect(await allocation(R.venda1)).toMatchObject({ system_key: 'vendas_produtos' });
    expect(await allocation(R.comissao)).toMatchObject({ system_key: 'comissoes' });

    const centers = await admin.query(`SELECT id::text, name FROM fin_cost_centers WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyA]);
    expect(centers.rows).toEqual([{ id: CC_COMERCIAL, name: 'Comercial antigo' }]);
    const accounts = await admin.query(`SELECT id::text, name, opening_balance_cents::int AS opening, opening_date::text AS opened FROM fin_bank_accounts
      WHERE tenant_id = $1 AND company_id = $2 AND legacy_source = 'workspace' ORDER BY name`, [tenantId, companyA]);
    const itau = deterministicUuid('dz23:f3:legacy-finance-bank-account:v1', [tenantId, companyA, 'itau-1234']);
    expect(accounts.rows).toEqual(expect.arrayContaining([
      { id: ACCOUNT_RAW, name: `Conta importada (…${ACCOUNT_RAW.slice(-4)})`, opening: 0, opened: '2026-10-05' },
      { id: itau, name: 'Conta importada (…1234)', opening: 0, opened: '2026-11-10' },
    ]));
    const settlement = await admin.query(`SELECT bank_account_id::text AS account, paid_on::text AS paid_on, source, source_ref, method FROM fin_settlements WHERE installment_id = $1`, [R.pago]);
    expect(settlement.rows).toEqual([{ account: ACCOUNT_RAW, paid_on: '2026-10-05', source: 'migracao', source_ref: R.pago, method: 'outro' }]);
    // A conta padrão recebeu a baixa de 20/11 (antes da abertura): abertura antecipada, com aviso.
    const fallback = await admin.query(`SELECT opening_date::text AS opened FROM fin_bank_accounts WHERE tenant_id = $1 AND company_id = $2 AND is_default`, [tenantId, companyA]);
    expect(fallback.rows[0].opened <= '2026-11-20').toBe(true);
  });

  it('ids derivados iguais aos do TypeScript (deterministicUuid e ledger-postings.ts)', async () => {
    const documentId = deterministicUuid('dz23:f3:legacy-finance-document:v1', [tenantId, companyA, `registro:${R.pago}`]);
    const saleDocument = deterministicUuid('dz23:f3:legacy-finance-document:v1', [tenantId, companyA, `venda:${SALE}`]);
    const docs = await admin.query('SELECT i.id::text AS installment, i.document_id::text AS document FROM fin_installments AS i WHERE i.id = ANY($1::uuid[]) ORDER BY i.number',
      [[R.pago, R.venda1, R.venda2]]);
    expect(new Map(docs.rows.map((row) => [row.installment, row.document]))).toEqual(new Map([[R.pago, documentId], [R.venda1, saleDocument], [R.venda2, saleDocument]]));
    const settlementId = deterministicUuid('dz23:f3:legacy-finance-settlement:v1', [tenantId, companyA, R.pago]);
    const expected = [
      ...documentEntries({ document: { id: documentId, direction: 'receber', partyId: PARTY_A, competenceDate: '2026-10-05', description: 'Consultoria outubro' },
        allocations: [{ categoryId: CAT_REC, costCenterId: CC_COMERCIAL, amountCents: 150_050 }], actorId: 'sistema:migracao-f3-c3' }),
      ...settlementEntries({ document: { id: documentId, direction: 'receber', partyId: PARTY_A, competenceDate: '2026-10-05', description: 'Consultoria outubro' },
        allocations: [{ categoryId: CAT_REC, costCenterId: CC_COMERCIAL, amountCents: 150_050 }], installmentId: R.pago,
        settlement: { id: settlementId, paidOn: '2026-10-05', bankAccountId: ACCOUNT_RAW, principalCents: 150_050, fineCents: 0, interestCents: 0, discountCents: 0 },
        existing: [], categories: null, actorId: 'sistema:migracao-f3-c3' }),
    ].map((entry) => ({ id: entry.id, basis: entry.basis, amount: entry.amountCents, date: entry.entryDate, source: entry.sourceKind, description: entry.description }));
    const { rows } = await admin.query(`SELECT id::text, basis, amount_cents::int AS amount, entry_date::text AS date, source_kind AS source, description
      FROM fin_ledger_entries WHERE document_id = $1 ORDER BY basis DESC`, [documentId]);
    expect(rows).toEqual(expected);
    expect(FIN_ENTRY_ID_INFO).toBe('dz23:fin-entry:v1');
  });

  it('rodar duas vezes não duplica nem muda: mesmas linhas, mesmas contagens, tudo "sem mudança"', async () => {
    const before = await snapshot();
    const again = await sync(companyA);
    expect(await snapshot()).toBe(before);
    expect(again.counts).toMatchObject({ ...firstRun.counts, unchanged: 13, migratedNow: 0 });
    const notMigratedCodes = (list: typeof firstRun.notMigrated) => list.filter((item) => item.code !== 'aviso').map((item) => `${item.id}:${item.code}`).sort();
    expect(notMigratedCodes(again.notMigrated)).toEqual(notMigratedCodes(firstRun.notMigrated));
  });

  it('vínculos antigos ligados à parcela: venda (e continua travada pela origem), comissão e PDV', async () => {
    const links = await admin.query(`SELECT installment, workspace_record_id::text AS record, fin_installment_id::text AS fin FROM sales_receivable_links WHERE sale_id = $1 ORDER BY installment`, [SALE]);
    expect(links.rows).toEqual([{ installment: 1, record: R.venda1, fin: R.venda1 }, { installment: 2, record: R.venda2, fin: R.venda2 }]);
    const payout = await admin.query('SELECT payable_record_id::text AS record, fin_installment_id::text AS fin FROM commission_payouts WHERE id = $1', [PAYOUT]);
    expect(payout.rows).toEqual([{ record: R.comissao, fin: R.comissao }]);
    const pos = await admin.query(`SELECT payment_index, fin_installment_id::text AS fin FROM pos_finance_ledger_entries WHERE sale_id = $1 ORDER BY payment_index`, [POS_SALE]);
    expect(pos.rows).toEqual([{ payment_index: 0, fin: R.pdvDinheiro }, { payment_index: 1, fin: R.pdvFiado }]);
    const origins = await admin.query(`SELECT d.origin, d.origin_ref FROM fin_installments AS i JOIN fin_documents AS d ON d.id = i.document_id WHERE i.id = ANY($1::uuid[]) ORDER BY d.origin`,
      [[R.venda1, R.comissao, R.pdvFiado]]);
    expect(origins.rows).toEqual([{ origin: 'comissao', origin_ref: PAYOUT }, { origin: 'pdv', origin_ref: `${POS_SALE}:1` }, { origin: 'venda', origin_ref: SALE }]);

    // A venda lê as parcelas migradas pelo adaptador do razão (C1).
    const statuses = await createLedgerReceivablesAdapter(database, { now: () => new Date('2026-12-03T15:00:00.000Z') }).statusForSale(scopeA, SALE);
    expect(statuses.map((status) => [status.installment, status.status, status.amountCents])).toEqual([[1, 'paga', 10_000], [2, 'aberta', 10_000]]);

    // Cancelar pelo Financeiro (via API) é recusado: o título é da venda.
    const service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: transactionalFinanceAuditWriter() }));
    const error = await database.withTenantScope(scopeA, (tx) => service.cancelInstallments(tx, { actorId: 'dona', access: 'system', via: 'api' }, scopeA,
      { installmentIds: [R.venda2], reason: 'teste' })).then(() => null, (caught: unknown) => caught as { code?: string });
    expect(error?.code).toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
  });

  it('DRE (competência) e saldo (caixa) calculados pelo razão batem com a soma dos registros antigos migrados', async () => {
    const dre = await new DreService(postgresDreBackend(database)).report(scopeA, { costCenterIds: 'all', bankAccountIds: 'all' },
      { from: '2026-01', to: '2026-12', basis: 'competencia' });
    expect(dre.ledgerCheck).toMatchObject({ ledgerResultCents: migratedCompetence, differenceCents: 0 });
    const cash = await database.withTenantScope(scopeA, (tx) => new CashFlowService({ repository: new PostgresCashFlowRepository() }).balances(tx, scopeA,
      { bankAccountIds: 'all', costCenterIds: 'all', directions: { receber: {}, pagar: {} } }, { date: '2026-12-31' }));
    expect(cash.totalCents).toBe(migratedCash);
    expect(cash.partial).toBe(false);
  });

  it('não migrados e avisos no relatório, lidos pelo leitor da tela (rótulo pela descrição ou pelo cliente)', async () => {
    const codes = new Map(firstRun.notMigrated.filter((item) => item.code !== 'aviso').map((item) => [item.id, item.code]));
    expect(Object.fromEntries([R.excluidoPago, R.naoNumerico, R.semVencimento, R.zero, R.negativo, R.semValor, R.vencimentoInvalido].map((id) => [id, codes.get(id)]))).toEqual({
      [R.excluidoPago]: 'excluido_com_baixa', [R.naoNumerico]: 'valor_nao_numerico', [R.semVencimento]: 'vencimento_ausente', [R.zero]: 'valor_zero',
      [R.negativo]: 'valor_negativo', [R.semValor]: 'valor_ausente', [R.vencimentoInvalido]: 'vencimento_invalido',
    });
    expect([...codes.values()]).not.toContain('erro_banco');
    const warnings = new Map(firstRun.notMigrated.filter((item) => item.code === 'aviso').map((item) => [item.id, item.reason]));
    for (const id of [R.excluido, R.aberto, R.pagoPagar, CAT_BOTH, CAT_ALUGUEL, CAT_UNUSED]) expect(warnings.get(id), id).toMatch(/^Migrado, confira: /u);

    await admin.query('SELECT dz23_private.f3_c3_write_report($1, $2, $3::jsonb)', [tenantId, companyA, JSON.stringify(firstRun)]);
    await admin.query('SELECT dz23_private.f3_c3_write_report($1, $2, $3::jsonb)', [tenantId, companyB, JSON.stringify(await sync(companyB))]);
    const stored = await admin.query(`SELECT migration, not_migrated_count, counts ->> 'documents' AS documents FROM legacy_migration_reports WHERE tenant_id = $1 AND company_id = $2`,
      [tenantId, companyA]);
    expect(stored.rows).toEqual([{ migration: '20261203001000', not_migrated_count: firstRun.notMigrated.length, documents: '12' }]);

    const report = await postgresLegacyMigrationReportReader(database).read(scopeA);
    const item = (id: string) => report.items.find((entry) => entry.id === id);
    expect(item(R.naoNumerico)).toMatchObject({ resource: 'finance', label: 'Valor estranho' });
    expect(item(R.semVencimento)).toMatchObject({ label: 'Sem data' });
    expect(item(R.zero)).toMatchObject({ label: 'Zerado' });
    expect(item(R.excluidoPago)?.reason).toMatch(/excluído no sistema antigo/iu);
    expect(item(R.aberto)?.reason).toMatch(/^Migrado, confira: /u);
    const reportB = await postgresLegacyMigrationReportReader(database).read(scopeB);
    expect(reportB.items.filter((entry) => Object.values(R).includes(entry.id) && entry.id !== R.tituloB)).toEqual([]);
  });

  it('B não recebe nada da A (e vice-versa), e o app de B não enxerga os títulos migrados da A', async () => {
    const b = await admin.query(`SELECT i.id::text FROM fin_installments AS i WHERE i.tenant_id = $1 AND i.company_id = $2 AND i.legacy_source = 'workspace'`, [tenantId, companyB]);
    expect(b.rows).toEqual([{ id: R.tituloB }]);
    const crossed = await admin.query(`SELECT count(*)::int AS n FROM fin_installments AS i JOIN fin_documents AS d ON d.id = i.document_id
      WHERE i.tenant_id = $1 AND (i.company_id <> d.company_id OR (i.company_id = $2 AND i.id = $3))`, [tenantId, companyA, R.tituloB]);
    expect(crossed.rows[0].n).toBe(0);
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyB]);
      const seen = await app.query('SELECT id::text FROM fin_installments WHERE id = ANY($1::uuid[])', [[R.pago, R.venda1, R.tituloB]]);
      expect(seen.rows).toEqual([{ id: R.tituloB }]);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('erro de banco num título vira erro_banco (sem gravar aquele título) e o bloco da migração derruba tudo', async () => {
    const broken = randomUUID();
    const runBlock = readFileSync(resolve(import.meta.dirname, '../api/src/database/migration/scripts/20261203001000_f3_migra_financeiro_legado.sql'), 'utf8')
      .replace(/\r\n/gu, '\n');
    const start = runBlock.indexOf('DO $f3c3_run$');
    const doBlock = runBlock.slice(start, runBlock.indexOf('$f3c3_run$;', start) + '$f3c3_run$;'.length);
    expect(start).toBeGreaterThan(0);
    await admin.query('BEGIN');
    try {
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
        VALUES ($1, $2, $3, 'finance', '{"direction":"receber","description":"Quebra de propósito","amount":10,"dueAt":"2026-12-01"}'::jsonb, 'teste', 'teste')`,
      [broken, tenantId, companyA]);
      await admin.query(`CREATE FUNCTION pg_temp.c3_quebra() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.id = '${broken}'::uuid THEN RAISE EXCEPTION 'quebra de teste' USING ERRCODE = '23514'; END IF; RETURN NEW; END $$`);
      await admin.query('CREATE TRIGGER c3_quebra BEFORE INSERT ON public.fin_installments FOR EACH ROW EXECUTE FUNCTION pg_temp.c3_quebra()');
      await admin.query('SAVEPOINT antes');
      const result = await sync(companyA);
      expect(result.notMigrated).toEqual(expect.arrayContaining([expect.objectContaining({ id: broken, code: 'erro_banco', sqlstate: '23514' })]));
      expect((await admin.query('SELECT count(*)::int AS n FROM fin_documents WHERE id = $1', [
        deterministicUuid('dz23:f3:legacy-finance-document:v1', [tenantId, companyA, `registro:${broken}`])])).rows[0].n).toBe(0);
      await admin.query('ROLLBACK TO SAVEPOINT antes');
      const error = await admin.query(doBlock).then(() => null, (caught: { message?: string }) => caught);
      expect(error?.message).toBe('DZ23_F3_MIGRA_FINANCEIRO_LEGADO_DB_ERRORS');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('dz23_app não executa a cópia nem o relatório (42501)', async () => {
    for (const statement of ['SELECT dz23_private.f3_sync_legacy_finance($1, $2)', "SELECT dz23_private.f3_c3_write_report($1, $2, '{}'::jsonb)"]) {
      await app.query('BEGIN');
      try {
        const error = await app.query(statement, [tenantId, companyA]).then(() => null, (caught: { code?: string }) => caught);
        expect(error?.code, statement).toBe('42501');
      } finally {
        await app.query('ROLLBACK');
      }
    }
  });
});

describe('F3-C3: arquivo de integração carregado', () => {
  it('tem os fixtures de todos os formatos', () => {
    expect(legacy.filter((record) => record.resource === 'finance')).toHaveLength(21);
  });
});
