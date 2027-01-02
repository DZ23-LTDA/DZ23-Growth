import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { CardReconciliationService, postgresCardReconBackend } from '../api/src/card-reconciliation/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { transactionalFinanceAuditWriter } from '../api/src/finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/setup.repository.js';
import { InventoryAnalyticsService, postgresInventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { createPostgresPosSalesBridge } from '../api/src/pos/pos-sales.bridge.js';
import { SaleV2Service, legacyPosSaleOf, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { TefService, TefSimulatorAdapter, postgresTefBackend } from '../api/src/pos/tef/index.js';
import { postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { startTefSimulator, type TefSimulator } from '../scripts/simuladores/tef-simulador.js';
import { awayFromMidnight } from './helpers/away-from-midnight.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { BUYER_APPROVER } from './helpers/purchase-fixtures.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { CardReconActorContext } from '../api/src/card-reconciliation/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { AnalyticsContext } from '../api/src/inventory/analytics/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { PosSaleV2Input, SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

await awayFromMidnight();

/*
 * Junção da onda 5 da F5 no Postgres real (dz23_app com RLS forçado), com TODAS as migrações da F5 aplicadas (até a 000870),
 * montando os serviços como o app.ts monta (a porta da C4 no confirm do recebimento; a OS no backend Postgres PADRÃO, que liga
 * a execução da E3; a maquininha pelo simulador local no MESMO contrato):
 *
 * 1. Corrida MISTA no MESMO produto e no MESMO depósito, N rodadas, duas fases ao mesmo tempo:
 *      A: confirmar recebimento manual (C2 + conta a pagar e último custo da C4) ∥ OS entra em execução (reserva, E3) ∥ venda do
 *         PDV v2 no cartão (D3 + D4) ∥ leitura dos três indicadores (B7);
 *      B: concluir a OS (consome a reserva) ∥ importar o arquivo do adquirente com a liquidação da venda da fase A e confirmar a
 *         conciliação (D5) ∥ venda do PDV v2 no Pix ∥ leitura dos indicadores.
 *    Prova: nenhum impasse e nenhuma recusa; mínimos de cada operação; no fim empresa = Σ razão = Σ depósitos, nenhum saldo
 *    negativo, a conferência (7 fórmulas) sem divergência; UMA conta a pagar `compra` por recebimento (e nenhuma outra conta a
 *    pagar além da taxa de cada conciliação); UMA baixa por venda conciliada (o cartão sai inteiro da conta de cartões — fica só o
 *    Pix, que o PDV lança na mesma conta —, o líquido no banco); os indicadores contam o consumo da OS e as saídas do PDV (nem mais, nem menos). F5_JUNCAO_O5_ROUNDS validado
 *    (inteiro ≥ 3; padrão 12).
 * 2. Peça da OS com lote: a reserva vai ao lote que vence primeiro (FEFO) e NUNCA ao vencido; a reposição (B7) tira o vencido
 *    e o reservado do disponível.
 * 3. Espelho da venda do PDV v2 em Vendas (origem pdv): não baixa de novo e os indicadores contam a saída UMA vez.
 * Dados SINTETICOS; nenhuma transação fica aberta.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

/** Rodadas da corrida: inteiro ≥ 3 (vazio, zero, negativo ou texto → o arquivo falha com a mensagem; nunca "0 rodadas, verde"). */
export function parseO5Rounds(raw: string | undefined, fallback = 12): number {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  const value = Number(text);
  if (!/^\d+$/u.test(text) || !Number.isSafeInteger(value) || value < 3) {
    throw new Error(`F5_JUNCAO_O5_ROUNDS inválido ("${raw}"): use um número inteiro de rodadas, no mínimo 3.`);
  }
  return value;
}

const ROUNDS = parseO5Rounds(process.env.F5_JUNCAO_O5_ROUNDS);
const DEADLOCK_CODES = new Set(['40P01', '40001', '55P03']);
const INITIAL_MILLI = 1_000_000;
const RECEIPT_MILLI = 5_000;
const OS_MILLI = 2_000;
const SALE_MILLI = 1_000;
const SALE_CENTS = 10_000;
const MDR_CENTS = 139;
const ACQUIRER = '12ABC345SINT20';
const HEADER = 'tipo;adquirente_cnpj;estabelecimento;data_venda;nsu;autorizacao;bandeira;forma;parcela;total_parcelas;valor_bruto;taxa_mdr;taxa_antecipacao;valor_liquido;data_prevista;data_pagamento;cartao_final';
const auditRequest = { id: 'req-juncao-o5', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const reais = (cents: number) => `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
const milliText = (milli: number) => `${milli < 0 ? '-' : ''}${(Math.abs(milli) / 1000).toFixed(3)}`;
/** O dia de hoje no fuso da empresa (a venda do PDV v2 é gravada com o relógio do servidor). */
const businessToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

type Outcome = { op: string; ok: boolean; code?: string; message?: string; pg?: string };

async function settle(op: string, work: () => Promise<unknown>): Promise<Outcome> {
  try {
    await work();
    return { op, ok: true };
  } catch (error) {
    const failure = error as { code?: unknown; message?: string; cause?: { code?: string } };
    const pg = typeof failure.cause?.code === 'string' ? failure.cause.code : typeof failure.code === 'string' && /^[0-9A-Z]{5}$/u.test(failure.code) ? failure.code : undefined;
    return { op, ok: false, ...(typeof failure.code === 'string' ? { code: failure.code } : {}), ...(failure.message ? { message: failure.message.slice(0, 240) } : {}), ...(pg ? { pg } : {}) };
  }
}

const jitter = () => new Promise<void>((resolve) => setTimeout(resolve, Math.floor(Math.random() * 12)));

describe('F5_JUNCAO_O5_ROUNDS (validação das rodadas)', () => {
  it('aceita inteiro ≥ 3 e recusa vazio, zero, negativo, fração e texto', () => {
    expect(parseO5Rounds(undefined)).toBe(12);
    expect(parseO5Rounds('3')).toBe(3);
    expect(parseO5Rounds(' 30 ')).toBe(30);
    for (const raw of ['', '0', '2', '-5', '3.5', 'abc', '1e3']) expect(() => parseO5Rounds(raw), raw).toThrow(/F5_JUNCAO_O5_ROUNDS inválido/u);
  });
});

describeWithDatabase('junção F5 onda 5: recebimento com conta × OS com peças × PDV v2 no cartão conciliado × indicadores no mesmo produto e depósito (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let simulator: TefSimulator;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository());
  const effects = postgresPurchaseReceiptEffects();
  const auditWriter = transactionalFinanceAuditWriter();
  let tenantId = '';
  let A: EstoqueScope;
  let main = '';
  let terminal = '';
  let shiftId = '';
  const ids = { supplier: randomUUID(), customer: randomUUID(), cardAccount: '', bank: '' };
  const product = { p: '', lot: '', mirror: '' };
  let saleV2: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let tef: TefService<DatabaseTransaction>;
  let receipts: PurchaseReceiptService<DatabaseTransaction>;
  let cards: CardReconciliationService<DatabaseTransaction>;
  let analytics: InventoryAnalyticsService<LedgerSqlClient>;
  let orders: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;

  const key = (label: string) => `o5-${label}-${randomUUID()}`;
  const unitsNone = { businessUnitIds: [] as string[] };
  const saleCtx = (): SaleV2ActorContext => ({ scope: { ...A, ...unitsNone }, actorId: 'caixa-o5', ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined });
  const shiftCtx = (): PosActorContext => ({ scope: { ...A, ...unitsNone }, actorId: 'caixa-o5', ownerOnly: false, foreignShift: 'not_found' });
  const tefCtx = () => ({ scope: { ...A, ...unitsNone }, actorId: 'caixa-o5', ownOnly: false, audit: async () => undefined });
  const purchaseCtx = (): PurchaseActorContext => ({
    scope: A as PurchaseScope, actorId: 'comprador-o5', access: BUYER_APPROVER, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId: 'comprador-o5' }, transaction!),
  });
  const osCtx = () => serviceOrderContext(A, 'dono-o5', { ownOnly: false, unitIds: null });
  const cardCtx = (): CardReconActorContext => ({
    scope: { ...A, ...unitsNone }, actorId: 'financeiro-o5', bankAccountIds: 'all',
    audit: async (event, transaction) => {
      if (!transaction) throw new Error('trilha sem transação');
      await auditWriter({ ...event, scope: A }, transaction, { actorId: 'financeiro-o5', access: 'system', via: 'api' });
    },
  });
  const analyticsCtx: () => AnalyticsContext = () => ({ scope: A, canViewCost: true, visible: () => true });

  async function rows<T>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    return (await admin.query(text, params)).rows as T[];
  }

  /** Recebimento manual iniciado e conferido FORA da corrida (sem pedido: a linha "não pedida" é aceita por quem aprova). */
  async function conferredReceipt() {
    const who = purchaseCtx();
    const { receipt } = await receipts.start(who, { purchaseOrderId: null, supplierPartyId: ids.supplier, locationId: main }, key('inicio'));
    await receipts.setLines(who, receipt.id, [{ orderLineId: null, productId: product.p, qtyMilli: RECEIPT_MILLI, purchaseUnit: 'UN', conversionFactor4: 10_000,
      unitPriceCents: 400, discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    const preview = await receipts.preview(who, receipt.id);
    return { id: receipt.id, body: { previewHash: preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: preview.pendingDivergenceIds } };
  }

  /** OS aberta FORA da corrida com a peça do produto da corrida no depósito da corrida. */
  async function openedOrder(productId = product.p, qtyMilli = OS_MILLI) {
    const items: ServiceOrderItemInput[] = [{ kind: 'peca', productId, description: 'Peça SINTETICO', qtyMilli, unitPriceCents: 3000, locationId: main }];
    return (await orders.orders.open(osCtx(), { customerPartyId: ids.customer, technicianMemberId: 'tecnico-o5', reportedIssue: 'Defeito SINTETICO', items }, key('os'))).order;
  }

  /** Cobrança aprovada na maquininha (simulador local) FORA da corrida; o carrinho leva um UUID (pendência d). */
  async function approvedCharge(): Promise<{ id: string; nsu: string; authorization: string; brand: string }> {
    const { transaction } = await tef.start(tefCtx(), { terminalId: terminal, shiftId, cartRef: `carrinho-o5-${randomUUID()}`, method: 'debito', installments: 1, amountCents: SALE_CENTS }, key('cobrar'));
    expect(transaction.status, 'cobrança do simulador').toBe('aprovada');
    const [row] = await rows<{ nsu: string; authorization: string; brand: string }>(
      'SELECT nsu, authorization_code AS authorization, brand FROM public.pos_card_transactions WHERE id = $1', [transaction.id]);
    return { id: transaction.id, ...row! };
  }

  /** Concluir a OS: em execução → aguardando aceite → concluída (sem aceite exigido, a conclusão segue direto). */
  const finish = async (id: string) => {
    await orders.orders.transition(osCtx(), id, 'aguardando_aceite');
    await orders.orders.transition(osCtx(), id, 'concluida');
  };

  const pdvInput = (payment: PosSaleV2Input['payments'][number], productId = product.p): PosSaleV2Input => ({
    deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId: terminal, shiftId,
    items: [{ productId, qtyMilli: SALE_MILLI, unitPriceCents: SALE_CENTS, discountCents: 0 }], discountCents: 0, payments: [payment], changeCents: 0,
  });

  /** Arquivo SINTÉTICO do adquirente com a LIQUIDAÇÃO da venda (débito à vista, pago hoje na conta do depósito). */
  function liquidationFile(charge: { nsu: string; authorization: string; brand: string }, round: number) {
    const today = businessToday();
    const line = ['liquidacao', ACQUIRER, 'EC-SINTETICO-01', today, charge.nsu, charge.authorization, charge.brand, 'debito', '1', '1', reais(SALE_CENTS), reais(MDR_CENTS), '0.00',
      reais(SALE_CENTS - MDR_CENTS), today, today, ''].join(';');
    return { fileName: `juncao-o5-rodada-${round}.SINTETICO.csv`, bytes: new TextEncoder().encode(`${HEADER}\n${line}\n`), bankAccountId: ids.bank };
  }

  async function conciliate(file: ReturnType<typeof liquidationFile>, saleId: string) {
    await cards.importFile(cardCtx(), file, key('arquivo'));
    const [match] = await rows<{ id: string; state: string }>(`SELECT m.id::text AS id, m.state FROM public.card_reconciliation_matches AS m
      JOIN public.card_acquirer_lines AS l ON l.id = m.line_id WHERE m.sale_id = $1 AND l.kind = 'liquidacao' AND m.undone_at IS NULL`, [saleId]);
    if (!match || match.state !== 'conciliado') throw Object.assign(new Error(`casamento da venda ${saleId}: ${JSON.stringify(match ?? null)}`), { code: 'JUNCAO_O5_MATCH_MISSING' });
    const preview = await cards.confirmPreview(cardCtx(), [match.id]);
    await cards.confirm(cardCtx(), { matchIds: [match.id], previewHash: preview.previewHash });
  }

  const readIndicators = async () => {
    const today = businessToday();
    const base = { from: today, to: today, productId: product.p, page: 1, pageSize: 50 };
    const [abc, turnover, replenishment] = await Promise.all([
      analytics.abc(analyticsCtx(), base), analytics.turnover(analyticsCtx(), base), analytics.replenishment(analyticsCtx(), base),
    ]);
    const turn = turnover.items.find((item) => item.productId === product.p);
    if (!turn || !turn.ledgerConsistent) throw Object.assign(new Error('giro sem o produto ou com o razão inconsistente'), { code: 'JUNCAO_O5_INDICATOR' });
    return { abc: abc.items.find((item) => item.productId === product.p)?.consumedQtyMilli ?? 0, turnover: turn.consumedQtyMilli,
      replenishment: replenishment.items.find((item) => item.productId === product.p) };
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '16', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    simulator = await startTefSimulator();
    tef = new TefService({ backend: postgresTefBackend(database), provider: new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 5_000 }) });
    saleV2 = new SaleV2Service(postgresSaleV2Backend(database));
    shifts = new ShiftService(postgresShiftBackend(database));
    // Como o app.ts: a MESMA porta da C4 no confirm do recebimento.
    receipts = new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), payable: effects });
    cards = new CardReconciliationService(postgresCardReconBackend(database));
    analytics = new InventoryAnalyticsService<LedgerSqlClient>({ backend: postgresInventoryAnalyticsBackend(database) });
    // Como o app.ts: o backend Postgres PADRÃO das OS (a execução da E3 vem ligada por padrão).
    orders = createServiceOrderModule<DatabaseTransaction>({ backend: postgresServiceOrderBackend(database), storage: new MemoryServiceOrderStorage(), clock: { now: () => new Date() } });

    const created = await createTenantWithCompanies(admin, 'juncao-o5', 1);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    for (const member of ['dono-o5', 'tecnico-o5']) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')", [randomUUID(), A.tenantId, A.companyId, member]);
    }
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor O5 SINTETICO', 'cnpj', '11444777000161', 'dono', 'dono', 'dono')`, [ids.supplier, A.tenantId, A.companyId]);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente O5 SINTETICO', 'dono-o5', 'dono-o5', 'dono-o5')`, [ids.customer, A.tenantId, A.companyId]);
    product.p = await createCatalogProduct(admin, A, { name: 'Peça da corrida O5', salePrice: '100.00' });
    product.lot = await createCatalogProduct(admin, A, { name: 'Peça com lote O5', salePrice: '100.00', tracksLots: true, tracksExpiry: true });
    product.mirror = await createCatalogProduct(admin, A, { name: 'Produto do espelho O5', salePrice: '100.00' });
    await database.withTenantScope(A, async (tx) => {
      await provisionFinanceDefaults(tx, A);
      const setup = new DrizzleFinanceSetupRepository();
      const card = await setup.saveBankAccount(tx, A, { name: 'Cartões O5 SINTETICO', kind: 'pagamento', openingDate: '2026-01-01', openingBalanceCents: 0 }, 'dono-o5');
      const bank = await setup.saveBankAccount(tx, A, { name: 'Banco O5 SINTETICO', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, 'dono-o5');
      await setup.saveSettings(tx, A, { posCardAccountId: card.id }, 'dono-o5');
      [ids.cardAccount, ids.bank] = [card.id.toLowerCase(), bank.id.toLowerCase()];
      // Taxa contratada (D4/D5): débito 1,5 % — a MDR do arquivo (1,39 %) fica abaixo, só informa.
      await tx.execute(sql`INSERT INTO public.pos_settings (tenant_id, company_id, card_fee_ppm, created_by)
        VALUES (${A.tenantId}::uuid, ${A.companyId}::uuid, ${JSON.stringify({ debito: { '*': 15_000 }, credito: { '*': 29_900 } })}::jsonb, 'teste:juncao-o5')`);
    });
    main = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'teste:juncao-o5', null))).id;
    await database.withTenantScope(A, (tx) => ledger.post(tx, A, 'teste:juncao-o5', [product.p, product.mirror].map((productId) => ({
      kind: 'purchase_receipt', productId, locationId: main, lotId: null, qtyMilli: INITIAL_MILLI, valueCents: INITIAL_MILLI / 2,
      origin: { kind: 'teste', id: randomUUID() }, effectKey: `abertura-o5:${randomUUID()}`, reason: 'Abertura SINTETICO',
    } satisfies StockMovementRequest))));
    await orders.orders.updateSettings(osCtx(), { acceptanceRequired: false });
    terminal = randomUUID();
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Terminal O5 SINTETICO', $4, 'teste:juncao-o5', 'teste:juncao-o5')`, [terminal, A.tenantId, A.companyId, `O5-${terminal.slice(0, 6).toUpperCase()}`]);
    shiftId = (await shifts.open(shiftCtx(), { terminalId: terminal, initialAmountCents: 10_000, operator: 'Operadora O5 SINTETICO' }, key('abrir'))).shift.id;
  }, 180_000);

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    if (tenantId) {
      // Conciliação, compras (com o alerta e o último custo) e cobranças saem antes do estoque, do PDV e do financeiro.
      await admin.query('BEGIN');
      try {
        await adminCompanyScope(admin, A, true);
        const tables = ['card_reconciliation_matches', 'card_acquirer_lines', 'card_acquirer_files', 'purchase_cost_alerts', 'purchase_receipt_divergences', 'purchase_receipt_lines',
          'purchase_receipts', 'service_order_part_movements', 'service_order_labor_entries', 'service_order_events', 'service_order_requests', 'service_order_acceptances',
          'service_order_attachments', 'service_order_checklist_answers', 'service_order_items', 'service_orders', 'service_order_sequences', 'service_order_settings'];
        for (const table of tables) {
          await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
          await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
          await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
          await admin.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
          await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        }
        await admin.query('ALTER TABLE public.catalog_items DISABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE tenant_id = $1', [tenantId]);
        await admin.query('ALTER TABLE public.catalog_items ENABLE TRIGGER trg_catalog_items_last_purchase_guard');
        for (const table of ['purchase_sequences', 'purchase_approval_rules']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await admin.query('DELETE FROM public.fin_transfers WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId]);
      for (const table of ['parties', 'company_memberships']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await simulator?.close();
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 180_000);

  /* ------------------------------------------------------------------------------------------------
   * 1. Corrida mista
   * ---------------------------------------------------------------------------------------------- */

  it(`${ROUNDS} rodadas: recebimento com conta a pagar, OS reservada e concluída, PDV v2 no cartão conciliado e indicadores no meio — sem impasse, três saldos iguais, uma conta por recebimento, uma baixa por venda`, async () => {
    const failures: string[] = [];
    const done = { recebimento: 0, executar: 0, concluir: 0, pdv_cartao: 0, pdv_pix: 0, conciliar: 0, indicadores: 0 };
    const receiptIds: string[] = [];
    const cardSales: string[] = [];
    const readings: number[] = [];
    const record = (round: number, outcomes: Outcome[]) => {
      for (const outcome of outcomes) {
        const deadlock = (outcome.pg && DEADLOCK_CODES.has(outcome.pg)) || /CONCURRENT_UPDATE$/u.test(outcome.code ?? '') || /deadlock/iu.test(outcome.message ?? '');
        if (deadlock) failures.push(`rodada ${round}: IMPASSE ${JSON.stringify(outcome)}`);
        else if (!outcome.ok) failures.push(`rodada ${round}: recusa inesperada ${JSON.stringify(outcome)}`);
        else done[outcome.op as keyof typeof done] += 1;
      }
    };
    const indicators = () => settle('indicadores', async () => {
      await jitter();
      const read = await readIndicators();
      if (read.abc !== read.turnover) throw Object.assign(new Error(`curva ABC ${read.abc} ≠ giro ${read.turnover}`), { code: 'JUNCAO_O5_INDICATOR' });
      readings.push(read.turnover);
    });

    for (let round = 0; round < ROUNDS; round += 1) {
      // Preparado FORA da corrida: o recebimento conferido, a OS aberta e a cobrança aprovada na maquininha.
      const receipt = await conferredReceipt();
      const order = await openedOrder();
      const charge = await approvedCharge();
      let cardSale = '';
      // Fase A: recebimento (com a conta) ∥ OS em execução (reserva) ∥ venda no cartão ∥ indicadores.
      record(round, await Promise.all([
        settle('recebimento', async () => { await jitter(); await receipts.confirm(purchaseCtx(), receipt.id, receipt.body); receiptIds.push(receipt.id); }),
        settle('executar', async () => { await jitter(); await orders.orders.transition(osCtx(), order.id, 'em_execucao'); }),
        settle('pdv_cartao', async () => {
          await jitter();
          cardSale = (await saleV2.finalize(saleCtx(), pdvInput({ method: 'debito', amountCents: SALE_CENTS, tefTransactionId: charge.id }))).id;
        }),
        indicators(),
      ]));
      // Fase B: concluir a OS (consome a reserva) ∥ conciliar a venda da fase A ∥ venda no Pix ∥ indicadores.
      record(round, await Promise.all([
        settle('concluir', async () => { await jitter(); await finish(order.id); }),
        settle('conciliar', async () => {
          await jitter();
          if (!cardSale) throw Object.assign(new Error('a venda no cartão da fase A não gravou'), { code: 'JUNCAO_O5_NO_SALE' });
          await conciliate(liquidationFile(charge, round), cardSale);
          cardSales.push(cardSale);
        }),
        settle('pdv_pix', async () => { await jitter(); await saleV2.finalize(saleCtx(), pdvInput({ method: 'pix', amountCents: SALE_CENTS })); }),
        indicators(),
      ]));
    }
    expect(failures, `impasses ou recusas na corrida:\n${failures.join('\n')}`).toEqual([]);
    // Mínimos: cada operação gravou em TODAS as rodadas (a corrida reprova se não provou nada).
    expect(done).toEqual({ recebimento: ROUNDS, executar: ROUNDS, concluir: ROUNDS, pdv_cartao: ROUNDS, pdv_pix: ROUNDS, conciliar: ROUNDS, indicadores: ROUNDS * 2 });

    // Estoque: os movimentos de cada fonte, pela origem; empresa = Σ razão = Σ depósitos; nada negativo; conferência limpa.
    const kinds = await rows<{ kind: string; origin: string; n: number }>(`SELECT movement_type AS kind, origin_kind AS origin, count(*)::int AS n FROM public.inventory_stock_movements
      WHERE product_id = $1 GROUP BY 1, 2 ORDER BY 1, 2`, [product.p]);
    expect(Object.fromEntries(kinds.map((row) => [`${row.kind}|${row.origin}`, row.n]))).toEqual({
      'pos_sale|pdv_venda': ROUNDS * 2, 'purchase_receipt|purchase_receipt': ROUNDS, 'purchase_receipt|teste': 1, 'service_order_consume|ordem_servico': ROUNDS,
    });
    const finalMilli = INITIAL_MILLI + ROUNDS * (RECEIPT_MILLI - OS_MILLI - 2 * SALE_MILLI);
    const [stock] = await rows<{ company: string; ledger: string; locations: string; reserved: string; negative: number }>(
      `SELECT (SELECT stock::text FROM public.inventory_item_stock WHERE product_id = $1) AS company,
              (SELECT sum(quantity)::numeric(15,3)::text FROM public.inventory_stock_movements WHERE product_id = $1) AS ledger,
              (SELECT sum(on_hand)::numeric(15,3)::text FROM public.inventory_location_balances WHERE product_id = $1) AS locations,
              (SELECT sum(reserved)::numeric(15,3)::text FROM public.inventory_location_balances WHERE product_id = $1) AS reserved,
              (SELECT count(*)::int FROM public.inventory_stock_movements WHERE product_id = $1 AND resulting_stock < 0) AS negative`, [product.p]);
    expect(stock).toEqual({ company: milliText(finalMilli), ledger: milliText(finalMilli), locations: milliText(finalMilli), reserved: '0.000', negative: 0 });
    expect(await rows("SELECT status, count(*)::int AS n FROM public.inventory_reservations WHERE owner_kind = 'ordem_servico' AND product_id = $1 GROUP BY 1", [product.p]))
      .toEqual([{ status: 'consumida', n: ROUNDS }]);
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);

    // C4: UMA conta `compra` por recebimento, com o custo do que entrou; nenhuma outra conta a pagar além da taxa de cada conciliação.
    const payables = await rows<{ receipt: string; documents: number; total: string; linked: string | null }>(`SELECT r.id::text AS receipt,
        (SELECT count(*)::int FROM public.fin_documents AS d WHERE d.origin = 'compra' AND d.origin_ref = r.id::text) AS documents,
        (SELECT max(d.total_cents)::text FROM public.fin_documents AS d WHERE d.origin = 'compra' AND d.origin_ref = r.id::text) AS total,
        r.payable_document_id::text AS linked
      FROM public.purchase_receipts AS r WHERE r.id = ANY($1::uuid[]) ORDER BY r.id`, [receiptIds]);
    expect(payables).toHaveLength(ROUNDS);
    for (const row of payables) expect(row, `recebimento ${row.receipt}`).toMatchObject({ documents: 1, total: String((RECEIPT_MILLI / 1000) * 400) });
    expect(payables.every((row) => row.linked !== null)).toBe(true);
    const payableKinds = await rows<{ origin: string; ref: string; n: number }>(`SELECT origin, CASE WHEN origin_ref LIKE 'cartao-taxa:%' THEN 'cartao-taxa' ELSE 'recebimento' END AS ref,
        count(*)::int AS n FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND direction = 'pagar' AND status = 'ativo' GROUP BY 1, 2 ORDER BY 1, 2`, [A.tenantId, A.companyId]);
    expect(payableKinds).toEqual([{ origin: 'compra', ref: 'recebimento', n: ROUNDS }, { origin: 'pdv', ref: 'cartao-taxa', n: ROUNDS }]);
    // Último custo: o do recebimento mais recente, sem regredir.
    expect(await rows('SELECT last_purchase_cost_cents::text AS cost FROM public.catalog_items WHERE id = $1', [product.p])).toEqual([{ cost: '400' }]);

    // D5: UMA baixa por venda conciliada (nunca a segunda), a conta de cartões volta a zero e o líquido está no banco.
    expect(cardSales).toHaveLength(ROUNDS);
    const settlements = await rows<{ sale: string; n: number }>(`SELECT d.origin_ref AS sale, count(s.id)::int AS n FROM public.fin_documents AS d
        JOIN public.fin_installments AS i ON i.document_id = d.id LEFT JOIN public.fin_settlements AS s ON s.installment_id = i.id AND s.kind = 'baixa'
      WHERE d.origin = 'pdv' AND d.origin_ref = ANY($1::text[]) GROUP BY 1 ORDER BY 1`, [cardSales.map((sale) => `${sale}:0`)]);
    expect(settlements).toHaveLength(ROUNDS);
    expect(settlements.every((row) => row.n === 1)).toBe(true);
    expect(await rows("SELECT state, count(*)::int AS n FROM public.card_reconciliation_matches WHERE tenant_id = $1 AND confirmed_at IS NOT NULL AND undone_at IS NULL GROUP BY 1", [A.tenantId])).toEqual([{ state: 'conciliado', n: ROUNDS }]);
    const balance = async (account: string) => Number((await rows<{ total: string }>(
      "SELECT COALESCE(sum(amount_cents), 0)::text AS total FROM public.fin_ledger_entries WHERE bank_account_id = $1 AND basis = 'caixa'", [account]))[0]!.total);
    // O PDV (F3-C2) lança todo pagamento que não é dinheiro na conta de cartões: o Pix fica lá (não passa pelo adquirente); o
    // cartão sai inteiro na conciliação (taxa + transferência do líquido). Saldo = só o Pix; o banco recebe o líquido de cada venda.
    expect([await balance(ids.cardAccount), await balance(ids.bank)]).toEqual([ROUNDS * SALE_CENTS, ROUNDS * (SALE_CENTS - MDR_CENTS)]);

    // B7: os indicadores contam a saída do PDV (cartão e Pix) e o consumo da OS — nem mais, nem menos; leituras no meio nunca
    // passaram do total final; a reposição vê o saldo final sem reserva.
    const final = await readIndicators();
    const consumed = ROUNDS * (2 * SALE_MILLI + OS_MILLI);
    expect([final.abc, final.turnover, final.replenishment?.consumedQtyMilli]).toEqual([consumed, consumed, consumed]);
    expect(final.replenishment).toMatchObject({ onHandMilli: finalMilli, reservedMilli: 0, availableMilli: finalMilli });
    expect(readings.every((reading) => reading >= 0 && reading <= consumed)).toBe(true);

    // Nenhuma sessão ficou parada com transação aberta. FIX-O20C (T-O19-04): só processo com usuário — o autovacuum do
    // Postgres também segura trava no banco (a cada minuto) e não é transação deste arquivo. NÃO usar `backend_type`: ele fica
    // NULL para sessão de outro login e esconderia a sessão presa (prova em evidencias/F05/FIX-O19D); `usesysid` é visível a
    // qualquer papel e é NULL só nos processos do servidor.
    const [open] = await rows<{ n: number }>(`SELECT count(DISTINCT l.pid)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
      WHERE a.datname = current_database() AND l.pid <> pg_backend_pid() AND a.usesysid IS NOT NULL`);
    expect(open!.n).toBe(0);
    const report = process.env.F5_JUNCAO_O5_REPORT;
    if (report) writeFileSync(report, `${JSON.stringify({ rounds: ROUNDS, done, finalMilli, consumedMilli: consumed, readings }, null, 1)}\n`);
  }, 900_000);

  /* ------------------------------------------------------------------------------------------------
   * 2. Peça com lote e validade
   * ---------------------------------------------------------------------------------------------- */

  it('peça com lote: a OS reserva o lote que vence primeiro e nunca o vencido; a reposição tira o vencido e o reservado do disponível', async () => {
    const today = businessToday();
    const plusDays = (days: number) => new Date(Date.parse(`${today}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    await database.withTenantScope(A, (tx) => ledger.post(tx, A, 'teste:juncao-o5', [
      { code: 'VENCIDO-O5', expiresOn: plusDays(-5), qtyMilli: 4_000 },
      { code: 'PRIMEIRO-O5', expiresOn: plusDays(10), qtyMilli: 1_000 },
      { code: 'DEPOIS-O5', expiresOn: plusDays(60), qtyMilli: 5_000 },
    ].map((lot) => ({
      kind: 'entry' as const, productId: product.lot, locationId: main, lotId: null, newLot: { code: lot.code, expiresOn: lot.expiresOn }, qtyMilli: lot.qtyMilli,
      valueCents: lot.qtyMilli, origin: { kind: 'teste', id: randomUUID() }, effectKey: `lote-o5:${randomUUID()}`, reason: 'Lote SINTETICO',
    }))));
    const order = await openedOrder(product.lot, 1_500);
    await orders.orders.transition(osCtx(), order.id, 'em_execucao');
    const reserved = await rows<{ code: string; qty: string }>(`SELECT l.code, r.quantity::text AS qty FROM public.inventory_reservations AS r
      JOIN public.inventory_lots AS l ON l.id = r.lot_id WHERE r.owner_kind = 'ordem_servico' AND r.owner_id = $1 AND r.status = 'ativa' ORDER BY l.expires_on, l.code`, [order.id]);
    expect(reserved).toEqual([{ code: 'PRIMEIRO-O5', qty: '1.000' }, { code: 'DEPOIS-O5', qty: '0.500' }]);
    const today2 = businessToday();
    const replenishment = await analytics.replenishment(analyticsCtx(), { from: today2, to: today2, productId: product.lot, page: 1, pageSize: 50 });
    expect(replenishment.items.find((item) => item.productId === product.lot)).toMatchObject({ onHandMilli: 10_000, reservedMilli: 1_500, expiredMilli: 4_000, availableMilli: 4_500 });
    await finish(order.id);
    const consumed = await rows<{ code: string; qty: string }>(`SELECT l.code, (-m.quantity)::text AS qty FROM public.inventory_stock_movements AS m JOIN public.inventory_lots AS l ON l.id = m.lot_id
      WHERE m.origin_kind = 'ordem_servico' AND m.origin_id = $1 ORDER BY l.expires_on, l.code`, [order.id]);
    expect(consumed).toEqual([{ code: 'PRIMEIRO-O5', qty: '1.000' }, { code: 'DEPOIS-O5', qty: '0.500' }]);
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------
   * 3. Espelho do PDV v2 em Vendas
   * ---------------------------------------------------------------------------------------------- */

  it('espelho da venda do PDV v2 em Vendas (origem pdv): não baixa de novo e os indicadores contam a saída UMA vez', async () => {
    const sale = await saleV2.finalize(saleCtx(), pdvInput({ method: 'pix', amountCents: SALE_CENTS }, product.mirror));
    const mirror = await createPostgresPosSalesBridge(database).recordSale({ scope: { ...A, ...unitsNone }, sale: legacyPosSaleOf(sale), actorId: 'caixa-o5', audit: async () => undefined });
    expect(mirror).toMatchObject({ created: true });
    expect(await rows('SELECT origin, status FROM public.sales_documents WHERE id = $1', [mirror.salesDocumentId])).toEqual([{ origin: 'pdv', status: 'confirmada' }]);
    expect(await rows<{ kind: string; n: number }>("SELECT movement_type AS kind, count(*)::int AS n FROM public.inventory_stock_movements WHERE product_id = $1 AND origin_kind <> 'teste' GROUP BY 1", [product.mirror]))
      .toEqual([{ kind: 'pos_sale', n: 1 }]);
    const today = businessToday();
    const turnover = await analytics.turnover(analyticsCtx(), { from: today, to: today, productId: product.mirror, page: 1, pageSize: 50 });
    expect(turnover.items.find((item) => item.productId === product.mirror)?.consumedQtyMilli).toBe(SALE_MILLI);
  });

  it('nenhuma transação deste arquivo ficou aberta no servidor', async () => {
    // FIX-O20C (T-O19-04): só processo com usuário (o autovacuum também segura trava no banco). `usesysid`, e não
    // `backend_type`, que fica NULL para sessão de outro login (ver o comentário do teste 1).
    const result = await admin.query(`SELECT count(DISTINCT l.pid)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
      WHERE a.datname = current_database() AND l.pid <> pg_backend_pid() AND a.usesysid IS NOT NULL`);
    expect(result.rows[0]).toEqual({ n: 0 });
  });
});
