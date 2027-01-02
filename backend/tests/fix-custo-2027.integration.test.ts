import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId } from '../api/src/finance/setup/index.js';
import { ReceivedPayableService, postgresReceivedPayableBackend } from '../api/src/fiscal/received/index.js';
import { PostgresFiscalReceivedRepository } from '../api/src/fiscal/received/received.repository.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { postgresPurchaseReturnBackend } from '../api/src/purchases/returns/return.backend.js';
import { postgresPurchaseReturnFinance } from '../api/src/purchases/returns/return.finance.js';
import { PurchaseReturnService } from '../api/src/purchases/returns/return.service.js';
import { PurchaseXmlEntryService, postgresXmlEntryBackend } from '../api/src/purchases/xml-entry/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { chaveNota, notaXml } from './helpers/nfe-reforma-fixtures.js';
import { accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ } from './helpers/purchase-xml-entry-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';
import type { Nota } from './helpers/nfe-reforma-fixtures.js';

/*
 * FIX-CUSTO-2027 (R-F6-34 e R-F6-35) no Postgres real (banco descartável dz23_custo27*), como dz23_app. Prova o que só o banco prova:
 * a vigência da opção do Simples em `fiscal_profile_versions.ibs_cbs_regime` (véspera e dia da mudança, 01/07/2027), a gravação dos
 * impostos por linha à parte, a conta a pagar pelo vNFTot, a devolução nos dois valores, os gatilhos, a RLS e o ciclo da migração.
 *
 * Nota do exemplo: vNF 1.000,00; ICMS 180,00; CBS 85,28; IBS 0,82; vNFTot 1.086,10 → Real/Presumido 820,00; Simples no regime regular
 * 1.000,00; Simples na guia única 1.086,10; a pagar sempre 1.086,10.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const MIGRATION = '20261222000870_f6_custo_compra_2027.sql';
const script = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n');

const BUYER = accessWith(['view', 'create', 'edit', 'approve']);
const auditRequest = { id: 'req-custo-2027', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function cnpj(base12: string): string {
  const digit = (digits: string, weights: number[]) => {
    const rest = [...digits].reduce((sum, char, index) => sum + Number(char) * weights[index]!, 0) % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const first = digit(base12, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return `${base12}${first}${digit(`${base12}${first}`, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2])}`;
}

describeWithDatabase('FIX-CUSTO-2027: custo e conta a pagar da nota de 2027 (PostgreSQL, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  const est = { real: '', presumido: '', simplesMuda: '', semPerfil: '', trocaPerfil: '' };
  const ids = { supplier: randomUUID(), paraf: randomUUID(), location: '' };
  const objects = new Map<string, Uint8Array>();
  const storage = { getObject: async (key: string) => ({ body: objects.get(key) ?? new Uint8Array() }) };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-07-10' });
  const now = () => new Date('2027-07-10T12:00:00.000Z');
  let numero = 0;

  const entradas = () => new PurchaseXmlEntryService({ backend: postgresXmlEntryBackend(database, { storage, ledger, now, payable: postgresPurchaseReceiptEffects({ now }) }) });
  const devolucoes = () => new PurchaseReturnService({ backend: postgresPurchaseReturnBackend(database, ledger), finance: postgresPurchaseReturnFinance({ now }), now });
  const ctx = (): PurchaseActorContext => ({ scope: A, actorId: 'comprador-c27', access: BUYER, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId: 'comprador-c27' }, transaction!) });

  async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    return (await admin.query<T>(text, values)).rows;
  }
  async function comoApp<T extends Record<string, unknown>>(scope: PurchaseScope, text: string, values: unknown[] = []): Promise<T[]> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await app.query<T>(text, values);
      await app.query('COMMIT');
      return result.rows;
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }
  const recusa = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => { const e = error as { code?: string; hint?: string }; return [e.code, e.hint]; });

  async function perfil(establishmentId: string, regime: string, crt: string, pis: string, ibsCbs: string, from: string, to: string | null): Promise<void> {
    await sql(`INSERT INTO public.fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime, valid_from, valid_to, reason, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'teste FIX-CUSTO-2027', 'teste:c27')`, [A.tenantId, A.companyId, establishmentId, regime, crt, pis, ibsCbs, from, to]);
  }

  /** Nota recebida SINTETICA com o XML guardado. O total da lista é o vNF (1.000,00), como vem da distribuição. */
  async function recebida(establishmentId: string, dhEmi: string, over: Partial<Nota> = {}): Promise<string> {
    numero += 1;
    const accessKey = chaveNota(numero, dhEmi.slice(2, 4) + dhEmi.slice(5, 7));
    const xml = notaXml({ accessKey, dhEmi, itens: [{ code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: '1000.00', vICMS: '180.00', vCBS: '85.28', vIBS: '0.82' }],
      totais: { vProd: '1000.00', vNF: '1000.00', vCBS: '85.28', vIBS: '0.82', vNFTot: '1086.10' }, ...over });
    const id = randomUUID();
    const objectKey = `fiscal/${A.tenantId}/${A.companyId}/${dhEmi.slice(0, 7)}/${accessKey}-xml_recebido-${sha(xml).slice(0, 16)}.xml`;
    objects.set(objectKey, xml);
    await comoApp(A, `INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
        issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
      VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 100000, $7, 'autorizada', 'completo', 'ciencia', 'teste:c27')`,
    [id, A.tenantId, A.companyId, establishmentId, accessKey, EMITTER_CNPJ, dhEmi]);
    await comoApp(A, `INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
        size_bytes, sha256, retention_class, retention_policy_version, created_by)
      VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', 'producao', $5, $6, $7, 'application/xml', $8, $9, 'nota_fiscal', 1, 'teste:c27')`,
    [randomUUID(), A.tenantId, A.companyId, id, establishmentId, dhEmi.slice(0, 7), objectKey, xml.byteLength, sha(xml)]);
    return id;
  }

  async function entrar(establishmentId: string, dhEmi: string, over: Partial<Nota> = {}) {
    const input = { receivedDocumentId: await recebida(establishmentId, dhEmi, over), locationId: ids.location };
    const preview = await entradas().preview(ctx(), input);
    const result = await entradas().confirm(ctx(), { ...input, previewHash: preview.previewHash, idempotencyKey: `c27-${randomUUID()}` });
    const [linha] = await sql<{ custo: string; movimento: string }>(`SELECT l.cost_cents::text AS custo, m.value_cents::text AS movimento FROM public.purchase_receipt_lines AS l
      JOIN public.inventory_stock_movements AS m ON m.id = l.stock_movement_id WHERE l.receipt_id = $1`, [result.receiptId]);
    const impostos = await sql(`SELECT t.issued_on::text AS issued_on, t.treatment, t.cbs_cents::int AS cbs, t.ibs_cents::int AS ibs, t.added_to_cost_cents::int AS somado, t.cbs_credit_cents::int AS credito_cbs,
      t.ibs_credit_cents::int AS credito_ibs, t.credit_status, t.payable_cents::int AS cobrado, t.amount_due_source FROM public.purchase_receipt_line_reform_taxes AS t WHERE t.receipt_id = $1`, [result.receiptId]);
    const [conta] = await sql<{ total: string }>('SELECT d.total_cents::text AS total FROM public.fin_documents AS d WHERE d.id = $1', [result.payableDocumentId]);
    return { preview, result, custo: Number(linha!.custo), movimento: Number(linha!.movimento), impostos, conta: Number(conta!.total) };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'custo-2027', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    for (const [index, field] of (['real', 'presumido', 'simplesMuda', 'semPerfil', 'trocaPerfil'] as const).entries()) {
      est[field] = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
        VALUES ($1, $2, $3, $4, $5, 'America/Sao_Paulo', 'teste:c27') RETURNING id::text AS id`, [A.tenantId, A.companyId, index === 0, `Estabelecimento ${field} SINTETICO`, cnpj(`11222333000${index + 1}`)])).rows[0]!.id;
    }
    await perfil(est.real, 'lucro_real', '3', 'nao_cumulativo', 'regular', '2026-01-01', null);
    await perfil(est.presumido, 'lucro_presumido', '3', 'cumulativo', 'regular', '2026-01-01', null);
    // A opção do Simples é por semestre: guia única até 30/06/2027, regime regular a partir de 01/07/2027.
    await perfil(est.simplesMuda, 'simples_nacional', '1', 'simples', 'simples', '2026-01-01', '2027-07-01');
    await perfil(est.simplesMuda, 'simples_nacional', '1', 'simples', 'simples_hibrido', '2027-07-01', null);
    await perfil(est.trocaPerfil, 'simples_nacional', '1', 'simples', 'simples', '2026-01-01', null);
    await sql(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor SINTETICO', 'cnpj', $4, 'c27', 'c27', 'c27')`, [ids.supplier, A.tenantId, A.companyId, EMITTER_CNPJ]);
    await sql(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, gtin, sale_price, cost_price, owner_id, tracks_lots, tracks_expiry)
      VALUES ($1, $2, $3, 'produto', 'Parafuso SINTETICO', 'PARAF-SINT-01', '7891234567895', 10.00, NULL, 'dono', false, false)`, [ids.paraf, A.tenantId, A.companyId]);
    ids.location = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
  }, 60_000);

  afterAll(async () => {
    // O perfil fiscal e a nota recebida são só-inserção e ficam; compras, estoque e títulos saem (as integrações dividem o banco no CI).
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['purchase_return_lines', 'purchase_returns', 'purchase_receipt_line_reform_taxes', 'purchase_cost_alerts', 'purchase_xml_entries', 'purchase_supplier_product_links',
          'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts'];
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
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  it('Lucro Real e Presumido: custo 820,00, a pagar 1.086,10, crédito de CBS e IBS a confirmar numa tabela própria', async () => {
    for (const establishment of [est.real, est.presumido]) {
      const entrada = await entrar(establishment, '2027-03-01T00:00:00-03:00');
      expect([entrada.custo, entrada.movimento, entrada.conta]).toEqual([82_000, 82_000, 108_610]);
      expect(entrada.impostos).toEqual([{ issued_on: '2027-03-01', treatment: 'credito_a_confirmar', cbs: 8_528, ibs: 82, somado: 0, credito_cbs: 8_528, credito_ibs: 82, credit_status: 'a_confirmar',
        cobrado: 108_610, amount_due_source: 'vnftot' }]);
      // O recebimento lido do banco traz os impostos da linha (a mesma leitura das telas e da devolução).
      expect(entrada.result.receipt.lines[0]!.reform).toMatchObject({ cbsCreditCents: 8_528, ibsCreditCents: 82, payableCents: 108_610 });
    }
  });

  it('teste 8: o Simples muda a opção em 01/07/2027 — véspera soma ao custo (1.086,10), no dia guarda o crédito (1.000,00)', async () => {
    const vespera = await entrar(est.simplesMuda, '2027-06-30T23:59:59-03:00');
    expect([vespera.custo, vespera.conta]).toEqual([108_610, 108_610]);
    expect(vespera.preview.reform).toMatchObject({ treatment: 'soma_ao_custo', reason: 'simples_guia_unica' });
    expect(vespera.impostos).toMatchObject([{ treatment: 'soma_ao_custo', somado: 8_610, credito_cbs: 0, credito_ibs: 0, credit_status: 'sem_credito' }]);
    const dia = await entrar(est.simplesMuda, '2027-07-01T00:00:00-03:00');
    expect([dia.custo, dia.conta]).toEqual([100_000, 108_610]);
    expect(dia.preview.reform).toMatchObject({ treatment: 'credito_a_confirmar', reason: 'simples_regime_regular' });
    expect(dia.impostos).toMatchObject([{ somado: 0, credito_cbs: 8_528, credito_ibs: 82, credit_status: 'a_confirmar' }]);
  });

  it('nota de 28/02/2027 recebida depois: custo e conta de antes da cobrança, nenhuma linha de imposto', async () => {
    const entrada = await entrar(est.real, '2027-02-28T23:59:59-03:00');
    expect([entrada.custo, entrada.conta]).toEqual([82_000, 100_000]);
    expect(entrada.impostos).toEqual([]);
    expect(entrada.preview.reform).toBeUndefined();
  });

  it('sem perfil fiscal e sem vNFTot: soma ao custo e a conta sai pelo valor calculado', async () => {
    const entrada = await entrar(est.semPerfil, '2027-04-01T10:00:00-03:00', { totais: { vProd: '1000.00', vNF: '1000.00', vCBS: '85.28', vIBS: '0.82' } });
    expect([entrada.custo, entrada.conta]).toEqual([108_610, 108_610]);
    expect(entrada.impostos).toMatchObject([{ amount_due_source: 'calculado' }]);
  });

  it('devolução em duas partes: o estoque volta por 820,00 e a conta por 1.086,10, sem sobrar centavo', async () => {
    const { result } = await entrar(est.real, '2027-03-01T10:00:00-03:00');
    const lineId = result.receipt.lines[0]!.id;
    const devolver = async (qtyMilli: number) => {
      const lines = [{ receiptLineId: lineId, qtyMilli }];
      const preview = await devolucoes().preview(ctx(), { receiptId: result.receiptId, lines });
      return (await devolucoes().confirm(ctx(), { receiptId: result.receiptId, lines, previewHash: preview.previewHash, idempotencyKey: `dev-${randomUUID()}` })).purchaseReturn;
    };
    const primeira = await devolver(4_000);
    const segunda = await devolver(6_000);
    expect(primeira).toMatchObject({ payableValueCents: 43_444, abatedCents: 43_444, supplierCreditCents: 0 });
    expect(segunda).toMatchObject({ payableValueCents: 65_166, abatedCents: 65_166, supplierCreditCents: 0 });
    expect(primeira.valueCents + primeira.costDifferenceCents + segunda.valueCents + segunda.costDifferenceCents).toBe(82_000);
    expect(await sql('SELECT i.status, (i.amount_cents - i.paid_cents)::int AS aberto FROM public.fin_installments AS i WHERE i.document_id = $1', [result.payableDocumentId]))
      .toEqual([{ status: expect.any(String) as string, aberto: 0 }]);
    expect((await devolucoes().list(ctx(), { receiptId: result.receiptId })).items.map((item) => item.payableValueCents).sort()).toEqual([43_444, 65_166]);
    // O banco recusa devolução de linha de 2027 sem a parte da conta, ou acima do cobrado.
    expect(await recusa(comoApp(A, `INSERT INTO public.purchase_return_lines (id, tenant_id, company_id, return_id, line_no, receipt_line_id, product_id, qty, stock_movement_id, value_cents, created_by)
      VALUES (gen_random_uuid(), $1, $2, $3, 2, $4, $5, 1, gen_random_uuid(), 0, 'x')`, [A.tenantId, A.companyId, primeira.id, lineId, ids.paraf]))).toEqual(['23514', expect.stringMatching(/^DZ23_PURCHASE_RETURN_/u)]);
  });

  it.each([
    // Metade de 1.086,11 arredonda para cima nas duas pontas (passaria 1 centavo do cobrado); metade de 1.086,13, para baixo (sobraria 1 na conta).
    ['1000.01', '1086.11', 108_611], ['1000.03', '1086.13', 108_613],
  ])('FIX-F6-W6: duas pessoas devolvem metades da mesma linha ao mesmo tempo (nota de %s, cobrado %s): uma refaz a prévia e a conta fecha ao centavo', async (valor, cobrado, cents) => {
    const { result } = await entrar(est.semPerfil, '2027-03-02T10:00:00-03:00', {
      itens: [{ code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: valor, vCBS: '85.28', vIBS: '0.82' }], totais: { vProd: valor, vNF: valor, vCBS: '85.28', vIBS: '0.82', vNFTot: cobrado },
    });
    // As duas confirmações só chegam ao razão (que trava o produto) depois que ambas leram "nada devolvido ainda".
    let chegaram = 0;
    let soltar: () => void = () => undefined;
    const juntas = new Promise<void>((resolve) => { soltar = resolve; });
    const corrida = Object.create(ledger, { post: { value: async (...args: Parameters<typeof ledger.post>) => {
      chegaram += 1;
      if (chegaram >= 2) soltar();
      await juntas;
      return ledger.post(...args);
    } } }) as typeof ledger;
    const servico = new PurchaseReturnService({ backend: postgresPurchaseReturnBackend(database, corrida), finance: postgresPurchaseReturnFinance({ now }), now });
    const lines = [{ receiptLineId: result.receipt.lines[0]!.id, qtyMilli: 5_000 }];
    const pedido = async () => ({ receiptId: result.receiptId, lines, previewHash: (await devolucoes().preview(ctx(), { receiptId: result.receiptId, lines })).previewHash, idempotencyKey: `dev-${randomUUID()}` });
    const [um, dois] = [await pedido(), await pedido()];
    const fim = await Promise.allSettled([servico.confirm(ctx(), um), servico.confirm(ctx(), dois)]);
    const recusadas = fim.flatMap((item) => (item.status === 'rejected' ? [item.reason as { code?: string; statusCode?: number }] : []));
    expect(recusadas.map((item) => [item.code, item.statusCode])).toEqual([['PURCHASE_RETURN_PREVIEW_STALE', 409]]);
    await devolucoes().confirm(ctx(), await pedido());
    expect(await sql(`SELECT sum(l.payable_value_cents)::int AS devolvido, count(*)::int AS partes FROM public.purchase_return_lines AS l WHERE l.receipt_line_id = $1`, [lines[0]!.receiptLineId]))
      .toEqual([{ devolvido: cents, partes: 2 }]);
    expect(await sql('SELECT (i.amount_cents - i.paid_cents)::int AS aberto FROM public.fin_installments AS i WHERE i.document_id = $1', [result.payableDocumentId])).toEqual([{ aberto: 0 }]);
  }, 60_000);

  it('FIX-F6-W6: o perfil fiscal muda enquanto a entrada é confirmada: 409, nada é gravado; a prévia nova traz a regra nova', async () => {
    const input = { receivedDocumentId: await recebida(est.trocaPerfil, '2027-03-03T10:00:00-03:00'), locationId: ids.location };
    const preview = await entradas().preview(ctx(), input);
    expect(preview.reform).toMatchObject({ treatment: 'soma_ao_custo' });
    // O XML é lido fora de qualquer transação, entre a leitura do perfil e a gravação: é aqui que a troca acontece.
    const lento = { getObject: async (key: string) => {
      await sql('UPDATE public.fiscal_profile_versions SET superseded_at = recorded_at, superseded_by = $2 WHERE establishment_id = $1 AND superseded_at IS NULL', [est.trocaPerfil, 'teste:c27']);
      await perfil(est.trocaPerfil, 'lucro_presumido', '3', 'cumulativo', 'regular', '2026-01-01', null);
      return storage.getObject(key);
    } };
    const servico = new PurchaseXmlEntryService({ backend: postgresXmlEntryBackend(database, { storage: lento, ledger, now, payable: postgresPurchaseReceiptEffects({ now }) }) });
    await expect(servico.confirm(ctx(), { ...input, previewHash: preview.previewHash, idempotencyKey: `c27-${randomUUID()}` })).rejects.toMatchObject({ code: 'PURCHASE_XML_PREVIEW_STALE', statusCode: 409 });
    expect(await sql('SELECT 1 AS n FROM public.purchase_receipts WHERE received_fiscal_document_id = $1', [input.receivedDocumentId])).toEqual([]);
    expect((await entradas().preview(ctx(), input)).reform).toMatchObject({ treatment: 'credito_a_confirmar', reason: 'regime_regular' });
  });
  it('conta lançada pela tela das notas recebidas: 1.086,10; a entrada por XML depois só liga', async () => {
    const id = await recebida(est.presumido, '2027-04-05T10:00:00-03:00');
    const service = new ReceivedPayableService({ backend: postgresReceivedPayableBackend(database, storage), now });
    const context = { ...A, actorId: 'comprador-c27', access: 'system' as const, audit: async (event: AuditEvent, transaction: DatabaseTransaction | undefined) => {
      await auditService.recordInTransaction(auditRequest, { ...event, actorId: 'comprador-c27' }, transaction!); } };
    const created = await service.createPayable(context, id, { categoryId: defaultCategoryId(A, 'fornecedores_insumos'), idempotencyKey: `conta-${randomUUID()}` });
    expect(created.payable.totalCents).toBe(108_610);
    const input = { receivedDocumentId: id, locationId: ids.location };
    const preview = await entradas().preview(ctx(), input);
    const result = await entradas().confirm(ctx(), { ...input, previewHash: preview.previewHash, idempotencyKey: `c27-${randomUUID()}` });
    expect(result.payableDocumentId).toBe(created.payable.documentId);
  });

  it('valor devido gravado uma vez: o app grava na captura, a visão mostra e o banco recusa trocar', async () => {
    const id = await recebida(est.real, '2027-05-05T10:00:00-03:00');
    const repository = new PostgresFiscalReceivedRepository();
    await database.withTenantScope(A, async (tx) => {
      await repository.markXmlDownloaded(tx, A, id, now().toISOString());
      await repository.recordAmountDue(tx, A, id, { source: 'vnftot', cents: 108_610 });
      await repository.recordAmountDue(tx, A, id, { source: 'calculado', cents: 1 });
    });
    const page = await database.withTenantScope(A, (tx) => repository.list(tx, A, { limit: 100 }, now().toISOString()));
    expect(page.items.find((item) => item.id === id)).toMatchObject({ totalCents: 100_000, amountDue: { source: 'vnftot', cents: 108_610 } });
    expect(await recusa(comoApp(A, 'UPDATE public.fiscal_received_documents SET amount_due_cents = 1 WHERE id = $1', [id]))).toEqual(['23514', 'DZ23_FISCAL_RECEIVED_AMOUNT_DUE_IMMUTABLE']);
  });

  it('impostos da linha: outra empresa não vê, ninguém altera nem apaga, e só entram com a linha do XML', async () => {
    const [linha] = await sql<{ id: string; receipt_id: string; receipt_line_id: string }>('SELECT id::text AS id, receipt_id::text AS receipt_id, receipt_line_id::text AS receipt_line_id FROM public.purchase_receipt_line_reform_taxes WHERE company_id = $1 LIMIT 1', [A.companyId]);
    expect((await comoApp(A, 'SELECT 1 AS n FROM public.purchase_receipt_line_reform_taxes')).length).toBeGreaterThan(0);
    expect(await comoApp(B, 'SELECT 1 AS n FROM public.purchase_receipt_line_reform_taxes')).toEqual([]);
    expect((await recusa(comoApp(A, 'UPDATE public.purchase_receipt_line_reform_taxes SET cbs_credit_cents = 0 WHERE id = $1', [linha!.id])))?.[0]).toBe('42501');
    expect((await recusa(comoApp(A, 'DELETE FROM public.purchase_receipt_line_reform_taxes WHERE id = $1', [linha!.id])))?.[0]).toBe('42501');
    const inserir = (scope: PurchaseScope) => comoApp(scope, `INSERT INTO public.purchase_receipt_line_reform_taxes (tenant_id, company_id, receipt_id, receipt_line_id, issued_on, treatment, cbs_cents, ibs_cents,
        mono_cbs_cents, mono_ibs_cents, selective_cents, added_to_cost_cents, cbs_credit_cents, ibs_credit_cents, credit_status, payable_cents, amount_due_source, created_by)
      VALUES ($1, $2, $3, $4, '2027-03-01', 'soma_ao_custo', 1, 0, 0, 0, 0, 1, 0, 0, 'sem_credito', 1, 'vnftot', 'x')`, [A.tenantId, A.companyId, linha!.receipt_id, linha!.receipt_line_id]);
    expect(await recusa(inserir(A))).toEqual(['23514', 'DZ23_PURCHASE_REFORM_TAXES_LINE_INVALID']);
    expect(await recusa(inserir(B))).not.toBeNull();
  });

  it('migração: o down recusa com compra de 2027 gravada; sem ela, down e up voltam ao mesmo esquema', async () => {
    await admin.query('BEGIN');
    try {
      expect((await recusa(admin.query(script(`down/${MIGRATION}`))))?.[0]).toBe('P0001');
    } finally {
      await admin.query('ROLLBACK');
    }
    const esquema = async () => (await admin.query<{ item: string }>(`SELECT table_name || '.' || column_name || ':' || data_type AS item FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name IN ('fiscal_received_documents', 'purchase_returns', 'purchase_return_lines', 'purchase_receipt_line_reform_taxes')
      UNION ALL SELECT conname || ':' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid IN ('public.purchase_returns'::regclass, 'public.purchase_return_lines'::regclass, 'public.fiscal_received_documents'::regclass)
      UNION ALL SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('public.purchase_returns'::regclass, 'public.purchase_return_lines'::regclass, 'public.fiscal_received_documents'::regclass)
      ORDER BY 1`)).rows.map((row) => row.item);
    const antes = await esquema();
    await admin.query('BEGIN');
    try {
      for (const statement of ['ALTER TABLE public.fiscal_received_documents NO FORCE ROW LEVEL SECURITY', 'ALTER TABLE public.fiscal_received_documents DISABLE TRIGGER USER',
        'UPDATE public.fiscal_received_documents SET amount_due_source = NULL, amount_due_cents = NULL WHERE amount_due_source IS NOT NULL', 'ALTER TABLE public.fiscal_received_documents ENABLE TRIGGER USER',
        'ALTER TABLE public.fiscal_received_documents FORCE ROW LEVEL SECURITY', 'ALTER TABLE public.purchase_return_lines DISABLE TRIGGER USER', 'ALTER TABLE public.purchase_returns DISABLE TRIGGER USER',
        'DELETE FROM public.purchase_return_lines', 'DELETE FROM public.purchase_returns', 'ALTER TABLE public.purchase_return_lines ENABLE TRIGGER USER', 'ALTER TABLE public.purchase_returns ENABLE TRIGGER USER',
        'DELETE FROM public.purchase_receipt_line_reform_taxes']) await admin.query(statement);
      await admin.query(script(`down/${MIGRATION}`));
      const semMigracao = await esquema();
      expect(semMigracao.some((item) => /payable_value_cents|amount_due|reform_taxes/u.test(item))).toBe(false);
      await admin.query(script(MIGRATION));
      expect(await esquema()).toEqual(antes);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
