import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { FiscalAccountingRecorder, postgresEstablishmentTimeZones } from '../api/src/accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DreService, postgresDreBackend } from '../api/src/finance/dre/dre.service.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId, financeSystemCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  PostgresSettlementLinkRepository,
  SettlementLinkConsumer,
  computeSettlementLink,
  postgresFiscalFinanceContract,
  postgresSettlementConsumerBackend,
} from '../api/src/fiscal/settlement/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { businessToday } from '../shared/src/finance.js';
import { awayFromMidnight } from './helpers/away-from-midnight.js';
import { ALL } from './helpers/dre-service-contract.js';
import { validEnv } from './helpers/env.js';
import { runRoundsUntil } from './helpers/event-rounds.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { FiscalDocumentFact } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { FiscalDocumentV2 } from '../api/src/fiscal/issuance/index.js';

await awayFromMidnight();

/*
 * F4-H4 no Postgres real (banco descartável dz23_f4_f3h4, todas as migrações até a 20261210001371), como dz23_app:
 *   - a migração: baixa sem caixa só nas fontes retencao/devolucao (e sem conta, sem encargos), categoria de sistema criada
 *     pela função do banco só para a empresa da transação, vínculo com CHECKs de estado/diferença/split e RLS (B não lê nem grava);
 *   - o contrato de ponta a ponta: nota autorizada (emissão da D4 com dublês do provedor) ligada à venda → retenção no título
 *     pela porta da F3 (baixa sem caixa, finance.withholding.recorded no log com o gatilho do banco) → baixa do líquido →
 *     cursor fiscal-liquidacao deixa o vínculo conferido → DRE por competência bate com o razão (differenceCents = 0) →
 *     cancelamento estorna a retenção (finance.withholding.reversed ligado ao original) e o vínculo fica divergente;
 *   - devolução: abatimento na parcela aberta e crédito do cliente (um por nota, índice único).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const auditRequest = { id: 'req-f4-h4', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const SALE_ACTOR: FinanceActor = { actorId: 'sistema:venda-SINTETICO', access: 'system', via: 'venda' };
const API_ACTOR: FinanceActor = { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' };
type Scope = { tenantId: string; companyId: string; establishmentId: string };

type PgFailure = { code?: string; constraint?: string; hint?: string; cause?: PgFailure };
async function refusal(promise: Promise<unknown>): Promise<{ code?: string; constraint?: string; hint?: string } | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    let current = error as PgFailure | undefined;
    for (let depth = 0; current && depth < 6; depth += 1) {
      if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) {
        return { code: current.code, ...(current.constraint ? { constraint: current.constraint } : {}), ...(current.hint ? { hint: current.hint } : {}) };
      }
      current = current.cause;
    }
    throw error;
  }
}

describeWithDatabase('F4-H4: contrato F3↔F4 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let audit: AuditTrailService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let contract: ReturnType<typeof postgresFiscalFinanceContract>;
  let companyA: Scope;
  let companyB: Scope;
  let seq = 0;
  /** Snapshot do cálculo com ISS retido SINTETICO (o motor tem testes próprios). */
  let withheldIss = 500;

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-H4', 'active')",
      [companyId, tenantId, `company-f4h4-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-h4') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    const scope = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  /** Nota autorizada pela emissão da D4 (provedor dublê, simulação) e a venda dela (fiscal_document_origins). */
  async function authorizedNote(scope: Scope, saleId: string, totals?: FiscalDocumentV2['totals']): Promise<FiscalDocumentFact> {
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type, ++seq);
    const calculations = new PostgresTaxCalculationRepository();
    const composer = fakeComposer();
    const composed = { ...composer, compose: async (...args: Parameters<typeof composer.compose>) => ({ ...await composer.compose(...args), ...(totals ? { totals } : {}) }) };
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer: composed, calculations, providers: fakeResolver(provider),
      quota: fakeQuota(), clock: { now: () => new Date('2026-12-10T15:00:00.000Z') },
      accounting: new FiscalAccountingRecorder({ calculations, timeZones: postgresEstablishmentTimeZones }),
    });
    const { document } = await issuance.issue({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined },
      { origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId: scope.establishmentId, previewHash: composer.previewHash(), idempotencyKey: `chave-f4h4-${randomUUID()}` });
    await admin.query(`INSERT INTO fiscal_document_origins (tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, total_cents, created_by)
      VALUES ($1, $2, $3, 'venda', $4::text, $5::uuid, $6, 'teste:f4-h4')`, [scope.tenantId, scope.companyId, document.id, saleId, saleId, document.totals.documentCents]);
    return factOf(document);
  }

  const factOf = (document: FiscalDocumentV2): FiscalDocumentFact => ({
    id: document.id, establishmentId: document.establishmentId, environment: document.environment, type: document.type, purpose: document.purpose,
    origin: document.origin, accessKey: document.accessKey, factDate: document.factDate, calculationId: document.calculationId,
    totals: { documentCents: document.totals.documentCents }, referencedDocumentId: document.referencedDocumentId,
  });

  async function saleTitle(scope: Scope, saleId: string, installments: number[]) {
    const total = installments.reduce((sum, value) => sum + value, 0);
    return database.withTenantScope(scope, (tx) => ledger.createDocument(tx, SALE_ACTOR, scope, {
      direction: 'receber', description: 'Venda SINTETICO F4-H4', competenceDate: '2026-12-10', origin: 'venda', originRef: saleId, ownerId: 'dono-1',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: total }],
      installments: installments.map((amountCents, index) => ({ dueDate: `2027-0${index + 1}-10`, amountCents })), idempotencyKey: `venda-f4h4-${saleId}`,
    }));
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const ledgerAudit = (event: Parameters<AuditTrailService['recordInTransaction']>[1], tx: DatabaseTransaction, actor: FinanceActor) =>
      audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: ledgerAudit }));
    contract = postgresFiscalFinanceContract({
      audit: ledgerAudit,
      calculations: { get: async () => ({ result: { items: [{ taxes: [{ taxKind: 'iss', amountCents: withheldIss, informative: false, withheld: true }] }] } }) },
    });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-H4', 'active')", [tenantId, `tenant-f4h4-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('migração: baixa sem caixa só em retencao/devolucao, sem conta e sem encargos (o banco recusa o resto)', async () => {
    const saleId = randomUUID();
    const view = await saleTitle(companyA, saleId, [10_000]);
    const installmentId = view.installments[0]!.id;
    const insert = (source: string, bank: string | null, fine = 0) => database.withTenantScope(companyA, (tx) => tx.execute(sql`INSERT INTO public.fin_settlements
      (id, tenant_id, company_id, installment_id, kind, paid_on, bank_account_id, principal_cents, fine_cents, total_cents, method, source, created_by)
      VALUES (${randomUUID()}::uuid, ${companyA.tenantId}, ${companyA.companyId}, ${installmentId}::uuid, 'baixa', '2026-12-20', ${bank}::uuid, 100, ${fine}, ${100 + fine}, 'outro',
        ${source}, 'teste')`));
    expect(await refusal(insert('retencao', defaultBankAccountId(companyA)))).toMatchObject({ code: '23514', constraint: 'fin_settlements_cash_account_check' });
    expect(await refusal(insert('manual', null))).toMatchObject({ code: '23514', constraint: 'fin_settlements_cash_account_check' });
    expect(await refusal(insert('devolucao', null, 10))).toMatchObject({ code: '23514', constraint: 'fin_settlements_no_cash_amounts_check' });
    expect(await refusal(insert('inventada', defaultBankAccountId(companyA)))).toMatchObject({ code: '23514', constraint: 'fin_settlements_source_check' });
  });

  it('migração: categoria de sistema só pela função do banco e só para a empresa da transação', async () => {
    const created = await database.withTenantScope(companyA, (tx) => tx.execute(sql`SELECT dz23_private.f4_finance_system_category(${companyA.tenantId}, ${companyA.companyId}, 'impostos_retidos')::text AS id`));
    expect((created.rows[0] as { id: string }).id).toBe(financeSystemCategoryId(companyA, 'impostos_retidos'));
    const again = await database.withTenantScope(companyA, (tx) => tx.execute(sql`SELECT dz23_private.f4_finance_system_category(${companyA.tenantId}, ${companyA.companyId}, 'impostos_retidos')::text AS id`));
    expect((again.rows[0] as { id: string }).id).toBe(financeSystemCategoryId(companyA, 'impostos_retidos'));
    expect(await refusal(database.withTenantScope(companyB, (tx) => tx.execute(sql`SELECT dz23_private.f4_finance_system_category(${companyA.tenantId}, ${companyA.companyId}, 'impostos_retidos')`))))
      .toMatchObject({ code: '42501' });
    expect(await refusal(database.withTenantScope(companyA, (tx) => tx.execute(sql`SELECT dz23_private.f4_finance_system_category(${companyA.tenantId}, ${companyA.companyId}, 'qualquer')`))))
      .toMatchObject({ code: '22023' });
    expect(await refusal(database.withTenantScope(companyA, (tx) => tx.execute(sql`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, system_key, created_by)
      VALUES (${randomUUID()}::uuid, ${companyA.tenantId}, ${companyA.companyId}, 'Falsa SINTETICO', 'despesa', 'deducoes', 'devolucoes_notas', 'intruso')`)))).toMatchObject({ code: '42501' });
  });

  it('contrato de ponta a ponta: retenção → baixa do líquido → conferido → DRE por competência = razão → cancelamento estorna', async () => {
    withheldIss = 500;
    const saleId = randomUUID();
    const title = await saleTitle(companyA, saleId, [10_000]);
    const fact = await authorizedNote(companyA, saleId);
    const outcome = await database.withTenantScope(companyA, (tx) => contract.settlement.onAuthorized(tx, companyA, fact));
    expect(outcome).toMatchObject({ withholding: 'registrada', links: 1 });
    const installment = await admin.query('SELECT paid_cents::int AS paid, status FROM fin_installments WHERE id = $1', [title.installments[0]!.id]);
    expect(installment.rows).toEqual([{ paid: 500, status: 'parcial' }]);
    const withheld = await admin.query(`SELECT basis, amount_cents::int AS amount, bank_account_id, category_id::text AS category FROM fin_ledger_entries
      WHERE document_id = $1 AND source_kind = 'retencao'`, [title.document.id]);
    expect(withheld.rows).toEqual([{ basis: 'competencia', amount: -500, bank_account_id: null, category: financeSystemCategoryId(companyA, 'impostos_retidos') }]);
    const recorded = await admin.query(`SELECT id::text AS id, event_type, total_cents::int AS total FROM accounting_events
      WHERE tenant_id = $1 AND company_id = $2 AND event_type = 'finance.withholding.recorded' AND payload -> 'refs' ->> 'fiscalDocumentId' = $3`,
    [companyA.tenantId, companyA.companyId, fact.id]);
    expect(recorded.rows).toEqual([{ id: expect.any(String), event_type: 'finance.withholding.recorded', total: -500 }]);
    // Repetir o fato (reconsulta) não retém de novo.
    await database.withTenantScope(companyA, (tx) => contract.settlement.onAuthorized(tx, companyA, fact));
    expect((await admin.query('SELECT paid_cents::int AS paid FROM fin_installments WHERE id = $1', [title.installments[0]!.id])).rows).toEqual([{ paid: 500 }]);

    const today = businessToday();
    await database.withTenantScope(companyA, (tx) => ledger.settle(tx, API_ACTOR, companyA, {
      installmentId: title.installments[0]!.id, paidOn: today, bankAccountId: defaultBankAccountId(companyA), method: 'pix', principalCents: 9_500, fineCents: 0,
      interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-f4h4-${saleId}`,
    }));
    const consumer = new SettlementLinkConsumer({ backend: postgresSettlementConsumerBackend(database), service: contract.settlement });
    // FIX-O21B (T-O20-04): o cursor lê o retrato do servidor inteiro; escrita em outro banco atrasa o evento uma rodada. Espera o estado
    // (algum título reconferido), em quantas rodadas forem precisas.
    const settled = await runRoundsUntil(() => consumer.run(companyA), (round) => round.recomputed >= 1);
    expect(settled.last.recomputed).toBeGreaterThanOrEqual(1);
    const links = new PostgresSettlementLinkRepository();
    const [link] = await database.withTenantScope(companyA, (tx) => links.listByFiscalDocument(tx, companyA, fact.id));
    expect(link).toMatchObject({ financeDocumentId: title.document.id, grossCents: 10_000, expectedNetCents: 9_500, settledCents: 9_500, differenceCents: 0, state: 'conferido',
      splitStatus: 'pendente_norma', segregatedIbsCents: null, contractVersion: 'fiscal-finance-contract:v1', withheld: { iss: 500 } });
    expect(await consumer.run(companyA)).toMatchObject({ events: 0, recomputed: 0 });

    // DRE por competência do mês da retenção = soma das linhas de competência do razão no mês (differenceCents = 0).
    const dre = new DreService(postgresDreBackend(database));
    const report = await dre.report(companyA, ALL, { basis: 'competencia', from: '2026-12', to: '2026-12' });
    expect(report.ledgerCheck.differenceCents).toBe(0);
    expect(report.unclassified.totalCents).toBe(0);

    // Cancelamento: estorna a retenção (evento ligado ao original); o título continua ativo; o vínculo vai a divergente.
    await database.withTenantScope(companyA, (tx) => contract.settlement.onCancelled(tx, companyA, fact));
    const reversed = await admin.query(`SELECT reversal_of::text AS reversal_of FROM accounting_events WHERE tenant_id = $1 AND company_id = $2
      AND event_type = 'finance.withholding.reversed' AND payload -> 'refs' ->> 'fiscalDocumentId' = $3`, [companyA.tenantId, companyA.companyId, fact.id]);
    expect(reversed.rows).toEqual([{ reversal_of: recorded.rows[0].id }]);
    const document = await admin.query('SELECT status FROM fin_documents WHERE id = $1', [title.document.id]);
    expect(document.rows).toEqual([{ status: 'ativo' }]);
    const [after] = await database.withTenantScope(companyA, (tx) => links.listByFiscalDocument(tx, companyA, fact.id));
    expect(after).toMatchObject({ state: 'divergente', reason: 'nota_cancelada' });
  }, 30_000);

  it('retenção maior que o aberto: nada gravado no financeiro e o vínculo fica em conferência (retencao_pendente)', async () => {
    withheldIss = 20_000;
    const saleId = randomUUID();
    const title = await saleTitle(companyA, saleId, [10_000]);
    const fact = await authorizedNote(companyA, saleId);
    const outcome = await database.withTenantScope(companyA, (tx) => contract.settlement.onAuthorized(tx, companyA, fact));
    expect(outcome).toMatchObject({ withholding: 'pendente_conferencia', code: 'FINANCE_WITHHOLDING_EXCEEDS_OPEN' });
    expect((await admin.query('SELECT paid_cents::int AS paid FROM fin_installments WHERE id = $1', [title.installments[0]!.id])).rows).toEqual([{ paid: 0 }]);
    const [link] = await database.withTenantScope(companyA, (tx) => new PostgresSettlementLinkRepository().listByFiscalDocument(tx, companyA, fact.id));
    expect(link).toMatchObject({ state: 'divergente', reason: 'retencao_pendente', withholdingPending: true });
    withheldIss = 500;
  });

  it('vínculo: RLS (B não lê nem grava o da A) e os CHECKs de estado, diferença e split', async () => {
    const saleId = randomUUID();
    await saleTitle(companyA, saleId, [10_000]);
    const fact = await authorizedNote(companyA, saleId);
    await database.withTenantScope(companyA, (tx) => contract.settlement.onAuthorized(tx, companyA, fact));
    const seen = await database.withTenantScope(companyB, (tx) => tx.execute(sql`SELECT count(*)::int AS total FROM public.fiscal_settlement_links WHERE fiscal_document_id = ${fact.id}::uuid`));
    expect((seen.rows[0] as { total: number }).total).toBe(0);
    const updated = await database.withTenantScope(companyB, (tx) => tx.execute(sql`UPDATE public.fiscal_settlement_links SET state = 'conferido' WHERE fiscal_document_id = ${fact.id}::uuid RETURNING id`));
    expect(updated.rows).toHaveLength(0);
    const forged = computeSettlementLink({ fiscal: { id: fact.id, status: 'autorizada', totalCents: 10_000, factDate: '2026-12-10' }, withheld: {}, withholdingPending: false,
      notesOnTitle: [], splitStartsOn: null, title: null });
    expect(await refusal(database.withTenantScope(companyB, (tx) => new PostgresSettlementLinkRepository().upsert(tx, companyB, forged)))).toMatchObject({ code: '23503' });
    const insert = (state: string, difference: number, reason: string | null, extra = sql``) => database.withTenantScope(companyA, (tx) => tx.execute(sql`INSERT INTO public.fiscal_settlement_links
      (tenant_id, company_id, fiscal_document_id, gross_cents, expected_net_cents, settled_cents, difference_cents, state, reason, contract_version, created_by ${extra})
      VALUES (${companyA.tenantId}::uuid, ${companyA.companyId}::uuid, ${fact.id}::uuid, 10000, 10000, ${10_000 - difference}, ${difference}, ${state}, ${reason},
        'fiscal-finance-contract:v1', 'teste')`));
    expect(await refusal(insert('conferido', 100, null))).toMatchObject({ code: '23514', constraint: 'fiscal_settlement_links_state_reason_check' });
    expect(await refusal(insert('divergente', 100, null))).toMatchObject({ code: '23514', constraint: 'fiscal_settlement_links_state_reason_check' });
    expect(await refusal(database.withTenantScope(companyA, (tx) => tx.execute(sql`INSERT INTO public.fiscal_settlement_links
      (tenant_id, company_id, fiscal_document_id, gross_cents, expected_net_cents, settled_cents, difference_cents, state, contract_version, segregated_ibs_cents, created_by)
      VALUES (${companyA.tenantId}::uuid, ${companyA.companyId}::uuid, ${fact.id}::uuid, 10000, 10000, 0, 10000, 'pendente', 'fiscal-finance-contract:v1', 1, 'teste')`))))
      .toMatchObject({ code: '23514', constraint: 'fiscal_settlement_links_split_reserved_check' });
    expect(await refusal(database.withTenantScope(companyA, (tx) => tx.execute(sql`INSERT INTO public.fiscal_settlement_links
      (tenant_id, company_id, fiscal_document_id, gross_cents, expected_net_cents, settled_cents, difference_cents, state, contract_version, created_by)
      VALUES (${companyA.tenantId}::uuid, ${companyA.companyId}::uuid, ${fact.id}::uuid, 10000, 10000, 0, 10000, 'pendente', 'fiscal-finance-contract:v2', 'teste')`))))
      .toMatchObject({ code: '23514', constraint: 'fiscal_settlement_links_contract_check' });
    expect(await refusal(database.withTenantScope(companyA, (tx) => tx.execute(sql`DELETE FROM public.fiscal_settlement_links WHERE fiscal_document_id = ${fact.id}::uuid`))))
      .toMatchObject({ code: '42501' });
  });

  it('V31: a conferência usa o que o cliente paga, com CBS e IBS por fora, também quando a venda tem duas notas', async () => {
    withheldIss = 0;
    const saleId = randomUUID();
    const title = await saleTitle(companyA, saleId, [100_000, 58_610]);
    const porFora = { documentCents: 100_000, withheldCents: 0, expectedNetCents: 108_610, payableCents: 108_610 };
    const notes = [await authorizedNote(companyA, saleId, porFora), await authorizedNote(companyA, saleId, { documentCents: 50_000, withheldCents: 0, expectedNetCents: 50_000 })];
    const links = new PostgresSettlementLinkRepository();
    const conferir = () => database.withTenantScope(companyA, async (tx) => {
      const rows = [];
      for (const note of notes) {
        await contract.settlement.recompute(tx, companyA, note.id);
        rows.push(...await links.listByFiscalDocument(tx, companyA, note.id));
      }
      return rows.map((link) => ({ nota: link.grossCents, falta: link.differenceCents, state: link.state, reason: link.reason }));
    });
    const receber = (index: number, principalCents: number) => database.withTenantScope(companyA, (tx) => ledger.settle(tx, API_ACTOR, companyA, {
      installmentId: title.installments[index]!.id, paidOn: businessToday(), bankAccountId: defaultBankAccountId(companyA), method: 'pix', principalCents, fineCents: 0,
      interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-v31-${saleId}-${index}` }));
    await receber(0, 100_000);
    const parcial = await conferir();
    expect(parcial.map(({ nota, state }) => [nota, state])).toEqual([[108_610, 'pendente'], [50_000, 'pendente']]);
    expect(parcial.reduce((sum, row) => sum + row.falta, 0)).toBe(58_610);
    await receber(1, 58_610);
    expect(await conferir()).toEqual([{ nota: 108_610, falta: 0, state: 'conferido', reason: null }, { nota: 50_000, falta: 0, state: 'conferido', reason: null }]);
  });

  it('devolução: com parcela aberta abate; o resto vira crédito do cliente (um crédito por nota de devolução)', async () => {
    const saleId = randomUUID();
    const title = await saleTitle(companyA, saleId, [10_000]);
    const original = await authorizedNote(companyA, saleId);
    const devolucao = randomUUID();
    const result = await database.withTenantScope(companyA, (tx) => contract.returns.recordReturn(tx, companyA, {
      fiscalDocumentId: devolucao, originalDocumentId: original.id, amountCents: 12_000, factDate: '2026-12-20' }));
    expect(result).toEqual({ outcome: 'misto', replayed: false });
    expect((await admin.query('SELECT paid_cents::int AS paid, status FROM fin_installments WHERE id = $1', [title.installments[0]!.id])).rows).toEqual([{ paid: 10_000, status: 'paga' }]);
    const credit = await admin.query(`SELECT direction, total_cents::int AS total, origin_ref FROM fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin = 'nota_fiscal'
      AND origin_ref = $3`, [companyA.tenantId, companyA.companyId, devolucao]);
    expect(credit.rows).toEqual([{ direction: 'pagar', total: 2_000, origin_ref: devolucao }]);
    expect(await database.withTenantScope(companyA, (tx) => contract.returns.recordReturn(tx, companyA, {
      fiscalDocumentId: devolucao, originalDocumentId: original.id, amountCents: 12_000, factDate: '2026-12-20' }))).toEqual({ outcome: 'misto', replayed: true });
    const cash = await admin.query(`SELECT count(*)::int AS total FROM fin_ledger_entries WHERE document_id = $1 AND basis = 'caixa'`, [title.document.id]);
    expect(cash.rows).toEqual([{ total: 0 }]);
    // O índice único recusa um segundo crédito da mesma nota (outra chave de idempotência).
    expect(await refusal(database.withTenantScope(companyA, (tx) => ledger.createDocument(tx, { actorId: 'sistema:contrato-fiscal', access: 'system', via: 'fiscal' }, companyA, {
      direction: 'pagar', description: 'Crédito duplicado SINTETICO', competenceDate: '2026-12-20', origin: 'nota_fiscal', originRef: devolucao, ownerId: 'sistema',
      allocations: [{ categoryId: financeSystemCategoryId(companyA, 'devolucoes_notas'), amountCents: 100 }], installments: [{ dueDate: '2026-12-20', amountCents: 100 }],
      idempotencyKey: `credito-duplicado-${devolucao}`,
    })).then(() => 'ok', (error: { code?: string }) => { throw Object.assign(new Error(error.code), { code: error.code === 'FINANCE_DUPLICATE_SOURCE' ? '23505' : error.code }); }))).toMatchObject({ code: '23505' });
  });
});
