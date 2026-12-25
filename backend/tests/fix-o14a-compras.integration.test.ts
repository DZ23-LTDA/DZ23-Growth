import { createHash, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { postgresPurchaseReturnBackend } from '../api/src/purchases/returns/return.backend.js';
import { PurchaseReturnService } from '../api/src/purchases/returns/return.service.js';
import { PurchaseXmlEntryService, postgresXmlEntryBackend } from '../api/src/purchases/xml-entry/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';
import { BUYER_APPROVER, accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ, KEY_CX12, readFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';

/*
 * FIX-O14A (R3-M-01, R3-M-02, R3-B-01 e R3-B-05 da revisão independente 3 da F5-J3) no Postgres real (banco descartável dz23_o14a;
 * todas as migrações), como dz23_app (o migrador só prepara e confere). Sem migração nova: a porta das contagens cegas das compras
 * é a leitura `postgresCompanyBlindCounts` (inventory_counts sob a RLS por empresa), na mesma transação.
 *   R3-M-01 — com a contagem cega ABERTA de verdade, a prévia da devolução de compra do Estoquista sai sem o disponível do
 *             depósito × lote; quem aprova inventário vê; o 409 do razão (gravado e desfeito) sai sem o número; cancelada, volta.
 *   R3-M-02 — a prévia do recebimento manual em conferência sai sem o custo médio estimado do produto em contagem.
 *   R3-B-05 — nota que entrou por XML num depósito de OUTRA unidade: o 409 do confirm não traz o id do recebimento dela.
 *   R3-B-01 — XML primeiro, recebimento manual aberto depois: a prévia avisa (com o recebimento da nota) e o confirm passa.
 * Cada cenário roda numa EMPRESA própria (o XML SINTETICO tem um emitente só; a regra olha fornecedor e 90 dias).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const inventory = (actions: AccessAction[]): EffectiveAccess['grants'][number] => ({ resource: 'inventory', actions, ownOnly: false });
const ESTOQUISTA = accessWith(['view', 'create', 'edit'], { extra: [inventory(['view', 'create', 'edit'])] });
const CONFERENTE = accessWith(['view', 'create', 'edit', 'delete', 'approve'], { extra: [inventory(['view', 'create', 'edit', 'approve'])] });
const DONO = accessWith([], { owner: true });
const auditRequest = { id: 'req-o14a', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const keyFor = (n: number) => `352612${EMITTER_CNPJ}55001${String(8_000_000 + n).padStart(9, '0')}1${String(n).padStart(8, '0')}${n % 10}`;
const cx12With = (accessKey: string) => new TextEncoder().encode(new TextDecoder().decode(readFixture('nfe-cx12.SINTETICO.xml')).replace(KEY_CX12, accessKey));
const COMPANIES = 5;

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> } | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error as { code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> };
  }
}

type Company = { scope: PurchaseScope; establishment: string; supplier: string; copo: string; location: string };

describeWithDatabase('FIX-O14A: contagem cega nas compras e alcance das notas que entraram por XML (PostgreSQL, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let counts: InventoryCountService<LedgerSqlClient>;
  let tenantId = '';
  let scopes: PurchaseScope[] = [];
  let used = 0;
  const objects = new Map<string, Uint8Array>();
  const storage = { getObject: async (key: string) => ({ body: objects.get(key) ?? new Uint8Array() }) };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-10' });
  const now = () => new Date('2026-12-10T12:00:00.000Z');
  let noteSeq = 0;

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
  const effects = postgresPurchaseReceiptEffects({ now });
  const receipts = (at = now) => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), now: at, payable: effects });
  const xml = () => new PurchaseXmlEntryService({ backend: postgresXmlEntryBackend(database, { storage, ledger, now, payable: effects }) });
  const returns = () => new PurchaseReturnService<DatabaseTransaction>({ backend: postgresPurchaseReturnBackend(database, ledger), now });
  const ctx = (scope: PurchaseScope, actorId: string, access: EffectiveAccess = BUYER_APPROVER, businessUnitIds: string[] = []): PurchaseActorContext => ({
    scope, actorId, access, businessUnitIds,
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  const countCtx = (scope: PurchaseScope, actorId: string): InventoryActorContext => ({ scope, actorId, audit: async () => undefined });
  const key = (label: string) => `${label}-${randomUUID()}`;

  async function company(timeZone = 'America/Sao_Paulo'): Promise<Company> {
    const scope = scopes[used];
    used += 1;
    if (!scope) throw new Error('faltam empresas no cenário');
    const establishment = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', $3, 'teste:o14a') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, timeZone])).rows[0]!.id;
    const supplier = randomUUID();
    const copo = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor SINTETICO', 'cnpj', $4, 'o14a', 'o14a', 'o14a')`, [supplier, scope.tenantId, scope.companyId, EMITTER_CNPJ]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id)
      VALUES ($1, $2, $3, 'produto', 'Copo SINTETICO', 'COPO-UN', 10.00, 'dono')`, [copo, scope.tenantId, scope.companyId]);
    await database.withTenantScope(scope, (tx: DatabaseTransaction) => provisionFinanceDefaults(tx, scope));
    const location = (await database.withTenantScope(scope, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, scope, 'teste', null))).id;
    return { scope, establishment, supplier, copo, location };
  }

  /** Nota recebida SINTETICA da cx12 (NF-e autorizada, produção, emitida em 08/12/2026, total 120,00) com o XML guardado. */
  async function note(c: Company, issuedAt = '2026-12-08T12:00:00Z'): Promise<string> {
    noteSeq += 1;
    const id = randomUUID();
    const accessKey = keyFor(noteSeq);
    const body = cx12With(accessKey);
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [c.scope.tenantId, c.scope.companyId]);
      await app.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
          issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 12000, $7, 'autorizada', 'completo', 'ciencia', 'teste:o14a')`,
      [id, c.scope.tenantId, c.scope.companyId, c.establishment, accessKey, EMITTER_CNPJ, issuedAt]);
      const objectKey = `fiscal/${c.scope.tenantId}/${c.scope.companyId}/2026-12/${accessKey}-xml_recebido-${sha(body).slice(0, 16)}.xml`;
      objects.set(objectKey, body);
      await app.query(`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
          size_bytes, sha256, retention_class, retention_policy_version, created_by)
        VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', 'producao', $5, '2026-12', $6, 'application/xml', $7, $8, 'nota_fiscal', 1, 'teste:o14a')`,
      [randomUUID(), c.scope.tenantId, c.scope.companyId, id, c.establishment, objectKey, body.byteLength, sha(body)]);
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    return id;
  }

  /** A entrada por XML da nota (o comprador), num depósito escolhido; `units`: as unidades de quem dá a entrada. */
  async function xmlEntry(c: Company, doc: string, locationId = c.location, units: string[] = []) {
    const who = ctx(c.scope, 'comprador-o14a', BUYER_APPROVER, units);
    const choices = [{ xmlItem: 1, productId: c.copo, conversionFactor4: 120_000 }];
    const preview = await xml().preview(who, { receivedDocumentId: doc, locationId, choices });
    return xml().confirm(who, { receivedDocumentId: doc, locationId, choices, previewHash: preview.previewHash, idempotencyKey: key('xml') });
  }

  /** Recebimento manual SEM pedido, em conferência (o almoxarife), aberto em `openedAt`: 24 copos a 5,00. */
  async function inReview(c: Company, openedAt: string, who = ctx(c.scope, 'almoxarife-o14a', ESTOQUISTA)) {
    const service = receipts(() => new Date(openedAt));
    const { receipt } = await service.start(who, { purchaseOrderId: null, supplierPartyId: c.supplier, locationId: c.location }, key('inicio'));
    await service.setLines(who, receipt.id, [{ orderLineId: null, productId: c.copo, qtyMilli: 24_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 500,
      discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    return { id: receipt.id, preview: await service.preview(who, receipt.id) };
  }
  const confirm = (c: Company, draft: Awaited<ReturnType<typeof inReview>>, who = ctx(c.scope, 'aprovador-o14a')) => receipts().confirm(who, draft.id, {
    previewHash: draft.preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: draft.preview.pendingDivergenceIds });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    const created = await createTenantWithCompanies(admin, 'o14a-compras', COMPANIES);
    tenantId = created.tenantId;
    scopes = created.scopes as PurchaseScope[];
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['purchase_return_lines', 'purchase_returns', 'purchase_note_receipt_dismissals', 'purchase_cost_alerts', 'purchase_xml_entries', 'purchase_supplier_product_links',
          'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts', 'inventory_count_items', 'inventory_counts'];
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('ALTER TABLE public.catalog_items DISABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE tenant_id = $1', [tenantId]);
        await admin.query('ALTER TABLE public.catalog_items ENABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await admin.query('BEGIN');
      try {
        for (const table of ['fiscal_document_files', 'fiscal_received_documents']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        await admin.query('DELETE FROM public.fiscal_document_files WHERE tenant_id::text = $1', [tenantId]);
        await admin.query('DELETE FROM public.fiscal_received_documents WHERE tenant_id::text = $1', [tenantId]);
        for (const table of ['fiscal_document_files', 'fiscal_received_documents']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await cleanupEstoqueTenant(admin, tenantId, scopes.map((scope) => scope.companyId));
      // T-O14-04 (TRIAGEM-O14): sem `.catch` — falha de limpeza aparece (chave estrangeira ainda apontando para a pessoa) e
      // nenhuma pessoa do inquilino do teste fica no banco.
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
      const leftover = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM public.parties WHERE tenant_id = $1', [tenantId]);
      if (leftover.rows[0]!.n !== 0) throw new Error(`limpeza: ${leftover.rows[0]!.n} pessoa(s) do inquilino do teste ficaram no banco`);
    }
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  it('o app roda como dz23_app e o migrador como dz23_migrator', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
  });

  it('R3-M-01 + R3-M-02: com a contagem cega aberta, a prévia da devolução e a do recebimento saem sem o número para quem não aprova; cancelada, voltam', async () => {
    const c = await company();
    // 24 copos entram por um recebimento manual confirmado (a origem da devolução).
    const received = await confirm(c, await inReview(c, '2026-12-10T12:00:00.000Z'));
    const line = received.receipt.lines[0]!;
    const { count } = await counts.open(countCtx(c.scope, 'estoquista-o14a'), { locationId: c.location, blind: true, productIds: [c.copo] }, key('abre'), TODA_A_EMPRESA);
    // A porta Postgres das compras lê a mesma contagem (RLS do dz23_app, na transação das compras).
    const backend = postgresReceiptBackend(database, ledger);
    expect(await backend.transaction(c.scope, (tx) => backend.blindCounts(tx, c.scope))).toEqual([{ locationId: c.location.toLowerCase(), productIds: [c.copo.toLowerCase()] }]);

    const body = { receiptId: received.receipt.id, lines: [{ receiptLineId: line.id, qtyMilli: 1_000 }] };
    const hidden = await returns().preview(ctx(c.scope, 'estoquista-o14a', ESTOQUISTA), body);
    const hiddenLine = hidden.lines[0] as unknown as Record<string, unknown>;
    expect(hiddenLine).toMatchObject({ blindCount: true, qtyMilli: 1_000, receivedQtyMilli: 24_000 });
    for (const field of ['availableQtyMilli', 'insufficientStock', 'estimatedValueCents']) expect(hiddenLine[field], field).toBeUndefined();
    expect(hidden.blindCountActive).toBe(true);
    const seen = await returns().preview(ctx(c.scope, 'conferente-o14a', CONFERENTE), body);
    expect(seen.lines[0]).toMatchObject({ availableQtyMilli: 24_000, insufficientStock: false });
    expect(seen.previewHash).toBe(hidden.previewHash);

    // R3-M-02: recebimento manual em conferência do copo — a prévia do Estoquista sem o custo médio estimado; quem aprova vê.
    const draft = await inReview(c, '2026-12-10T13:00:00.000Z');
    expect(draft.preview.stockEffects[0]).toMatchObject({ blindCount: true, qtyMilli: 24_000 });
    expect(draft.preview.stockEffects[0]!.estimatedAverageCost).toBeUndefined();
    expect((await receipts().preview(ctx(c.scope, 'conferente-o14a', CONFERENTE), draft.id)).stockEffects[0]).toMatchObject({ estimatedAverageCost: '5.0000' });

    // O 409 do razão de verdade (a saída que passa do disponível é gravada e desfeita): sem o número para o comprador.
    await database.withTenantScope(c.scope, (tx: DatabaseTransaction) => ledger.post(tx, c.scope, 'vendedor-o14a', [{ kind: 'output', productId: c.copo, locationId: c.location,
      lotId: null, qtyMilli: 23_500, origin: { kind: 'estoque_manual', id: key('saida'), lineId: c.copo }, effectKey: key('saida'), reason: 'Saída SINTETICO' }]));
    const lines = [{ receiptLineId: line.id, qtyMilli: 2_000 }];
    const buyer = ctx(c.scope, 'comprador-o14a');
    const tryReturn = async () => {
      const preview = await returns().preview(buyer, { receiptId: received.receipt.id, lines });
      return returns().confirm(buyer, { receiptId: received.receipt.id, lines, previewHash: preview.previewHash, idempotencyKey: key('devolucao') });
    };
    // FIX-O15B (Ruling R-O15B-01): a contagem está no depósito DO RECEBIMENTO — o comprador (não aprova inventário) nem tenta:
    // 409 da contagem, sem número. O 409 de falta genérico (produto em contagem em outro depósito) está provado em memória.
    const refused = await errorOf(tryReturn());
    expect(refused).toMatchObject({ code: 'INVENTORY_COUNT_IN_PROGRESS', statusCode: 409, details: { blindCount: true } });
    expect(refused?.details?.availableQtyMilli).toBeUndefined();
    expect(refused?.message).toMatch(/contagem cega/u);

    await counts.cancel(countCtx(c.scope, 'gerente-o14a'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
    expect((await returns().preview(ctx(c.scope, 'estoquista-o14a', ESTOQUISTA), body)).lines[0]).toMatchObject({ availableQtyMilli: 500, insufficientStock: true });
    expect(await errorOf(tryReturn())).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 500 } });
  });

  it('R3-B-05: nota que entrou por XML num depósito de OUTRA unidade — o 409 do confirm não traz o recebimento dela (conta); o dono recebe', async () => {
    const c = await company();
    const unit = await createBusinessUnit(admin, c.scope, 'LOJAO14A');
    await adminCompanyScope(admin, c.scope);
    const unitLocation = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, created_by)
      VALUES ($1, $2, $3, $4, 'Depósito da loja SINTETICO', 'teste:o14a') RETURNING id::text AS id`, [c.scope.tenantId, c.scope.companyId, unit, 'LOJAO14A'])).rows[0]!.id;
    const draft = await inReview(c, '2026-12-09T12:00:00.000Z');
    const doc = await note(c);
    const entered = await xmlEntry(c, doc, unitLocation, [unit]);
    const refused = await errorOf(confirm(c, draft));
    expect(refused).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', statusCode: 409,
      details: { receiptId: draft.id, hiddenEnteredNoteRefs: 1, enteredNotes: [expect.objectContaining({ id: doc, enteredBy: 'entrada_xml', purchaseOrderId: null })] } });
    expect('receiptId' in (refused?.details?.enteredNotes as Array<Record<string, unknown>>)[0]!).toBe(false);
    expect(JSON.stringify(refused?.details)).not.toContain(entered.receipt.id);
    const owner = await errorOf(confirm(c, draft, ctx(c.scope, 'dono-o14a', DONO)));
    expect(owner).toMatchObject({ details: { hiddenEnteredNoteRefs: 0, enteredNotes: [expect.objectContaining({ id: doc, receiptId: entered.receipt.id })] } });
  });

  it('R3-B-01: XML primeiro, recebimento manual aberto depois — a prévia avisa (fora do hash) e o confirm passa (decisão mantida)', async () => {
    const c = await company();
    const doc = await note(c);
    const entered = await xmlEntry(c, doc);
    const later = await inReview(c, '2026-12-10T15:00:00.000Z');
    expect(later.preview.enteredNotesBefore).toEqual([{ id: doc, accessKey: expect.any(String), issuedAt: '2026-12-08T09:00:00.000-03:00', enteredBy: 'entrada_xml',
      receiptId: entered.receipt.id, purchaseOrderId: null, totalCents: 12_000 }]);
    expect(later.preview.hiddenEnteredNotesBefore).toBe(0);
    // O recebimento aberto ANTES da entrada (esse o confirm recusa) não recebe o aviso.
    const c2 = await company();
    const before = await inReview(c2, '2026-12-09T12:00:00.000Z');
    await xmlEntry(c2, await note(c2));
    expect((await receipts().preview(ctx(c2.scope, 'almoxarife-o14a', ESTOQUISTA), before.id)).enteredNotesBefore).toEqual([]);
    expect((await confirm(c, later)).receipt.status).toBe('confirmado');
  });

  it('FIX-F6-FINAL (ponto 4): filial no Acre — a emissão dos avisos vem com a hora de lá (mesmo instante), sem dizer o fuso configurado', async () => {
    const c = await company('America/Rio_Branco');
    const instant = '2026-12-10T04:30:00Z'; // 23h30 de 09/12 no Acre; 01h30 de 10/12 em São Paulo.
    const doc = await note(c, instant);
    const open = await inReview(c, '2026-12-09T12:00:00.000Z');
    await xmlEntry(c, doc);
    const refused = await errorOf(confirm(c, open));
    expect(refused).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', details: { enteredNotes: [expect.objectContaining({ id: doc, issuedAt: '2026-12-09T23:30:00.000-05:00' })] } });
    const later = await inReview(c, '2026-12-10T15:00:00.000Z');
    const [before] = later.preview.enteredNotesBefore!;
    expect(before).toMatchObject({ id: doc, issuedAt: '2026-12-09T23:30:00.000-05:00' });
    expect(Date.parse(before!.issuedAt!)).toBe(Date.parse(instant));
    expect(JSON.stringify([refused?.details, later.preview.enteredNotesBefore])).not.toContain('Rio_Branco');
  });

  it('nenhuma transação parada no servidor', async () => {
    const rows = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()");
    expect(rows.rows).toEqual([{ n: 0 }]);
  });
});
