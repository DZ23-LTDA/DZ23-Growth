import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { InventoryBomService, InventoryProductionService, postgresProductionBackend } from '../api/src/inventory/production/index.js';
import { createSalesInventoryWithReservations } from '../api/src/inventory/sales-inventory.wiring.js';
import { PosRepository } from '../api/src/pos/index.js';
import { createPostgresPosSalesBridge } from '../api/src/pos/pos-sales.bridge.js';
import { SaleV2Service, legacyPosSaleOf, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { PurchaseXmlEntryService, postgresXmlEntryBackend } from '../api/src/purchases/xml-entry/index.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ, KEY_CX12, readFixture } from './helpers/purchase-xml-entry-fixtures.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';
import { TODA_A_EMPRESA, TODA_A_EMPRESA_SEM_CONFERENCIA } from './helpers/inventory-access.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { PosSaleV2Input, SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';
import type { XmlEntryChoiceInput } from '../api/src/purchases/xml-entry/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * Junção da onda 4 da F5 no Postgres real (dz23_app com RLS forçado), com TODAS as migrações da F5 aplicadas (até a 000750):
 *
 * 1. Corrida MISTA no MESMO produto e no MESMO depósito (o padrão de venda da empresa), N rodadas. Em cada rodada, três
 *    fases ao mesmo tempo, com o inventário (B5) aberto e aprovado NO MEIO:
 *      A: abrir a contagem cega do produto  ∥ venda do PDV v2 (D3) ∥ venda de Vendas (B8) ∥ entrada por XML (C3) ∥
 *         produção que CONSOME o produto como componente (B6);
 *      B: registrar a contagem               ∥ venda do PDV v2 ∥ venda de Vendas;
 *      (encerrar a contagem, em série)
 *      C: revisar e aprovar o ajuste         ∥ venda do PDV v2 ∥ venda de Vendas ∥ entrada por XML ∥ produção.
 *    Prova: nenhum impasse (40P01/40001/55P03 nem `*_CONCURRENT_UPDATE`) e nenhuma recusa (saldo folgado); mínimos de cada
 *    operação gravada; no fim empresa = Σ razão = Σ depósitos, nenhum saldo negativo, a conferência (7 fórmulas da B2) sem
 *    divergência e o ajuste de cada inventário CERTO dado o recorte pela marca do razão: o esperado da revisão é a soma de
 *    TODOS os movimentos do produto no depósito visíveis na marca da contagem (conta independente, sem o retrato) e o ajuste
 *    gravado = contado − esperado. F5_JUNCAO_O4_ROUNDS validado (inteiro ≥ 3; padrão 12).
 * 2. Espelho do PDV v2 em Vendas (origem `pdv`) não baixa de novo (a porta da B8 ignora a origem pdv).
 * 3. Entrada por XML reaproveitando o recebimento da C2 com a regra de unidade: depósito de unidade fora do alcance → 422;
 *    membro sem unidade não vê o recebimento de unidade (status sem o recebimento); com a unidade, vê.
 * 4. Rota antiga do PDV (comportamento publicado da F2): repetir pela chave com o caixa JÁ FECHADO devolve a venda gravada.
 * Dados SINTETICOS; limpeza no fim; nenhuma transação fica aberta.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

/** Rodadas da corrida: inteiro ≥ 3 (vazio, zero, negativo ou texto → o arquivo falha com a mensagem; nunca "0 rodadas, verde"). */
export function parseO4Rounds(raw: string | undefined, fallback = 12): number {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  const value = Number(text);
  if (!/^\d+$/u.test(text) || !Number.isSafeInteger(value) || value < 3) {
    throw new Error(`F5_JUNCAO_O4_ROUNDS inválido ("${raw}"): use um número inteiro de rodadas, no mínimo 3.`);
  }
  return value;
}

const ROUNDS = parseO4Rounds(process.env.F5_JUNCAO_O4_ROUNDS);
const TODAY = '2026-12-14';
const ACTOR = 'estoquista-o4';
const COUNTER = 'contador-o4';
const APPROVER = 'aprovador-o4';
const DEADLOCK_CODES = new Set(['40P01', '40001', '55P03']);
const INITIAL_MILLI = 1_000_000;
const DEST_CNPJ = '11222333000181';
const STOCKKEEPER = accessWith(['view', 'create', 'edit']);
const OWNER_ACCESS: EffectiveAccess = { ...STOCKKEEPER, isOwner: false };
const auditRequest = { id: 'req-juncao-o4', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
let keySeq = 0;
/** Chave de acesso SINTETICA com o CNPJ do emitente da cx12 (o leitor confere a chave do XML com a da nota recebida). */
const accessKeyFor = (n: number) => `352612${EMITTER_CNPJ}55001${String(7_000_000 + n).padStart(9, '0')}1${String(n).padStart(8, '0')}${n % 10}`;
const cx12With = (accessKey: string) => new TextEncoder().encode(new TextDecoder().decode(readFixture('nfe-cx12.SINTETICO.xml')).replace(KEY_CX12, accessKey));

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
const milliText = (milli: number) => `${milli < 0 ? '-' : ''}${(Math.abs(milli) / 1000).toFixed(3)}`;
const toMilli = (text: string) => Math.round(Number(text) * 1000);

describe('F5_JUNCAO_O4_ROUNDS (validação das rodadas)', () => {
  it('aceita inteiro ≥ 3 e recusa vazio, zero, negativo, fração e texto', () => {
    expect(parseO4Rounds(undefined)).toBe(12);
    expect(parseO4Rounds('3')).toBe(3);
    expect(parseO4Rounds(' 30 ')).toBe(30);
    for (const raw of ['', '0', '2', '-5', '3.5', 'abc', '1e3']) expect(() => parseO4Rounds(raw), raw).toThrow(/F5_JUNCAO_O4_ROUNDS inválido/u);
  });
});

describeWithDatabase('junção F5 onda 4: PDV v2 × Vendas × entrada por XML × produção × inventário no mesmo produto e depósito (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => TODAY });
  const objects = new Map<string, Uint8Array>();
  const storage = { getObject: async (key: string) => ({ body: objects.get(key) ?? new Uint8Array() }) };
  const now = () => new Date('2026-12-14T12:00:00.000Z');
  const salesInventory = createSalesInventoryWithReservations({
    audit: async (event, tx, { scope, actorId }) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), scope, actorKind: 'user', actorId }, tx),
  });
  let tenantId = '';
  let A: EstoqueScope;
  let main = '';
  let unitId = '';
  let unitLocation = '';
  let establishment = '';
  let terminal = '';
  let shiftId = '';
  let party = '';
  const supplier = randomUUID();
  const product = { p: '', bolo: '' };
  let saleV2: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let counts: InventoryCountService<LedgerSqlClient>;
  let boms: InventoryBomService<LedgerSqlClient>;
  let production: InventoryProductionService<LedgerSqlClient>;
  let xmlEntries: PurchaseXmlEntryService<DatabaseTransaction>;

  const key = (label: string) => `o4-${label}-${randomUUID()}`;
  const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(A, work);
  const inventoryCtx = (actorId = ACTOR): InventoryActorContext => ({ scope: A, actorId, audit: async () => undefined });
  const saleCtx = (): SaleV2ActorContext => ({ scope: { ...A, businessUnitIds: [] }, actorId: 'caixa-o4', ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined });
  const shiftCtx = (): PosActorContext => ({ scope: { ...A, businessUnitIds: [] }, actorId: 'caixa-o4', ownerOnly: false, foreignShift: 'not_found' });
  const sales = () => new SalesService<DatabaseTransaction>({
    store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database),
    commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: salesInventory, today: () => TODAY,
  });
  const salesCtx = (): SalesContext => ({ scope: A, actorId: 'vendedor-o4', canApprove: true, audit: async () => undefined, authorize: () => undefined });
  const purchaseCtx = (businessUnitIds: string[] = [], access: EffectiveAccess = STOCKKEEPER): PurchaseActorContext => ({
    scope: A as PurchaseScope, actorId: 'estoquista-o4', access, businessUnitIds,
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId: 'estoquista-o4' }, transaction!),
  });
  const pdvInput = (): PosSaleV2Input => ({
    deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId: terminal, shiftId,
    items: [{ productId: product.p, qtyMilli: 1_000, unitPriceCents: 500, discountCents: 0 }], discountCents: 0,
    payments: [{ method: 'pix', amountCents: 500 }], changeCents: 0,
  });

  async function rows<T>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unitId]);
    return (await admin.query(text, params)).rows as T[];
  }

  /** Nota recebida SINTETICA (autorizada, produção, com ciência) e o XML da cx12 guardado (arquivo G1 + objeto em memória). */
  async function received(accessKey: string): Promise<string> {
    const id = randomUUID();
    const xml = cx12With(accessKey);
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
      await app.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
          issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 12000, '2026-12-08T12:00:00Z', 'autorizada', 'completo', 'ciencia', 'teste:juncao-o4')`,
      [id, A.tenantId, A.companyId, establishment, accessKey, EMITTER_CNPJ]);
      const objectKey = `fiscal/${A.tenantId}/${A.companyId}/2026-12/${accessKey}-xml_recebido-${sha(xml).slice(0, 16)}.xml`;
      objects.set(objectKey, xml);
      await app.query(`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
          size_bytes, sha256, retention_class, retention_policy_version, created_by)
        VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', 'producao', $5, '2026-12', $6, 'application/xml', $7, $8, 'nota_fiscal', 1, 'teste:juncao-o4')`,
      [randomUUID(), A.tenantId, A.companyId, id, establishment, objectKey, xml.byteLength, sha(xml)]);
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    return id;
  }

  /** Entrada por XML preparada FORA da corrida (nota + prévia); a confirmação entra na corrida. */
  async function preparedXml(locationId = main, businessUnitIds: string[] = []) {
    keySeq += 1;
    const doc = await received(accessKeyFor(keySeq));
    const choices: XmlEntryChoiceInput[] = [{ xmlItem: 1, productId: product.p, conversionFactor4: 120_000 }];
    const preview = await xmlEntries.preview(purchaseCtx(businessUnitIds), { receivedDocumentId: doc, locationId, choices });
    return { doc, choices, previewHash: preview.previewHash, locationId };
  }

  /** Ordem de produção de 1 bolo (consome 1,000 do produto da corrida) com a prévia, preparada FORA da corrida. */
  async function preparedProduction() {
    const { order } = await production.create(inventoryCtx(), { productId: product.bolo, locationId: main, qtyMilli: 1_000 }, key('ordem'), TODA_A_EMPRESA);
    const preview = await production.preview(A, order.id, { extraCostCents: 0 }, TODA_A_EMPRESA);
    return { id: order.id, previewHash: preview.previewHash };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '14', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    saleV2 = new SaleV2Service(postgresSaleV2Backend(database));
    shifts = new ShiftService(postgresShiftBackend(database));
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    const productionBackend = postgresProductionBackend(database, () => TODAY);
    boms = new InventoryBomService<LedgerSqlClient>(productionBackend);
    production = new InventoryProductionService<LedgerSqlClient>(productionBackend);
    xmlEntries = new PurchaseXmlEntryService({ backend: postgresXmlEntryBackend(database, { storage, ledger, now }) });
    const created = await createTenantWithCompanies(admin, 'juncao-o4', 1);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    await admin.query("UPDATE public.fin_bank_accounts SET opening_date = '2026-12-01' WHERE tenant_id = $1 AND company_id = $2", [A.tenantId, A.companyId]);
    party = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente O4 SINTETICO', 'dono', 'dono', 'dono')`, [party, A.tenantId, A.companyId]);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor O4 SINTETICO', 'cnpj', $4, 'dono', 'dono', 'dono')`, [supplier, A.tenantId, A.companyId, EMITTER_CNPJ]);
    establishment = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz O4 SINTETICO', $3, 'America/Sao_Paulo', 'teste:juncao-o4') RETURNING id::text AS id`, [A.tenantId, A.companyId, DEST_CNPJ])).rows[0]!.id;
    product.p = await createCatalogProduct(admin, A, { name: 'Copo da corrida O4', salePrice: '5.00' });
    product.bolo = await createCatalogProduct(admin, A, { name: 'Bandeja montada O4', salePrice: '9.00' });
    main = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, A, ACTOR, null))).id;
    unitId = await createBusinessUnit(admin, A, `O4LOJA${randomUUID().slice(0, 4).toUpperCase()}`);
    unitLocation = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, created_by)
      VALUES ($1, $2, $3, 'LOJA-O4', 'Depósito da loja O4 SINTETICO', 'teste') RETURNING id::text AS id`, [A.tenantId, A.companyId, unitId])).rows[0]!.id;
    await inTx((tx) => ledger.post(tx, A, ACTOR, [{
      kind: 'purchase_receipt', productId: product.p, locationId: main, lotId: null, qtyMilli: INITIAL_MILLI, valueCents: INITIAL_MILLI / 2,
      origin: { kind: 'teste', id: randomUUID() }, effectKey: `abertura-o4:${randomUUID()}`, reason: 'Abertura SINTETICO',
    } satisfies StockMovementRequest]));
    // Ficha técnica: 1 bandeja = 1,0000 copo (o copo é o componente que a produção consome).
    await boms.createVersion(inventoryCtx(), product.bolo, [{ productId: product.p, factor4: 10_000 }], TODAY, { idempotencyKey: key('ficha') });
    terminal = randomUUID();
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Terminal O4 SINTETICO', $4, 'teste:juncao-o4', 'teste:juncao-o4')`, [terminal, A.tenantId, A.companyId, `O4-${terminal.slice(0, 6).toUpperCase()}`]);
    shiftId = (await shifts.open(shiftCtx(), { terminalId: terminal, initialAmountCents: 10_000, operator: 'Operadora O4 SINTETICO' }, key('abrir'))).shift.id;
  }, 120_000);

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        await adminCompanyScope(admin, A, true);
        await admin.query("SELECT set_config('dz23.business_unit_ids', $1, true)", [unitId]);
        const tables = ['inventory_count_items', 'inventory_counts', 'production_order_items', 'production_orders', 'inventory_bom_items', 'inventory_bills_of_materials',
          'purchase_xml_entries', 'purchase_supplier_product_links', 'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts'];
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [A.tenantId, A.companyId]);
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        for (const table of ['purchase_sequences', 'purchase_approval_rules']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [A.tenantId]);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId]);
      for (const table of ['commission_entries', 'parties', 'company_establishments']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      }
    }
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  /* ------------------------------------------------------------------------------------------------
   * 1. Corrida mista com o inventário no meio
   * ---------------------------------------------------------------------------------------------- */

  it(`${ROUNDS} rodadas: PDV v2, Vendas, entrada por XML e produção no mesmo produto e depósito, com o inventário aberto e aprovado no meio — sem impasse, três saldos iguais, conferência sem divergência e o ajuste certo pelo recorte`, async () => {
    const failures: string[] = [];
    const done = { pdv: 0, vendas: 0, xml: 0, producao: 0, abrir: 0, contar: 0, aprovar: 0 };
    const adjustments: Array<{ round: number; count: string; counted: number; expected: number; independent: number; adjustment: number }> = [];
    const record = (round: number, outcomes: Outcome[]) => {
      for (const outcome of outcomes) {
        const deadlock = (outcome.pg && DEADLOCK_CODES.has(outcome.pg)) || /CONCURRENT_UPDATE$/u.test(outcome.code ?? '') || /deadlock/iu.test(outcome.message ?? '');
        if (deadlock) failures.push(`rodada ${round}: IMPASSE ${JSON.stringify(outcome)}`);
        else if (!outcome.ok) failures.push(`rodada ${round}: recusa inesperada ${JSON.stringify(outcome)}`);
        else done[outcome.op as keyof typeof done] += 1;
      }
    };
    const pdv = () => settle('pdv', async () => { await jitter(); await saleV2.finalize(saleCtx(), pdvInput()); });
    const vendas = (round: number) => settle('vendas', async () => {
      await jitter();
      await sales().create(salesCtx(), { kind: 'venda', idempotencyKey: `venda-o4-${round}-${randomUUID()}`, partyId: party, items: [{ itemId: product.p, quantity: '1' }] });
    });
    const xml = (prepared: Awaited<ReturnType<typeof preparedXml>>) => settle('xml', async () => {
      await jitter();
      await xmlEntries.confirm(purchaseCtx(), { receivedDocumentId: prepared.doc, locationId: prepared.locationId, choices: prepared.choices, previewHash: prepared.previewHash, idempotencyKey: key('xml') });
    });
    const produce = (prepared: Awaited<ReturnType<typeof preparedProduction>>) => settle('producao', async () => {
      await jitter();
      await production.complete(inventoryCtx(), prepared.id, { previewHash: prepared.previewHash, idempotencyKey: key('conclui'), extraCostCents: 0 }, TODA_A_EMPRESA_SEM_CONFERENCIA);
    });

    for (let round = 0; round < ROUNDS; round += 1) {
      // Preparado FORA da corrida: notas e prévias da entrada por XML, ordens de produção e prévias.
      const [xmlA, xmlC] = [await preparedXml(), await preparedXml()];
      const [prodA, prodC] = [await preparedProduction(), await preparedProduction()];
      let countId = '';
      // Fase A: abrir a contagem no meio das vendas, da entrada e da produção.
      const phaseA = await Promise.all([
        settle('abrir', async () => {
          await jitter();
          countId = (await counts.open(inventoryCtx(COUNTER), { locationId: main, blind: true, productIds: [product.p] }, key('abre'), TODA_A_EMPRESA)).count.id;
        }),
        pdv(), vendas(round), xml(xmlA), produce(prodA),
      ]);
      record(round, phaseA);
      if (!countId) continue;
      // O contador encontra 1,000 a MENOS do que o retrato (o retrato é lido só para o teste montar a contagem).
      const [snapshot] = await rows<{ qty: string }>('SELECT snapshot_qty::text AS qty FROM public.inventory_count_items WHERE count_id = $1', [countId]);
      const counted = toMilli(snapshot!.qty) - 1_000;
      // Fase B: registrar a contagem no meio das vendas.
      record(round, await Promise.all([
        settle('contar', async () => { await jitter(); await counts.recordCount(inventoryCtx(COUNTER), countId, [{ productId: product.p, lotId: null, qtyMilli: counted }], TODA_A_EMPRESA); }),
        pdv(), vendas(round),
      ]));
      await counts.close(inventoryCtx(COUNTER), countId, TODA_A_EMPRESA);
      // Fase C: revisar e aprovar no meio das vendas, da entrada e da produção.
      record(round, await Promise.all([
        settle('aprovar', async () => {
          await jitter();
          const review = await counts.review(A, countId, TODA_A_EMPRESA);
          await counts.approve(inventoryCtx(APPROVER), countId, { previewHash: review.previewHash, idempotencyKey: key('aprova'), approverCount: 2 }, TODA_A_EMPRESA);
        }),
        pdv(), vendas(round), xml(xmlC), produce(prodC),
      ]));
      // O ajuste certo pelo recorte: o esperado = Σ de TODOS os movimentos do produto no depósito visíveis na marca da contagem
      // (conta independente do retrato) e o ajuste gravado = contado − esperado.
      const [marks] = await rows<{ expected: string; status: string }>(`SELECT c.status,
          (SELECT COALESCE(sum(m.quantity), 0)::numeric(15,3)::text FROM public.inventory_stock_movements AS m
            WHERE m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.product_id = $2::uuid AND m.location_id = c.location_id
              AND (m.ledger_xact_id IS NULL OR pg_catalog.pg_visible_in_snapshot(m.ledger_xact_id, i.counted_mark))) AS expected
         FROM public.inventory_counts AS c JOIN public.inventory_count_items AS i ON i.count_id = c.id
        WHERE c.id = $1`, [countId, product.p]);
      const independent = toMilli(marks!.expected);
      const review = (await rows<{ qty: string | null }>(`SELECT sum(quantity)::numeric(15,3)::text AS qty FROM public.inventory_stock_movements
        WHERE origin_kind = 'contagem' AND origin_id = $1`, [countId]))[0];
      const adjustment = review?.qty === null || review?.qty === undefined ? 0 : toMilli(review.qty);
      adjustments.push({ round, count: countId, counted, expected: counted - adjustment, independent, adjustment });
      expect(marks!.status, `rodada ${round}: inventário aprovado`).toBe('aprovada');
    }
    expect(failures, `impasses ou recusas na corrida:\n${failures.join('\n')}`).toEqual([]);

    // Mínimos: cada operação gravou em TODAS as rodadas (a corrida reprova se não provou nada).
    expect(done).toEqual({ pdv: ROUNDS * 3, vendas: ROUNDS * 3, xml: ROUNDS * 2, producao: ROUNDS * 2, abrir: ROUNDS, contar: ROUNDS, aprovar: ROUNDS });
    // O ajuste de cada inventário bate com a conta independente pelo recorte (contado − Σ visível na marca da contagem).
    for (const item of adjustments) {
      expect(item.expected, `rodada ${item.round}: esperado da revisão = Σ movimentos visíveis na marca da contagem`).toBe(item.independent);
      expect(item.adjustment, `rodada ${item.round}: ajuste = contado − esperado`).toBe(item.counted - item.independent);
    }
    // Movimentos do inventário: só ajuste de contagem, com a origem do inventário.
    const kinds = await rows<{ kind: string; origin: string; n: number }>(`SELECT movement_type AS kind, origin_kind AS origin, count(*)::int AS n FROM public.inventory_stock_movements
      WHERE product_id = $1 GROUP BY 1, 2 ORDER BY 1, 2`, [product.p]);
    const byKind = Object.fromEntries(kinds.map((row) => [`${row.kind}|${row.origin}`, row.n]));
    expect(byKind).toMatchObject({ 'pos_sale|pdv_venda': ROUNDS * 3, 'sale_output|venda': ROUNDS * 3, 'purchase_receipt|purchase_receipt': ROUNDS * 2, 'purchase_receipt|teste': 1, 'production_consume|producao': ROUNDS * 2 });

    // Empresa = Σ razão = Σ depósitos, pela conta da corrida.
    const totalAdjust = adjustments.reduce((sum, item) => sum + item.adjustment, 0);
    const expected = INITIAL_MILLI + ROUNDS * (2 * 24_000 - 3 * 1_000 - 3 * 1_000 - 2 * 1_000) + totalAdjust;
    const [stock] = await rows<{ company: string; ledger: string; locations: string; negative: number }>(
      `SELECT (SELECT stock::text FROM public.inventory_item_stock WHERE product_id = $1) AS company,
              (SELECT sum(quantity)::numeric(15,3)::text FROM public.inventory_stock_movements WHERE product_id = $1) AS ledger,
              (SELECT sum(on_hand)::numeric(15,3)::text FROM public.inventory_location_balances WHERE product_id = $1) AS locations,
              (SELECT count(*)::int FROM public.inventory_stock_movements WHERE product_id = $1 AND resulting_stock < 0) AS negative`, [product.p]);
    expect(stock).toEqual({ company: milliText(expected), ledger: milliText(expected), locations: milliText(expected), negative: 0 });
    // A bandeja produzida entrou toda no mesmo depósito.
    const [bolo] = await rows<{ stock: string }>('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE product_id = $1', [product.bolo]);
    expect(bolo!.stock).toBe(milliText(ROUNDS * 2 * 1_000));
    // A conferência (7 fórmulas da B2) não acha divergência em nenhum produto da empresa.
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
    // Nenhuma sessão ficou parada com transação aberta.
    // Sessão em transação segura ao menos a trava virtualxid (pg_locks é legível por qualquer papel; o estado no
    // pg_stat_activity fica oculto para sessões de outro papel). FIX-O19D (T-O18-08): só processo com usuário — o
    // autovacuum do Postgres também segura trava no banco (a cada minuto) e não é transação deste arquivo. NÃO usar
    // `backend_type`: ele também fica oculto (NULL) para sessão de outro login, e o filtro esconderia a sessão presa (prova
    // em evidencias/F05/FIX-O19D, sonda do autovacuum); `usesysid` é visível a qualquer papel e é NULL só nos processos do
    // servidor (autovacuum, checkpointer...).
    const [open] = await rows<{ n: number }>(`SELECT count(DISTINCT l.pid)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
      WHERE a.datname = current_database() AND l.pid <> pg_backend_pid() AND a.usesysid IS NOT NULL`);
    expect(open!.n).toBe(0);
    const report = process.env.F5_JUNCAO_O4_REPORT;
    if (report) writeFileSync(report, `${JSON.stringify({ rounds: ROUNDS, done, finalMilli: expected, adjustments }, null, 1)}\n`);
  }, 900_000);

  /* ------------------------------------------------------------------------------------------------
   * 2. Espelho do PDV v2 em Vendas
   * ---------------------------------------------------------------------------------------------- */

  it('espelho da venda do PDV v2 em Vendas (origem pdv) não baixa de novo', async () => {
    const sale = await saleV2.finalize(saleCtx(), pdvInput());
    const before = await rows<{ id: string }>('SELECT id::text AS id FROM public.inventory_stock_movements WHERE product_id = $1 ORDER BY id', [product.p]);
    const mirror = await createPostgresPosSalesBridge(database).recordSale({ scope: { ...A, businessUnitIds: [] }, sale: legacyPosSaleOf(sale), actorId: 'caixa-o4', audit: async () => undefined });
    expect(mirror).toMatchObject({ created: true });
    expect(await rows('SELECT origin, status FROM public.sales_documents WHERE id = $1', [mirror.salesDocumentId])).toEqual([{ origin: 'pdv', status: 'confirmada' }]);
    expect(await rows<{ id: string }>('SELECT id::text AS id FROM public.inventory_stock_movements WHERE product_id = $1 ORDER BY id', [product.p])).toEqual(before);
    expect(await rows("SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1", [sale.id])).toEqual([{ n: 1 }]);
  });

  /* ------------------------------------------------------------------------------------------------
   * 3. Entrada por XML com a regra de unidade do recebimento da C2
   * ---------------------------------------------------------------------------------------------- */

  it('entrada por XML no depósito de uma unidade: membro sem a unidade → 422 (o recebimento da C2 recusa o depósito); com a unidade entra; quem não tem a unidade não vê o recebimento', async () => {
    keySeq += 1;
    const doc = await received(accessKeyFor(keySeq));
    const choices: XmlEntryChoiceInput[] = [{ xmlItem: 1, productId: product.p, conversionFactor4: 120_000 }];
    await expect(xmlEntries.preview(purchaseCtx([]), { receivedDocumentId: doc, locationId: unitLocation, choices }))
      .rejects.toMatchObject({ code: 'PURCHASE_RECEIPT_LOCATION_INVALID' });
    const preview = await xmlEntries.preview(purchaseCtx([unitId]), { receivedDocumentId: doc, locationId: unitLocation, choices });
    const result = await xmlEntries.confirm(purchaseCtx([unitId]), { receivedDocumentId: doc, locationId: unitLocation, choices, previewHash: preview.previewHash, idempotencyKey: key('xml-loja') });
    expect(result).toMatchObject({ replayed: false, receipt: { status: 'confirmado', source: 'xml', receivedFiscalDocumentId: doc, businessUnitId: unitId } });
    expect(await xmlEntries.status(purchaseCtx([unitId]), doc)).toMatchObject({ entered: true, enteredBy: 'entrada_xml', receiptId: result.receiptId });
    expect(await xmlEntries.status(purchaseCtx([]), doc)).toMatchObject({ entered: true, enteredBy: 'entrada_xml', receiptId: null });
    expect(await xmlEntries.status(purchaseCtx([], { ...OWNER_ACCESS, isOwner: true }), doc)).toMatchObject({ receiptId: result.receiptId });
    expect(await rows('SELECT on_hand::text AS qty FROM public.inventory_location_balances WHERE product_id = $1 AND location_id = $2', [product.p, unitLocation]))
      .toEqual([{ qty: '24.000' }]);
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------
   * 4. Rota antiga do PDV: repetição com o caixa já fechado
   * ---------------------------------------------------------------------------------------------- */

  it('rota antiga (F2): repetir pela chave com o caixa JÁ FECHADO devolve a venda gravada; outro corpo → 409; chave nova sem caixa → POS_REGISTER_REQUIRED', async () => {
    const pos = new PosRepository(database);
    const scope = { ...A, businessUnitIds: [] as string[] };
    const register = await pos.openRegister(scope, { operator: 'Caixa antigo O4 SINTETICO', initialAmount: 0, actorId: 'caixa-o4' });
    const body = { idempotencyKey: key('antiga'), actorId: 'caixa-o4', discount: 0, subtotal: 5, total: 5,
      items: [{ productId: product.p, name: 'Copo da corrida O4', unitPrice: 5, quantity: 1 }], payments: [{ method: 'pix' as const, amount: 5 }] };
    const sale = await pos.finalizeSale(scope, body);
    await pos.closeRegister(scope, { registerId: register.id, informedAmount: 0, actorId: 'caixa-o4' });
    const movements = await rows<{ n: number }>("SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1", [sale.id]);
    await expect(pos.finalizeSale(scope, body)).resolves.toMatchObject({ id: sale.id, total: 5, status: 'concluida', registerId: register.id });
    await expect(pos.finalizeSale(scope, { ...body, payments: [{ method: 'dinheiro', amount: 5 }] })).rejects.toMatchObject({ code: 'POS_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    await expect(pos.finalizeSale(scope, { ...body, idempotencyKey: key('antiga-nova') })).rejects.toMatchObject({ code: 'POS_REGISTER_REQUIRED', statusCode: 409 });
    expect(await rows("SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1", [sale.id])).toEqual(movements);
  });

  it('nenhuma transação deste arquivo ficou aberta no servidor', async () => {
    // FIX-O19D (T-O18-08): só processo com usuário (o autovacuum também segura trava no banco e tirava o n de 0 por
    // instantes). `usesysid`, e não `backend_type`, que fica NULL para sessão de outro login (ver o comentário do teste 1).
    const result = await admin.query(`SELECT count(DISTINCT l.pid)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
      WHERE a.datname = current_database() AND l.pid <> pg_backend_pid() AND a.usesysid IS NOT NULL`);
    expect(result.rows[0]).toEqual({ n: 0 });
  });
});
