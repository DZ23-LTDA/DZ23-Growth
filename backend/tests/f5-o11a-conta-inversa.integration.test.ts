import { randomInt, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ReceivedPayableService, postgresReceivedPayableBackend } from '../api/src/fiscal/received/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PostgresOpenManualReceiptStore, ReceiptNoteLinkService, postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { PostgresXmlEntryRepository } from '../api/src/purchases/xml-entry/xml-entry.repository.js';
import { validEnv } from './helpers/env.js';
import { runDownAutocommitEachStatement, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { BUYER_APPROVER, accessWith } from './helpers/purchase-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivedPayableContext } from '../api/src/fiscal/received/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';

/*
 * FIX-O11A (REQ-F5-011, caminho INVERSO do M-03 da revisão F5-J3) no Postgres real (banco descartável dz23_o11a; todas as
 * migrações até a 20261213001600), como dz23_app (o migrador só prepara e confere):
 *   - a conta da nota lançada pela F4 ANTES do recebimento manual do mesmo fornecedor → o confirm do recebimento recusa (409
 *     PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE com a nota e a conta); estoque e contas iguais (antes: a SEGUNDA conta, origem compra);
 *   - o caminho certo: "confirmar e ligar" (uma entrada no estoque, a conta da nota, nenhuma conta nova); "é outra compra"
 *     (purchases.approve) e então o confirm normal;
 *   - corrida F4 × confirm do recebimento: nunca duas contas (a nota é travada pelos dois lados);
 *   - o banco como rede: o gatilho recusa por SQL direto do app a conta NOVA do recebimento manual; ciclo up → down → up.
 * Cada cenário tem um fornecedor (CNPJ) próprio: as regras dos dois lados olham só o mesmo fornecedor.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = readSql(new URL('20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', scriptsDir));
const downSql = readSql(new URL('down/20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', scriptsDir));

const STOCKKEEPER = accessWith(['view', 'create', 'edit']);
const auditRequest = { id: 'req-o11a', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

/** CNPJ SINTETICO com dígitos verificadores válidos (um por fornecedor do cenário). */
function syntheticCnpj(): string {
  const base = Array.from({ length: 8 }, () => randomInt(10)).concat([0, 0, 0, 1]);
  const digit = (numbers: number[], weights: number[]) => {
    const rest = numbers.reduce((sum, value, index) => sum + value * weights[index]!, 0) % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const first = digit(base, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = digit([...base, first], [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return [...base, first, second].join('');
}

type PgFailure = { code?: string; message?: string; cause?: PgFailure };
async function failure(promise: Promise<unknown>): Promise<{ code?: string; message?: string } | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    let current = error as PgFailure | undefined;
    for (let depth = 0; current && depth < 5; depth += 1) {
      if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return { code: current.code, ...(current.message ? { message: current.message } : {}) };
      current = current.cause;
    }
    throw error;
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    return typeof code === 'string' ? code : `inesperado:${String(error)}`;
  }
}

describeWithDatabase('FIX-O11A: conta da nota pela F4 ANTES do recebimento manual no PostgreSQL (dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  const ids = { establishmentA: '', copo: randomUUID(), locationA: '' };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-10' });
  // Recebimentos confirmados 2 dias depois da emissão das notas (08/12): dentro da janela de 90 dias.
  const now = () => new Date('2026-12-10T12:00:00.000Z');
  let noteSeq = 0;

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
  const effects = postgresPurchaseReceiptEffects({ now });
  const receipts = () => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), now, payable: effects });
  const link = () => new ReceiptNoteLinkService<DatabaseTransaction>({ backend: { receipts: receipts(), entries: new PostgresXmlEntryRepository(), payables: effects.payables,
    openReceipts: new PostgresOpenManualReceiptStore() }, now });
  const f4 = () => new ReceivedPayableService({ backend: postgresReceivedPayableBackend(database) });
  const ctx = (scope: PurchaseScope, actorId: string, access: EffectiveAccess = BUYER_APPROVER): PurchaseActorContext => ({
    scope, actorId, access, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  const f4Ctx = (scope: PurchaseScope): ReceivedPayableContext => ({
    ...scope, actorId: 'financeiro-o11a', access: 'system', requestId: 'req-o11a-f4',
    audit: async (event, tx) => { await auditService.recordInTransaction(auditRequest, { ...event, actorId: 'financeiro-o11a' }, tx!); },
  });
  const key = (label: string) => `${label}-${randomUUID()}`;
  const categoryA = () => defaultCategoryId(A, 'fornecedores_insumos');

  async function sql<T extends Record<string, unknown>>(scope: PurchaseScope, text: string, values: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<T>(text, values)).rows;
  }

  async function asApp<T>(scope: PurchaseScope, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  /** Fornecedor SINTETICO da empresa A com CNPJ próprio. */
  async function supplier(): Promise<{ id: string; cnpj: string }> {
    const id = randomUUID();
    const cnpj = syntheticCnpj();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], $4, 'cnpj', $5, 'o11a', 'o11a', 'o11a')`, [id, A.tenantId, A.companyId, `Fornecedor ${cnpj} SINTETICO`, cnpj]);
    return { id, cnpj };
  }

  /** Nota recebida SINTETICA (NF-e autorizada, produção, emitida em 08/12/2026, total 120,00) do emitente. */
  async function note(cnpj: string): Promise<string> {
    noteSeq += 1;
    const id = randomUUID();
    const accessKey = `352612${cnpj}55001${String(9_000_000 + noteSeq).padStart(9, '0')}1${String(noteSeq).padStart(8, '0')}${noteSeq % 10}`;
    await asApp(A, async () => {
      await app.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
          issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 12000, '2026-12-08T12:00:00Z', 'autorizada', 'completo', 'ciencia', 'teste:o11a')`,
      [id, A.tenantId, A.companyId, ids.establishmentA, accessKey, cnpj]);
    }, true);
    return id;
  }

  /** A conta da nota pela tela da F4 (origem nota_recebida). */
  async function f4Payable(doc: string): Promise<string> {
    return (await f4().createPayable(f4Ctx(A), doc, { categoryId: categoryA(), idempotencyKey: key('conta-f4') })).payable.documentId;
  }

  /** Recebimento manual SEM pedido e sem nota, em conferência: 10 copos a 12,00. */
  async function inReview(supplierPartyId: string, unitPriceCents = 1200) {
    const service = receipts();
    const buyer = ctx(A, 'comprador-o11a');
    const { receipt } = await service.start(buyer, { purchaseOrderId: null, supplierPartyId, locationId: ids.locationA }, key('inicio'));
    await service.setLines(buyer, receipt.id, [{ orderLineId: null, productId: ids.copo, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents,
      discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    return { id: receipt.id, preview: await service.preview(buyer, receipt.id) };
  }
  const confirm = (draft: Awaited<ReturnType<typeof inReview>>) => receipts().confirm(ctx(A, 'comprador-o11a'), draft.id, {
    previewHash: draft.preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: draft.preview.pendingDivergenceIds });

  const stockMovements = async () => (await sql<{ n: number }>(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2',
    [A.tenantId, A.companyId]))[0]!.n;
  const payablesOf = (ref: string) => sql<{ id: string; origin: string }>(A,
    'SELECT id::text AS id, origin FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin_ref = $3 ORDER BY id', [A.tenantId, A.companyId, ref]);
  const notePayable = async (doc: string) => (await sql<{ p: string | null }>(A, 'SELECT payable_document_id::text AS p FROM public.fiscal_received_documents WHERE id = $1', [doc]))[0]!.p;
  const receiptRow = async (id: string) => (await sql<{ status: string; p: string | null; d: string | null }>(A,
    'SELECT status, payable_document_id::text AS p, received_fiscal_document_id::text AS d FROM public.purchase_receipts WHERE id = $1', [id]))[0]!;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'o11a-conta-inversa', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    const row = await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:o11a') RETURNING id::text AS id`, [A.tenantId, A.companyId]);
    ids.establishmentA = row.rows[0]!.id;
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id)
      VALUES ($1, $2, $3, 'produto', 'Copo SINTETICO', 'COPO-O11A', 10.00, 'dono')`, [ids.copo, A.tenantId, A.companyId]);
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx: DatabaseTransaction) => provisionFinanceDefaults(tx, scope));
    ids.locationA = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['purchase_note_receipt_dismissals', 'purchase_cost_alerts', 'purchase_xml_entries', 'purchase_supplier_product_links', 'purchase_receipt_divergences',
          'purchase_receipt_lines', 'purchase_receipts'];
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
        await admin.query('ALTER TABLE public.fiscal_received_documents DISABLE TRIGGER USER');
        await admin.query('DELETE FROM public.fiscal_received_documents WHERE tenant_id::text = $1', [tenantId]);
        await admin.query('ALTER TABLE public.fiscal_received_documents ENABLE TRIGGER USER');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  it('o app roda como dz23_app e o migrador como dz23_migrator; o gatilho novo está no recebimento e a função é segura', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
    expect((await admin.query(`SELECT t.tgname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner FROM pg_trigger AS t JOIN pg_proc AS p ON p.oid = t.tgfoid
      WHERE t.tgrelid = 'public.purchase_receipts'::regclass AND t.tgname = 'trg_purchase_receipts_a_open_note_payable'`)).rows)
      .toEqual([{ tgname: 'trg_purchase_receipts_a_open_note_payable', prosecdef: false, proconfig: ['search_path=pg_catalog'], owner: 'dz23_migrator' }]);
    expect((await admin.query("SELECT has_function_privilege('public', 'dz23_private.purchase_receipt_open_note_payable_guard()', 'EXECUTE') AS pub")).rows).toEqual([{ pub: false }]);
  });

  it('REQ-F5-011 caminho inverso: conta da nota pela F4 ANTES do recebimento manual → o confirm recusa (409) com a nota; nada entra e nenhuma conta nasce', async () => {
    const vendor = await supplier();
    const doc = await note(vendor.cnpj);
    const notePayableId = await f4Payable(doc);
    const draft = await inReview(vendor.id);
    const before = await stockMovements();
    const refused = await confirm(draft).then(() => null, (error: { code?: string; details?: { openNotes?: Array<{ id: string; payableDocumentId: string }> } }) => error);
    expect(refused).toMatchObject({ code: 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE', details: { receiptId: draft.id, openNotes: [{ id: doc, payableDocumentId: notePayableId, issuedAt: '2026-12-08T09:00:00.000-03:00' }] } });
    expect(await stockMovements()).toBe(before);
    expect(await payablesOf(draft.id)).toEqual([]);
    expect(await receiptRow(draft.id)).toEqual({ status: 'em_conferencia', p: null, d: null });
    expect(await notePayable(doc)).toBe(notePayableId);
  });

  it('o caminho certo: "confirmar e ligar" → uma entrada no estoque, o recebimento usa a conta da nota (nenhuma conta nova), trilha do confirm e do vínculo', async () => {
    const vendor = await supplier();
    const doc = await note(vendor.cnpj);
    const notePayableId = await f4Payable(doc);
    const draft = await inReview(vendor.id);
    const before = await stockMovements();
    const linked = await link().link(ctx(A, 'comprador-o11a'), draft.id, { receivedDocumentId: doc, idempotencyKey: key('confirma-e-liga'),
      confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } });
    expect(linked).toMatchObject({ confirmed: true, replayed: false, payableDocumentId: notePayableId });
    expect(await stockMovements()).toBe(before + 1);
    expect(await receiptRow(draft.id)).toEqual({ status: 'confirmado', p: notePayableId, d: doc });
    expect(await payablesOf(draft.id)).toEqual([]);
    expect(await payablesOf(doc)).toEqual([{ id: notePayableId, origin: 'nota_recebida' }]);
    expect(await sql(A, `SELECT kind, receipt_id::text AS r FROM public.purchase_xml_entries WHERE tenant_id = $1 AND company_id = $2 AND received_fiscal_document_id = $3`,
      [A.tenantId, A.companyId, doc])).toEqual([{ kind: 'vinculo_recebimento', r: draft.id }]);
    expect((await sql<{ action: string }>(A, `SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND record_id IN ($2, $3) AND action IN ('purchases.receipt.confirm')`,
      [tenantId, draft.id, doc])).map((row) => row.action)).toEqual(['purchases.receipt.confirm']);
    expect(await sql(A, "SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND action = 'purchases.xml_entry.link'", [tenantId])).toEqual([{ n: 1 }]);
  });

  it('"é outra compra" (purchases.approve, com motivo) no recebimento ainda em conferência; depois ele confirma com a conta DELE', async () => {
    const vendor = await supplier();
    const doc = await note(vendor.cnpj);
    const notePayableId = await f4Payable(doc);
    const draft = await inReview(vendor.id, 1300);
    const input = { receivedDocumentId: doc, receiptIds: [draft.id], reason: 'Nota da compra de janeiro; este recebimento é outra compra.' };
    expect(await codeOf(link().dismiss(ctx(A, 'estoquista-o11a', STOCKKEEPER), input))).toBe('ACCESS_ACTION_DENIED');
    expect(await link().dismiss(ctx(A, 'aprovador-o11a'), input)).toMatchObject({ dismissedReceiptIds: [draft.id], remainingOpenReceiptIds: [] });
    expect(await sql(A, "SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND action = 'purchases.receipt_note.dismiss' AND record_id = $2", [tenantId, doc]))
      .toEqual([{ n: 1 }]);
    const confirmed = await confirm(draft);
    expect(confirmed.receipt.payableDocumentId).not.toBeNull();
    expect(confirmed.receipt.payableDocumentId).not.toBe(notePayableId);
    expect(await payablesOf(draft.id)).toEqual([{ id: confirmed.receipt.payableDocumentId, origin: 'compra' }]);
  });

  it('corrida: a conta da F4 e o confirm do recebimento manual ao mesmo tempo → nunca duas contas (um dos dois recusa)', async () => {
    for (let round = 1; round <= 3; round += 1) {
      const vendor = await supplier();
      const doc = await note(vendor.cnpj);
      const draft = await inReview(vendor.id);
      const race = await Promise.allSettled([confirm(draft), f4().createPayable(f4Ctx(A), doc, { categoryId: categoryA(), idempotencyKey: key('conta-f4') })]);
      const refused = race.filter((result) => result.status === 'rejected').map((result) => (result as PromiseRejectedResult).reason as { code?: string });
      expect(refused, `rodada ${round}`).toHaveLength(1);
      expect(['PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE', 'FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT'], `rodada ${round}: ${refused[0]?.code}`).toContain(refused[0]?.code);
      const contas = [...await payablesOf(draft.id), ...await payablesOf(doc)];
      expect(contas, `rodada ${round}`).toHaveLength(1);
    }
  });

  /**
   * FIX-O12C (T-O11-02): porta de passagem — a transação pausa logo DEPOIS de pegar a trava indicada e só segue quando a porta
   * abre; a outra transação começa enquanto a primeira segura a trava. Esperamos a segunda ficar parada numa trava (pg_locks)
   * antes de abrir a porta: assim a ordem de chegada é a pedida, não a do agendador.
   */
  function passGate() {
    let reach!: () => void;
    let open!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { reach, reached, open, opened };
  }
  async function someoneWaitsOnALock(timeoutMs = 5_000): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      // pg_locks é legível por todos (pg_stat_activity esconde a espera de outro usuário); só as conexões deste banco.
      const rows = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks AS l
        WHERE NOT l.granted AND l.pid IN (SELECT a.pid FROM pg_stat_activity AS a WHERE a.datname = current_database()) AND l.pid <> pg_backend_pid()`);
      if (rows.rows[0]!.n > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }
  /** O confirm cuja transação pausa logo depois de travar o RECEBIMENTO. */
  function confirmHoldingReceipt(draft: Awaited<ReturnType<typeof inReview>>, gate: ReturnType<typeof passGate>) {
    const backend = postgresReceiptBackend(database, ledger);
    const find = backend.receipts.find.bind(backend.receipts);
    let paused = false;
    vi.spyOn(backend.receipts, 'find').mockImplementation(async (tx, scope, id, options) => {
      const found = await find(tx, scope, id, options);
      if (options?.lock && !paused) {
        paused = true;
        gate.reach();
        await gate.opened;
      }
      return found;
    });
    const service = new PurchaseReceiptService<DatabaseTransaction>({ backend, now, payable: effects });
    return service.confirm(ctx(A, 'comprador-o11a'), draft.id, { previewHash: draft.preview.previewHash, idempotencyKey: key('confirma'),
      acceptedDivergenceIds: draft.preview.pendingDivergenceIds });
  }
  /** O "confirmar e ligar" cuja transação pausa logo depois de travar a NOTA. */
  function linkHoldingNote(draft: Awaited<ReturnType<typeof inReview>>, doc: string, gate: ReturnType<typeof passGate>) {
    const own = postgresPurchaseReceiptEffects({ now });
    const lockNote = own.payables.lockNote.bind(own.payables);
    vi.spyOn(own.payables, 'lockNote').mockImplementation(async (tx, scope, noteId) => {
      const locked = await lockNote(tx, scope, noteId);
      gate.reach();
      await gate.opened;
      return locked;
    });
    const service = new ReceiptNoteLinkService<DatabaseTransaction>({ backend: { receipts: receipts(), entries: new PostgresXmlEntryRepository(), payables: own.payables,
      openReceipts: new PostgresOpenManualReceiptStore() }, now });
    return service.link(ctx(A, 'comprador-o11a'), draft.id, { receivedDocumentId: doc, idempotencyKey: key('confirma-e-liga'),
      confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } });
  }

  it('T-O11-02: confirm(R) × "confirmar e ligar"(R, N) nas duas ordens de chegada, 3 vezes → nenhum impasse (40P01): um vence, o outro recebe a recusa da regra', async () => {
    const RULE = ['PURCHASE_RECEIPT_STATUS_INVALID', 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE'];
    for (const first of ['vinculo', 'confirm'] as const) {
      for (let round = 1; round <= 3; round += 1) {
        const label = `${first} primeiro, rodada ${round}`;
        const vendor = await supplier();
        const doc = await note(vendor.cnpj);
        const notePayableId = await f4Payable(doc);
        const draft = await inReview(vendor.id);
        const stockBefore = await stockMovements();
        const gate = passGate();
        let linkRun: Promise<unknown>;
        let confirmRun: Promise<unknown>;
        if (first === 'vinculo') {
          linkRun = linkHoldingNote(draft, doc, gate);
          await gate.reached;
          confirmRun = confirm(draft);
        } else {
          confirmRun = confirmHoldingReceipt(draft, gate);
          await gate.reached;
          linkRun = link().link(ctx(A, 'comprador-o11a'), draft.id, { receivedDocumentId: doc, idempotencyKey: key('confirma-e-liga'),
            confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } });
        }
        // A porta abre sempre (mesmo se a espera falhar), para nenhuma transação ficar presa segurando trava.
        const waited = await someoneWaitsOnALock().finally(() => gate.open());
        const [linked, confirmed] = await Promise.allSettled([linkRun, confirmRun]);
        vi.restoreAllMocks();
        expect(waited, `${label}: a segunda transação espera a trava da primeira`).toBe(true);
        const codes = [linked, confirmed].filter((result) => result.status === 'rejected')
          .map((result) => ((result as PromiseRejectedResult).reason as { code?: string }).code ?? String((result as PromiseRejectedResult).reason));
        expect(codes.some((code) => /CONCURRENT_UPDATE|40P01/u.test(code)), `${label}: ${codes.join(', ')}`).toBe(false);
        expect(codes, label).toHaveLength(1);
        expect(RULE, `${label}: ${codes[0]}`).toContain(codes[0]);
        // O vínculo vence nas duas ordens (com a conta da F4 na nota, o confirm sozinho recusa ou chega depois): uma entrada, uma conta.
        expect(linked.status, label).toBe('fulfilled');
        expect(await stockMovements(), label).toBe(stockBefore + 1);
        expect(await receiptRow(draft.id), label).toEqual({ status: 'confirmado', p: notePayableId, d: doc });
        expect(await payablesOf(draft.id), label).toEqual([]);
      }
    }
  });

  it('banco: o gatilho recusa por SQL direto do app a conta NOVA (compra) do recebimento manual com nota da F4 em aberto; a conta da nota e o vínculo passam', async () => {
    const vendor = await supplier();
    // Recebimento manual de total zero (bonificação): confirma sem conta; depois a F4 lança a conta da nota (nada em aberto com conta).
    const free = await inReview(vendor.id, 0);
    const confirmed = await confirm(free);
    expect(confirmed.receipt.payableDocumentId).toBeNull();
    const doc = await note(vendor.cnpj);
    const notePayableId = await f4Payable(doc);
    // FIX-O12C (T-O11-14 a): a conta `compra` nasce NESTE caso (recebimento manual de outro fornecedor, sem nota): o caso roda
    // sozinho (`-t`) ou fora de ordem, sem depender de conta criada por outro teste do arquivo.
    const otherVendor = await supplier();
    const compra = (await confirm(await inReview(otherVendor.id))).receipt.payableDocumentId!;
    expect(compra).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await sql(A, 'SELECT origin FROM public.fin_documents WHERE id = $1', [compra])).toEqual([{ origin: 'compra' }]);
    expect(await asApp(A, () => failure(app.query('UPDATE public.purchase_receipts SET version = version + 1, payable_document_id = $2 WHERE id = $1', [free.id, compra]))))
      .toMatchObject({ code: '23514', message: 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE' });
    // A conta da própria nota (o "confirmar e ligar") passa; ligar à nota na mesma gravação (o vínculo) também.
    expect(await asApp(A, () => failure(app.query('UPDATE public.purchase_receipts SET version = version + 1, payable_document_id = $2 WHERE id = $1', [free.id, notePayableId])))).toBe('ok');
    expect(await asApp(A, () => failure(app.query('UPDATE public.purchase_receipts SET version = version + 1, payable_document_id = $2, received_fiscal_document_id = $3 WHERE id = $1',
      [free.id, compra, doc])))).toBe('ok');
    // "Outra compra" gravada para o par: a conta nova passa.
    await link().dismiss(ctx(A, 'aprovador-o11a'), { receivedDocumentId: doc, receiptIds: [free.id], reason: 'Teste do banco: outra compra.' });
    expect(await asApp(A, () => failure(app.query('UPDATE public.purchase_receipts SET version = version + 1, payable_document_id = $2 WHERE id = $1', [free.id, compra])))).toBe('ok');
  });

  it('nenhuma transação parada no servidor', async () => {
    const rows = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()");
    expect(rows.rows).toEqual([{ n: 0 }]);
  });

  it('ciclo up → down → up: recusa fora de transação; numa transação desfaz e refaz (desfeita no fim)', async () => {
    const shape = async () => (await admin.query<{ triggers: number; functions: number }>(`SELECT
      (SELECT count(*)::int FROM pg_trigger WHERE tgname = 'trg_purchase_receipts_a_open_note_payable') AS triggers,
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'purchase_receipt_open_note_payable_guard') AS functions`)).rows[0]!;
    const before = await shape();
    expect(before).toEqual({ triggers: 1, functions: 1 });
    expect(await runDownStatementByStatement(admin, downSql)).toMatchObject({ code: 'P0001', message: 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION' });
    const errors = await runDownAutocommitEachStatement(admin, downSql);
    expect(errors.map((error) => error.message)).toContain('DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION');
    expect(await shape()).toEqual(before);
    await admin.query('BEGIN');
    try {
      await admin.query(downSql);
      expect(await shape()).toEqual({ triggers: 0, functions: 0 });
      await admin.query(upSql);
      expect(await shape()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await shape()).toEqual(before);
  });
});
