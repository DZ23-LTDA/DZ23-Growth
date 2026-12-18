import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CardReconciliationService, postgresCardReconBackend } from '../api/src/card-reconciliation/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PosFinanceLedgerService, postgresPosFinanceDeps, transactionalFinanceAuditWriter } from '../api/src/finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/setup.repository.js';
import { runDownAutocommitEachStatement, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { CardReconActorContext } from '../api/src/card-reconciliation/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';

/*
 * F5-D5 no Postgres real (migração 20261213000870_f5_conciliacao_cartoes.sql), banco descartável dz23_f5_d5, com o PDV, a
 * maquininha (D4) e o financeiro da F3 de verdade:
 *   - importar é idempotente também em corrida de DUAS conexões (mesmo arquivo = uma importação; o SHA-256 único decide);
 *   - casamento por NSU/autorização, parcelado, o 1 centavo da rota antiga (conciliado) e "sem par";
 *   - arquivo com número de cartão: recusado e NADA gravado; o banco também recusa (CHECK) em qualquer coluna de texto;
 *   - confirmar baixa o recebível do adquirente UMA vez (corrida de duas confirmações = um efeito): taxa como despesa na conta
 *     de cartões e líquido transferido para a conta do depósito, SEM segunda baixa no título do PDV (a conta de cartões zera);
 *     desfazer estorna tudo; pendências; corrida de duas rodadas de casamento;
 *   - isolamento por empresa e unidade, só inserção, guarda do casamento, nada apagado;
 *   - ciclo up → down → up (numa transação desfeita), down que recusa com dado e down comando a comando em autocommit.
 * Nenhuma transação fica aberta: toda abertura termina em COMMIT ou ROLLBACK.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000870_f5_conciliacao_cartoes.sql', scriptsDir));
const downSql = read(new URL('down/20261213000870_f5_conciliacao_cartoes.sql', scriptsDir));
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/adquirente/${name}`, import.meta.url)));
const fixtureText = (name: string) => readFileSync(new URL(`./fixtures/adquirente/${name}`, import.meta.url), 'utf8');

const tenantId = randomUUID();
const companies = { a: randomUUID(), b: randomUUID() };
const units = { a1: randomUUID(), a2: randomUUID(), b1: randomUUID() };
const suffix = randomUUID().replaceAll('-', '').slice(0, 6).toUpperCase();
const OWNER = 'financeiro-d5';
const NOW = new Date('2026-12-16T12:00:00.000Z');
const SALE_AT = '2026-12-10T15:00:00.000Z';
const TABLES = ['card_reconciliation_matches', 'card_acquirer_lines', 'card_acquirer_files'] as const;
let seq = 0;
const key = () => `chave-d5-${suffix}-${String(++seq).padStart(6, '0')}`;

type PgError = { code?: string; message?: string; constraint?: string; hint?: string };

describeWithDatabase('F5-D5: conciliação de cartões (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: CardReconciliationService<DatabaseTransaction>;
  const events: AuditEvent[] = [];
  const ids = { cardAccount: '', bank: '', terminalA1: '', terminalA2: '', shiftA1: '', shiftA2: '', sales: new Map<string, string>() };

  // A trilha de verdade, na MESMA transação da mudança (falhou → a mudança é desfeita junto).
  const auditWriter = transactionalFinanceAuditWriter();
  const ctx = (overrides: Partial<CardReconActorContext> = {}): CardReconActorContext => ({
    scope: { tenantId, companyId: companies.a, businessUnitIds: [units.a1, units.a2] }, actorId: OWNER, bankAccountIds: 'all',
    audit: async (event, transaction) => {
      if (!transaction) throw new Error('trilha sem transação');
      // Sem requisição HTTP aqui: o escopo do evento vem do servidor (o plugin usa a sessão da requisição).
      await auditWriter({ ...event, scope: { tenantId, companyId: companies.a } }, transaction, { actorId: OWNER, access: 'system', via: 'api' });
      events.push(event);
    },
    ...overrides,
  });
  const scopeA = { tenantId, companyId: companies.a, businessUnitIds: [units.a1, units.a2] };

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    service = new CardReconciliationService(postgresCardReconBackend(database), { now: () => NOW });
    await cleanup();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-D5', 'active')", [tenantId, `tenant-f5d5-${tenantId}`]);
    for (const [label, companyId] of Object.entries(companies)) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-D5', 'active')",
        [companyId, tenantId, `empresa-f5d5-${label}-${companyId}`]);
    }
    for (const [company, unitIds] of [[companies.a, [units.a1, units.a2]], [companies.b, [units.b1]]] as const) {
      await asApp(company, async () => {
        for (const [index, unit] of unitIds.entries()) {
          await app.query("INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 'teste:f5d5', now(), now())",
            [unit, tenantId, company, `U${index}${suffix}`, `Unidade SINTETICO ${index}`]);
          const terminal = randomUUID();
          const shift = randomUUID();
          await app.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
            VALUES ($1, $2, $3, $4, $5, $6, 'teste:f5d5', 'teste:f5d5')`, [terminal, tenantId, company, unit, `Terminal SINTETICO ${index}`, `CX${index}-${suffix}`]);
          await app.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount_cents, opened_at, created_by)
            VALUES ($1, $2, $3, $4, $5, 'Operadora SINTETICO', 'aberto', 0, now(), $6)`, [shift, tenantId, company, unit, terminal, OWNER]);
          if (company === companies.a) {
            if (index === 0) [ids.terminalA1, ids.shiftA1] = [terminal, shift];
            else [ids.terminalA2, ids.shiftA2] = [terminal, shift];
          }
        }
      }, { commit: true, units: [...unitIds] });
    }
    // Vendas do PDV que os arquivos SINTÉTICOS descrevem (10/12/2026, meio-dia em Brasília).
    await sale('S1', { unit: 'a1', method: 'debito', cents: 10_000, tef: ['000111', 'A11111', 'VISA'] });
    await sale('S2', { unit: 'a1', method: 'credito', cents: 10_001, installments: 3, tef: ['000222', 'B22222', 'MASTERCARD'] });
    // Rota antiga (chave sem pos-v2:): o PDV gravou 52,60 e a maquininha cobrou 52,61 (ADR-0008 §9).
    await sale('S3', { unit: 'a2', method: 'credito', cents: 5_260, legacy: true });
    await sale('S4', { unit: 'a1', method: 'debito', cents: 4_500, at: '2026-12-01T15:00:00.000Z' });
    await sale('S5', { unit: 'a1', method: 'debito', cents: 20_000, tef: ['000444', 'D44444', 'VISA'] });
    await sale('S6', { unit: 'a1', method: 'debito', cents: 3_000, tef: ['000555', 'E55555', 'VISA'] });
    await sale('SB', { unit: 'b1', method: 'debito', cents: 10_000, company: 'b' });
    // Financeiro da empresa A: conta de cartões do PDV e conta do depósito (abertas antes das vendas); taxa contratada.
    await database.withTenantScope(scopeA, async (tx) => {
      const setup = new DrizzleFinanceSetupRepository();
      await provisionFinanceDefaults(tx, { tenantId, companyId: companies.a });
      const card = await setup.saveBankAccount(tx, { tenantId, companyId: companies.a }, { name: 'Cartões SINTETICO', kind: 'pagamento', openingDate: '2026-01-01', openingBalanceCents: 0 }, OWNER);
      const bank = await setup.saveBankAccount(tx, { tenantId, companyId: companies.a }, { name: 'Banco SINTETICO', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, OWNER);
      await setup.saveSettings(tx, { tenantId, companyId: companies.a }, { posCardAccountId: card.id }, OWNER);
      [ids.cardAccount, ids.bank] = [card.id.toLowerCase(), bank.id.toLowerCase()];
    });
    await asApp(companies.a, () => app.query(`INSERT INTO public.pos_settings (tenant_id, company_id, card_fee_ppm, created_by)
      VALUES ($1, $2, $3::jsonb, 'teste:f5d5')`, [tenantId, companies.a, JSON.stringify({ debito: { VISA: 13_900, '*': 15_000 }, credito: { '*': 29_900 }, credito_parcelado: { '*': 34_900 } })]),
    { commit: true });
    // O PDV lançou a venda S1 no razão (F3-C2): título a receber PAGO na conta de cartões no dia da venda.
    await database.withTenantScope(scopeA, (tx) => new PosFinanceLedgerService(postgresPosFinanceDeps({ now: () => new Date(SALE_AT) })).recordSale({
      db: tx, tenantId, companyId: companies.a, saleId: ids.sales.get('S1')!, effectKey: `pdv-efeito-${suffix}`,
      payments: [{ method: 'debito', amount: 100 }], total: 100, actorId: OWNER,
    }));
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    // Nenhuma transação parada no servidor por este arquivo.
    const idle = await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'");
    expect(idle.rows[0].n).toBe(0);
    await app.end();
    await admin.end();
  });

  async function sale(label: string, input: { unit: 'a1' | 'a2' | 'b1'; method: 'debito' | 'credito'; cents: number; installments?: number; tef?: [string, string, string];
    legacy?: boolean; at?: string; company?: 'a' | 'b' }): Promise<void> {
    const company = companies[input.company ?? 'a'];
    const unit = units[input.unit];
    const id = randomUUID();
    await asApp(company, async () => {
      const shift = input.unit === 'a2' ? ids.shiftA2 : input.unit === 'a1' ? ids.shiftA1
        : String((await app.query('SELECT id::text AS id FROM public.pos_cash_registers WHERE tenant_id = $1 AND company_id = $2 LIMIT 1', [tenantId, company])).rows[0].id);
      const terminal = String((await app.query('SELECT terminal_id::text AS id FROM public.pos_cash_registers WHERE id = $1', [shift])).rows[0].id);
      await app.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, business_unit_id, discount_cents, subtotal_cents, total_cents, status, created_by, created_at)
        VALUES ($1, $2, $3, $4, $5, 0, $6, $6, 'concluida', $7, $8)`, [id, tenantId, company, shift, unit, input.cents, OWNER, input.at ?? SALE_AT]);
      await app.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount_cents, installments, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [randomUUID(), tenantId, company, id, input.method, input.cents, input.installments ? String(input.installments) : null, input.at ?? SALE_AT]);
      if (!input.legacy) {
        await app.query(`INSERT INTO public.pos_finalize_idempotency (id, tenant_id, company_id, business_unit_id, idempotency_key, fingerprint, created_by, created_at, sale_id)
          VALUES ($1, $2, $3, $4, $5, repeat('a', 64), $6, now(), $7)`, [randomUUID(), tenantId, company, unit, `pos-v2:${randomUUID()}:${randomUUID()}`, OWNER, id]);
      }
      if (input.tef) {
        const transaction = randomUUID();
        await app.query(`INSERT INTO public.pos_card_transactions (id, tenant_id, company_id, terminal_id, register_id, cart_ref, provider, method, installments, amount_cents,
            idempotency_key, request_fingerprint, created_by) VALUES ($1, $2, $3, $4, $5, $6, 'simulador', $7, $8, $9, $10, repeat('c', 64), $11)`,
        [transaction, tenantId, company, terminal, shift, `carrinho-d5-${randomUUID()}`, input.method, input.installments ?? 1, input.cents, `chave-tef-${randomUUID()}`, OWNER]);
        await app.query(`UPDATE public.pos_card_transactions SET status = 'aprovada', pending_operation = NULL, provider_ref = $2, nsu = $3, authorization_code = $4, brand = $5,
            sale_id = $6, version = version + 1 WHERE id = $1`, [transaction, `SIM-${suffix}-${label}`, input.tef[0], input.tef[1], input.tef[2], id]);
      }
    }, { commit: true, units: [unit] });
    ids.sales.set(label, id);
  }

  /** Apaga o que este arquivo gravou (o dono desliga FORCE e os gatilhos só nesta transação). */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of [...TABLES, 'pos_card_transactions']) {
        if ((await admin.query('SELECT to_regclass($1) IS NOT NULL AS present', [`public.${table}`])).rows[0].present) {
          await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
          await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
          await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
          await admin.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
          await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        }
      }
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    // O razão da F3, o PDV e os cadastros desta empresa sintética ficam no banco descartável (apagado no fim da tarefa).
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError & { statusCode?: number; details?: unknown }> {
    try {
      await promise;
    } catch (error) {
      return error as PgError & { statusCode?: number };
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(company: string, work: () => Promise<T>, options: { commit?: boolean; units?: string[] } = {}): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)",
        [tenantId, company, (options.units ?? [units.a1, units.a2]).join(',')]);
      const result = await work();
      await app.query(options.commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  const rows = (where: string, params: unknown[] = []) => asApp(companies.a, async () => (await app.query(`SELECT m.id::text AS id, m.state, m.rule, m.reasons, m.sale_id::text AS sale_id,
      m.business_unit_id::text AS unit, m.legacy_rounding, m.difference_cents::text AS difference, m.expected_gross_cents::text AS expected, l.nsu, l.kind, l.installment_number AS n,
      m.confirmed_at, m.undone_at, m.fee_document_id::text AS fee_document_id, m.transfer_id::text AS transfer_id
    FROM public.card_reconciliation_matches AS m JOIN public.card_acquirer_lines AS l ON l.id = m.line_id
    WHERE m.tenant_id = $${params.length + 1} AND (${where}) ORDER BY l.line_number, m.created_at, m.id`, [...params, tenantId])).rows);
  const accountSum = (account: string) => asApp(companies.a, async () => Number((await app.query(
    "SELECT COALESCE(sum(amount_cents), 0)::text AS total FROM public.fin_ledger_entries WHERE tenant_id = $1 AND company_id = $2 AND bank_account_id = $3 AND basis = 'caixa'",
    [tenantId, companies.a, account])).rows[0].total));

  it('importa o arquivo sintético em centavos e casa no Postgres: NSU/autorização, parcelado, 1 centavo da rota antiga e sem par', async () => {
    const result = await service.importFile(ctx(), { fileName: 'vendas-dia.SINTETICO.csv', bytes: fixture('vendas-dia.SINTETICO.csv') }, key());
    expect(result.summary).toEqual({ lines: 6, conciliado: 5, divergente: 0, semPar: 1, aguardando: 0, confirmados: 0 });
    const lines = await asApp(companies.a, async () => (await app.query(`SELECT nsu, installment_number AS n, gross_cents::text AS gross, mdr_fee_cents::text AS mdr, net_cents::text AS net
      FROM public.card_acquirer_lines WHERE tenant_id = $1 AND file_id = $2 ORDER BY line_number`, [tenantId, result.file.id])).rows);
    expect(lines).toEqual([
      { nsu: '000111', n: 1, gross: '10000', mdr: '139', net: '9861' }, { nsu: '000222', n: 1, gross: '3335', mdr: '116', net: '3219' },
      { nsu: '000222', n: 2, gross: '3333', mdr: '116', net: '3217' }, { nsu: '000222', n: 3, gross: '3333', mdr: '116', net: '3217' },
      { nsu: '000333', n: 1, gross: '5261', mdr: '157', net: '5104' }, { nsu: '000999', n: 1, gross: '7700', mdr: '107', net: '7593' },
    ]);
    const matches = await rows("l.kind = 'venda'");
    expect(matches.map((row) => [row.nsu, row.n, row.rule, row.state, row.expected])).toEqual([
      ['000111', 1, 'nsu_autorizacao', 'conciliado', '10000'], ['000222', 1, 'nsu_autorizacao', 'conciliado', '3335'], ['000222', 2, 'nsu_autorizacao', 'conciliado', '3333'],
      ['000222', 3, 'nsu_autorizacao', 'conciliado', '3333'], ['000333', 1, 'valor_data', 'conciliado', '5260'], ['000999', 1, 'sem_par', 'sem_par', null],
    ]);
    expect(matches[0]).toMatchObject({ sale_id: ids.sales.get('S1'), unit: units.a1 });
    expect(matches[4]).toMatchObject({ sale_id: ids.sales.get('S3'), unit: units.a2, legacy_rounding: true, difference: '1', reasons: ['arredondamento_rota_antiga'] });
    // Trilha gravada no banco, na transação de cada escrita (o ator e a área), sem dado de cartão.
    const audit = await asApp(companies.a, async () => (await app.query(`SELECT action, resource, actor_id, summary FROM public.audit_trail
      WHERE tenant_id = $1 AND action LIKE 'card_reconciliation.%' ORDER BY occurred_at, id`, [tenantId])).rows);
    expect(audit.map((row) => [row.action, row.resource, row.actor_id])).toEqual([
      ['card_reconciliation.file.imported', 'card_acquirer_files', OWNER], ['card_reconciliation.matched', 'card_acquirer_files', OWNER],
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/[0-9]{13,}/u);
  });

  it('o mesmo arquivo ao mesmo tempo por DUAS conexões = uma importação (o SHA-256 único decide); mesma chave em corrida → uma e a repetição', async () => {
    const input = { fileName: 'arquivo-com-divergencia.SINTETICO.csv', bytes: fixture('arquivo-com-divergencia.SINTETICO.csv') };
    const results = await Promise.allSettled([service.importFile(ctx(), input, key()), service.importFile(ctx(), input, key())]);
    expect(results.map((item) => (item.status === 'fulfilled' ? 'ok' : (item.reason as PgError).code)).sort()).toEqual(['CARD_FILE_ALREADY_IMPORTED', 'ok']);
    const same = key();
    const paid = { fileName: 'liquidacao-d30.SINTETICO.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv'), bankAccountId: ids.bank };
    const pair = await Promise.all([service.importFile(ctx(), paid, same), service.importFile(ctx(), paid, same)]);
    expect(pair.map((item) => item.replayed).sort()).toEqual([false, true]);
    expect(pair[0].file.id).toBe(pair[1].file.id);
    const counts = await asApp(companies.a, async () => (await app.query(`SELECT (SELECT count(*)::int FROM public.card_acquirer_files WHERE tenant_id = $1) AS files,
      (SELECT count(*)::int FROM public.card_acquirer_lines WHERE tenant_id = $1) AS lines`, [tenantId])).rows[0]);
    expect(counts).toEqual({ files: 3, lines: 12 });
    // Divergências do arquivo: taxa acima da contratada, cancelado só no adquirente e chargeback.
    const divergent = await rows("l.kind IN ('liquidacao', 'cancelamento', 'chargeback') AND l.nsu IN ('000444', '000555') OR l.kind = 'chargeback'");
    expect(divergent.map((row) => [row.nsu, row.kind, row.state, row.reasons])).toEqual([
      ['000444', 'liquidacao', 'divergente', ['taxa_acima_contratada']], ['000555', 'cancelamento', 'divergente', ['cancelado_no_adquirente']],
      ['000111', 'chargeback', 'divergente', ['chargeback']],
    ]);
  });

  it('arquivo com número de cartão: recusado inteiro e NADA gravado; o banco também recusa o cartão em toda coluna de texto (o mesmo detector)', async () => {
    const before = await asApp(companies.a, async () => (await app.query('SELECT (SELECT count(*) FROM public.card_acquirer_files WHERE tenant_id = $1)::int + (SELECT count(*) FROM public.card_acquirer_lines WHERE tenant_id = $1)::int AS n', [tenantId])).rows[0].n);
    const text = fixtureText('vendas-dia.SINTETICO.csv').replace('EC-SINTETICO-01;2026-12-10;000999', 'EC-SINTETICO-02;2026-12-10;4111 1111 1111 1111');
    const refused = await errorOf(service.importFile(ctx(), { fileName: 'cartao.csv', bytes: new TextEncoder().encode(text) }, key()));
    expect([refused.code, refused.statusCode]).toEqual(['CARD_FILE_CONTAINS_CARD_NUMBER', 422]);
    const after = await asApp(companies.a, async () => (await app.query('SELECT (SELECT count(*) FROM public.card_acquirer_files WHERE tenant_id = $1)::int + (SELECT count(*) FROM public.card_acquirer_lines WHERE tenant_id = $1)::int AS n', [tenantId])).rows[0].n);
    expect(after).toBe(before);
    const fileId = String((await asApp(companies.a, () => app.query('SELECT id::text AS id FROM public.card_acquirer_files WHERE tenant_id = $1 LIMIT 1', [tenantId]))).rows[0].id);
    const insertLine = (column: string, value: string) => asApp(companies.a, () => errorOf(app.query(`INSERT INTO public.card_acquirer_lines (id, tenant_id, company_id, file_id, line_number,
        kind, acquirer_document, merchant_code, sale_date, nsu, authorization_code, brand, method, installment_number, installments_total, gross_cents, mdr_fee_cents,
        advance_fee_cents, net_cents, expected_date, created_by)
      VALUES ($1, $2, $3, $4, 9999, 'venda', '12ABC345SINT20', $5, '2026-12-10', $6, $7, $8, 'debito', 1, 1, 100, 0, 0, 100, '2026-12-11', 'teste')`,
    [randomUUID(), tenantId, companies.a, fileId, column === 'merchant_code' ? value : 'EC-X', column === 'nsu' ? value : `N${seq}`, column === 'authorization_code' ? value : 'A1',
      column === 'brand' ? value : 'VISA'])));
    for (const [column, value] of [['nsu', '4111111111111111'], ['merchant_code', 'EC-4111-1111-1111-1111'], ['brand', 'VISA 4111 1111 1111 1111'],
      ['authorization_code', '5555555555554444']] as const) {
      const error = await insertLine(column, value);
      expect([error.code, error.constraint], column).toEqual(['23514', `card_acquirer_lines_${column === 'merchant_code' ? 'merchant' : column === 'authorization_code' ? 'authorization' : column}_check`]);
    }
    const name = await asApp(companies.a, () => errorOf(app.query(`INSERT INTO public.card_acquirer_files (id, tenant_id, company_id, acquirer_document, file_name, content_sha256, size_bytes,
      line_count, idempotency_key, request_fingerprint, created_by) VALUES ($1, $2, $3, '12ABC345SINT20', 'extrato 4111 1111 1111 1111.csv', repeat('e', 64), 10, 1, $4, repeat('f', 64), 'teste')`,
    [randomUUID(), tenantId, companies.a, key()])));
    expect([name.code, name.constraint]).toEqual(['23514', 'card_acquirer_files_name_check']);
    // O invólucro dá o mesmo que a função da D4 no corpus compartilhado (o banco e o serviço com UM corpus).
    const { casos } = JSON.parse(readFileSync(new URL('./fixtures/tef/cartao-corpus.SINTETICO.json', import.meta.url), 'utf8')) as { casos: Array<{ caso: string; texto: string; cartao: boolean }> };
    const wrong: string[] = [];
    for (const item of casos) {
      const found = (await app.query<{ found: boolean }>('SELECT dz23_private.f5_card_recon_contains_card_number($1) AS found', [item.texto])).rows[0]!.found;
      if (found !== item.cartao) wrong.push(item.caso);
    }
    expect(wrong).toEqual([]);
  });

  it('confirmar baixa o recebível UMA vez (corrida de duas = um efeito): taxa na conta de cartões, líquido transferido, sem 2ª baixa no título do PDV; desfazer estorna', async () => {
    const [liquidation] = await rows("l.kind = 'liquidacao' AND l.nsu = '000111'");
    const cardBefore = await accountSum(ids.cardAccount);
    expect(cardBefore).toBe(10_000);
    const preview = await service.confirmPreview(ctx(), [liquidation!.id]);
    expect(preview.items[0]).toMatchObject({ recordedCents: 10_000, netCents: 9_861, expenseCents: 139, cardAccountId: ids.cardAccount, bankAccountId: ids.bank, paidOn: '2026-12-11' });
    const race = await Promise.all([
      service.confirm(ctx(), { matchIds: [liquidation!.id], previewHash: preview.previewHash }),
      service.confirm(ctx(), { matchIds: [liquidation!.id], previewHash: preview.previewHash }),
    ]);
    expect(race.map((item) => item.replayed).sort()).toEqual([false, true]);
    const finance = await asApp(companies.a, async () => (await app.query(`SELECT d.direction, d.origin, d.total_cents::text AS total, c.system_key,
        (SELECT count(*)::int FROM public.fin_settlements AS s JOIN public.fin_installments AS i ON i.id = s.installment_id WHERE i.document_id = d.id AND s.kind = 'baixa') AS settlements
      FROM public.fin_documents AS d JOIN public.fin_allocations AS a ON a.document_id = d.id AND a.tenant_id = d.tenant_id JOIN public.fin_categories AS c ON c.id = a.category_id
      WHERE d.tenant_id = $1 AND d.origin_ref LIKE 'cartao-taxa:%'`, [tenantId])).rows);
    expect(finance).toEqual([{ direction: 'pagar', origin: 'pdv', total: '139', system_key: 'tarifas', settlements: 1 }]);
    const pdvSettlements = await asApp(companies.a, async () => Number((await app.query(`SELECT count(*)::int AS n FROM public.fin_settlements AS s
      JOIN public.fin_installments AS i ON i.id = s.installment_id JOIN public.fin_documents AS d ON d.id = i.document_id
      WHERE d.tenant_id = $1 AND d.origin = 'pdv' AND d.origin_ref = $2`, [tenantId, `${ids.sales.get('S1')}:0`])).rows[0].n));
    expect(pdvSettlements).toBe(1);
    expect([await accountSum(ids.cardAccount), await accountSum(ids.bank)]).toEqual([0, 9_861]);
    const transfers = await asApp(companies.a, async () => (await app.query('SELECT amount_cents::text AS amount, transfer_date::text AS on FROM public.fin_transfers WHERE tenant_id = $1', [tenantId])).rows);
    expect(transfers).toEqual([{ amount: '9861', on: '2026-12-11' }]);

    const undone = await service.undo(ctx(), liquidation!.id, { reason: 'Conferência apontou outra venda para este NSU.' });
    expect(undone.match.undoneAt).not.toBeNull();
    expect([await accountSum(ids.cardAccount), await accountSum(ids.bank)]).toEqual([10_000, 0]);
    const feeStatus = await asApp(companies.a, async () => (await app.query(`SELECT i.status FROM public.fin_installments AS i JOIN public.fin_documents AS d ON d.id = i.document_id
      WHERE d.tenant_id = $1 AND d.origin_ref LIKE 'cartao-taxa:%'`, [tenantId])).rows.map((row) => row.status));
    expect(feeStatus).toEqual(['cancelada']);
    // O par desfeito não volta sozinho: casar de novo deixa a linha "sem par".
    const fileId = String((await asApp(companies.a, () => app.query("SELECT file_id::text AS id FROM public.card_acquirer_lines WHERE tenant_id = $1 AND kind = 'liquidacao' AND nsu = '000111'", [tenantId]))).rows[0].id);
    await service.match(ctx(), fileId);
    const after = await rows("l.kind = 'liquidacao' AND l.nsu = '000111' AND m.undone_at IS NULL");
    expect(after.map((row) => [row.state, row.sale_id])).toEqual([['sem_par', null]]);
  });

  it('confirmar a parcela 1/3 com antecipação e o 1 centavo da rota antiga: despesa = registrado − líquido, ao centavo', async () => {
    const paid = await rows("l.kind = 'liquidacao' AND l.nsu IN ('000222', '000333') AND m.undone_at IS NULL");
    const preview = await service.confirmPreview(ctx(), paid.map((row) => row.id));
    const byNsu = new Map(preview.items.map((item) => [paid.find((row) => row.id === item.matchId)!.nsu, item]));
    expect(byNsu.get('000222')).toMatchObject({ recordedCents: 3_335, netCents: 3_169, expenseCents: 166 });
    expect(byNsu.get('000333')).toMatchObject({ recordedCents: 5_260, grossCents: 5_261, netCents: 5_104, expenseCents: 156 });
    // Prévia velha → 409 e nada muda.
    const stale = await errorOf(service.confirm(ctx(), { matchIds: paid.map((row) => row.id), previewHash: 'a'.repeat(64) }));
    expect(stale.code).toBe('CARD_RECONCILIATION_PREVIEW_STALE');
    await service.confirm(ctx(), { matchIds: paid.map((row) => row.id), previewHash: preview.previewHash });
    const fees = await asApp(companies.a, async () => (await app.query("SELECT total_cents::text AS total FROM public.fin_documents WHERE tenant_id = $1 AND origin_ref LIKE 'cartao-taxa:%' AND status = 'ativo' ORDER BY total_cents",
      [tenantId])).rows.map((row) => row.total));
    expect(fees).toEqual(['156', '166']);
  });

  it('pendências: linha sem venda ("sem par") e venda em cartão do PDV sem linha do adquirente depois do prazo', async () => {
    const pending = await service.pending(ctx(), { days: 3 });
    expect(pending).toMatchObject({ asOf: '2026-12-16', cutoffDate: '2026-12-13' });
    // S4 (01/12) e, no mesmo instante, S5 e S6 (10/12) — empate desfeito pelo id (ordem estável).
    expect(pending.salesWithoutLine.map((item) => item.saleId)).toEqual([ids.sales.get('S4'), ...[ids.sales.get('S5')!, ids.sales.get('S6')!].sort()]);
    expect(pending.unmatchedLines.map((item) => [item.line.kind, item.line.nsu]).sort()).toEqual([['liquidacao', '000111'], ['venda', '000999']]);
  });

  it('corrida de duas rodadas de casamento do mesmo arquivo: um casamento ativo por linha (índices únicos)', async () => {
    const result = await service.importFile(ctx(), {
      fileName: 'corrida.SINTETICO.csv',
      bytes: new TextEncoder().encode(`${fixtureText('vendas-dia.SINTETICO.csv').split('\n')[0]}\nvenda;12ABC345SINT20;EC-SINTETICO-01;2026-12-10;000666;F66666;VISA;debito;1;1;66.00;0.92;0.00;65.08;2026-12-11;;\n`),
    }, key());
    expect(result.summary).toMatchObject({ semPar: 1 });
    await sale('S7', { unit: 'a1', method: 'debito', cents: 6_600, tef: ['000666', 'F66666', 'VISA'] });
    await Promise.allSettled([service.match(ctx(), result.file.id), service.match(ctx(), result.file.id), service.match(ctx(), result.file.id)]);
    const active = await rows("l.nsu = '000666' AND m.undone_at IS NULL");
    expect(active.map((row) => [row.state, row.sale_id])).toEqual([['conciliado', ids.sales.get('S7')]]);
  });

  it('isolamento: B não lê nem grava da A; unidade fora do alcance não vê (404 igual ao inexistente); só inserção; guarda; nada apagado', async () => {
    const asB = <T>(work: () => Promise<T>) => asApp(companies.b, work, { units: [units.b1] });
    for (const table of TABLES) expect(Number((await asB(() => app.query(`SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`, [tenantId]))).rows[0].n), table).toBe(0);
    const [unitMatch] = await rows(`m.business_unit_id = $1 AND m.undone_at IS NULL`, [units.a2]);
    const other = await errorOf(service.getMatch(ctx({ scope: { tenantId, companyId: companies.a, businessUnitIds: [units.a1] } }), unitMatch!.id));
    const unknown = await errorOf(service.getMatch(ctx({ scope: { tenantId, companyId: companies.a, businessUnitIds: [units.a1] } }), randomUUID()));
    expect([other.code, other.message]).toEqual([unknown.code, unknown.message]);
    expect(Number((await asApp(companies.a, () => app.query('SELECT count(*)::int AS n FROM public.card_reconciliation_matches WHERE id = $1', [unitMatch!.id]), { units: [] })).rows[0].n)).toBe(0);
    expect((await errorOf(service.getMatch({ ...ctx(), scope: { tenantId, companyId: companies.b, businessUnitIds: [units.b1] } }, unitMatch!.id))).code).toBe('CARD_RECONCILIATION_MATCH_NOT_FOUND');
    // FIX-O5 H-12: B grava apontando LITERALMENTE para uma linha da A (id lido na sessão da A): a FK composta (empresa + linha)
    // não acha a linha na empresa B e recusa; nada é gravado (conferido sem RLS, pelo dono, numa transação desfeita).
    const lineOfA = String((await asApp(companies.a, () => app.query("SELECT id::text AS id FROM public.card_acquirer_lines WHERE tenant_id = $1 AND kind = 'venda' ORDER BY line_number LIMIT 1",
      [tenantId]))).rows[0].id);
    const countForB = async () => {
      await admin.query('BEGIN');
      try {
        await admin.query('ALTER TABLE public.card_reconciliation_matches NO FORCE ROW LEVEL SECURITY');
        return Number((await admin.query('SELECT count(*)::int AS n FROM public.card_reconciliation_matches WHERE tenant_id = $1 AND company_id = $2', [tenantId, companies.b])).rows[0].n);
      } finally {
        await admin.query('ROLLBACK');
      }
    };
    expect(await countForB()).toBe(0);
    const foreign = await asB(() => errorOf(app.query(`INSERT INTO public.card_reconciliation_matches (id, tenant_id, company_id, line_id, kind, installment_number, rule, state, confidence, created_by)
      VALUES ($1, $2, $3, $4, 'venda', 1, 'sem_par', 'sem_par', 0, 'invasor')`, [randomUUID(), tenantId, companies.b, lineOfA])));
    expect(['23503', '42501'], `${foreign.code} ${foreign.constraint ?? ''} ${foreign.hint ?? ''}`).toContain(foreign.code);
    // B também não grava em nome da A (WITH CHECK da política da empresa).
    const inNameOfA = await asB(() => errorOf(app.query(`INSERT INTO public.card_reconciliation_matches (id, tenant_id, company_id, line_id, kind, installment_number, rule, state, confidence, created_by)
      VALUES ($1, $2, $3, $4, 'venda', 1, 'sem_par', 'sem_par', 0, 'invasor')`, [randomUUID(), tenantId, companies.a, lineOfA])));
    expect(inNameOfA.code, `${inNameOfA.code} ${inNameOfA.hint ?? ''}`).toBe('42501');
    expect(await countForB()).toBe(0);
    // Só inserção: o app não tem UPDATE/DELETE no arquivo e na linha (42501); o gatilho recusa até o dono.
    for (const table of ['card_acquirer_files', 'card_acquirer_lines']) {
      expect((await asApp(companies.a, () => errorOf(app.query(`UPDATE public.${table} SET created_by = 'x' WHERE tenant_id = $1`, [tenantId])))).code, table).toBe('42501');
      expect((await asApp(companies.a, () => errorOf(app.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId])))).code, table).toBe('42501');
      await admin.query('BEGIN');
      try {
        await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
        const byOwner = await errorOf(admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]));
        expect([byOwner.code, byOwner.hint], table).toEqual(['42501', 'DZ23_CARD_RECONCILIATION_APPEND_ONLY']);
      } finally {
        await admin.query('ROLLBACK');
      }
    }
    // Casamento: resultado imutável, desfeito congela, nada apagado (até o dono).
    const [match] = await rows("m.state = 'conciliado' AND m.undone_at IS NULL AND m.confirmed_at IS NULL");
    const immutable = await asApp(companies.a, () => errorOf(app.query("UPDATE public.card_reconciliation_matches SET state = 'divergente', version = version + 1 WHERE id = $1", [match!.id])));
    expect(immutable.code).toBe('42501');
    const [undone] = await rows('m.undone_at IS NOT NULL');
    const frozen = await asApp(companies.a, () => errorOf(app.query("UPDATE public.card_reconciliation_matches SET undo_reason = 'Outro motivo para trocar', version = version + 1 WHERE id = $1", [undone!.id])));
    expect([frozen.code, frozen.hint]).toEqual(['42501', 'DZ23_CARD_RECONCILIATION_IMMUTABLE']);
    const version = await asApp(companies.a, () => errorOf(app.query("UPDATE public.card_reconciliation_matches SET updated_by = 'x' WHERE id = $1", [match!.id])));
    expect([version.code, version.hint]).toEqual(['23514', 'DZ23_CARD_RECONCILIATION_VERSION']);
    expect((await asApp(companies.a, () => errorOf(app.query('DELETE FROM public.card_reconciliation_matches WHERE id = $1', [match!.id])))).code).toBe('42501');
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.card_reconciliation_matches NO FORCE ROW LEVEL SECURITY');
      const byOwner = await errorOf(admin.query('DELETE FROM public.card_reconciliation_matches WHERE id = $1', [match!.id]));
      expect([byOwner.code, byOwner.hint]).toEqual(['42501', 'DZ23_CARD_RECONCILIATION_NO_DELETE']);
    } finally {
      await admin.query('ROLLBACK');
    }
    // Nasce sem confirmação e com a unidade da VENDA (quem grava não escolhe).
    const line = String((await asApp(companies.a, () => app.query("SELECT id::text AS id FROM public.card_acquirer_lines WHERE tenant_id = $1 AND nsu = '000999' AND kind = 'venda'", [tenantId]))).rows[0].id);
    const forged = await asApp(companies.a, () => errorOf(app.query(`INSERT INTO public.card_reconciliation_matches (id, tenant_id, company_id, line_id, kind, installment_number, rule, state,
      confidence, confirmed_at, created_by) VALUES ($1, $2, $3, $4, 'venda', 1, 'sem_par', 'sem_par', 0, now(), 'x')`, [randomUUID(), tenantId, companies.a, line])));
    expect(forged.hint).toBe('DZ23_CARD_RECONCILIATION_INSERT_INVALID');
  });

  it('ciclo up → down → up (desfeito no fim); o down recusa com dado — também comando a comando e em autocommit — e nada muda', async () => {
    const snapshot = async () => (await admin.query(`SELECT (SELECT count(*) FROM pg_class WHERE relname IN ('card_acquirer_files', 'card_acquirer_lines', 'card_reconciliation_matches'))::int AS tables,
      (SELECT count(*) FROM pg_proc WHERE proname LIKE 'f5_card_recon%')::int AS functions`)).rows[0];
    const before = await snapshot();
    expect(before).toEqual({ tables: 3, functions: 5 });
    // Com dado: comando a comando no psql sem BEGIN (o marcador fica noutra transação) e em autocommit, cada comando sozinho.
    const split = await runDownStatementByStatement(admin, downSql);
    expect(split.message).toMatch(/DZ23_F5_CARTOES_DOWN_NOT_IN_TRANSACTION/u);
    const autocommit = await runDownAutocommitEachStatement(admin, downSql);
    expect(autocommit.map((error) => error.message).join('|')).toMatch(/DZ23_F5_CARTOES_DOWN_NOT_IN_TRANSACTION/u);
    expect(await snapshot()).toEqual(before);
    // Em transação, com dado: recusa com a contagem.
    await admin.query('BEGIN');
    try {
      const refused = await errorOf(admin.query(downSql));
      expect(refused.message).toMatch(/^DZ23_F5_CARTOES_DOWN_HAS_ROWS:\d+/u);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await snapshot()).toEqual(before);
    // Sem dado (só nesta transação): down tira tudo e o up volta igual.
    await admin.query('BEGIN');
    try {
      for (const table of TABLES) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
        await admin.query(`DELETE FROM public.${table}`);
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
      await admin.query(downSql);
      expect(await snapshot()).toEqual({ tables: 0, functions: 0 });
      expect((await admin.query("SELECT to_regprocedure('dz23_private.f5_contains_card_number(text)') IS NOT NULL AS kept")).rows[0].kept).toBe(true);
      await admin.query(upSql);
      expect(await snapshot()).toEqual(before);
      for (const table of TABLES) {
        expect((await admin.query(`SELECT relrowsecurity AS r, relforcerowsecurity AS f FROM pg_class WHERE oid = 'public.${table}'::regclass`)).rows[0], table).toEqual({ r: true, f: true });
      }
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await snapshot()).toEqual(before);
    expect(Number((await asApp(companies.a, () => app.query('SELECT count(*)::int AS n FROM public.card_acquirer_files WHERE tenant_id = $1', [tenantId]))).rows[0].n)).toBeGreaterThan(0);
  });
});
