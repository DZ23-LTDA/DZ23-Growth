import { createHash, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { postgresPurchaseCredits } from '../api/src/reports/library/purchase-credits.reader.js';
import { boughtCredits } from '../api/src/reports/reconciliation/raw-sale-taxes.js';
import { postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { PurchaseXmlEntryService, postgresXmlEntryBackend } from '../api/src/purchases/xml-entry/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ } from './helpers/purchase-xml-entry-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';

/*
 * FIX-PEND-78 (CPC 16) no Postgres real (banco descartável dz23_fixp78), como dz23_app: a entrada por XML lê o regime do perfil
 * fiscal (F4-C2, `fiscal_profile_versions`) do ESTABELECIMENTO que recebeu a nota, na data de emissão no fuso dele, e abate do
 * custo só os créditos recuperáveis — Simples nada; Presumido o ICMS; Real não cumulativo ICMS, PIS e COFINS. IPI e ICMS-ST ficam.
 * Prova também: versão corrigida (fechada) não vale; a data de emissão no fuso do estabelecimento escolhe a vigência; o custo
 * gravado (linha do recebimento, movimento e saldo do razão) é o líquido; a trilha guarda o regime e o crédito.
 *
 * Nota de crédito SINTETICA (a mesma do teste de unidade): Simples 105750 + 35083 = 140833 (= vNF); Presumido 87750 + 31083;
 * Real 80096 + 28347 (PIS e COFINS sem o ICMS na base).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const STOCKKEEPER = accessWith(['view', 'create', 'edit']);
const auditRequest = { id: 'req-fix-pend-78', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const keyFor = (n: number) => `352612${EMITTER_CNPJ}55001${String(7_800_000 + n).padStart(9, '0')}1${String(n).padStart(8, '0')}${n % 10}`;

/** CNPJ numérico válido a partir de 12 dígitos (dígitos verificadores da Receita). */
function cnpj(base12: string): string {
  const digit = (digits: string, weights: number[]) => {
    const rest = [...digits].reduce((sum, char, index) => sum + Number(char) * weights[index]!, 0) % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const first = digit(base12, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return `${base12}${first}${digit(`${base12}${first}`, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2])}`;
}

function creditXml(accessKey: string): Uint8Array {
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe${accessKey}"><ide><tpAmb>1</tpAmb></ide><emit><CNPJ>${EMITTER_CNPJ}</CNPJ></emit>
<det nItem="1"><prod><cProd>PARAF-SINT-01</cProd><cEAN>7891234567895</cEAN><xProd>Parafuso SINTETICO</xProd><uCom>UN</uCom><qCom>100.0000</qCom><vUnCom>10.00</vUnCom><vProd>1000.00</vProd></prod>
<imposto><ICMS><ICMS00><CST>00</CST><vICMS>180.00</vICMS></ICMS00></ICMS><IPI><cEnq>999</cEnq><IPITrib><CST>50</CST><vIPI>50.00</vIPI></IPITrib></IPI>
<PIS><PISAliq><CST>01</CST><vPIS>16.50</vPIS></PISAliq></PIS><COFINS><COFINSAliq><CST>01</CST><vCOFINS>76.00</vCOFINS></COFINSAliq></COFINS></imposto></det>
<det nItem="2"><prod><cProd>PORCA-SINT-02</cProd><cEAN>SEM GTIN</cEAN><xProd>Porca SINTETICA</xProd><uCom>UN</uCom><qCom>3.0000</qCom><vUnCom>111.11</vUnCom><vProd>333.33</vProd></prod>
<imposto><ICMS><ICMS10><CST>10</CST><vICMS>40.00</vICMS><vICMSST>15.00</vICMSST></ICMS10></ICMS>
<PIS><PISAliq><CST>01</CST><vPIS>5.50</vPIS></PISAliq></PIS><COFINS><COFINSAliq><CST>01</CST><vCOFINS>25.33</vCOFINS></COFINSAliq></COFINS></imposto></det>
<total><ICMSTot><vProd>1333.33</vProd><vFrete>10.00</vFrete><vIPI>50.00</vIPI><vST>15.00</vST><vNF>1408.33</vNF></ICMSTot></total></infNFe></NFe></nfeProc>`);
}

describeWithDatabase('FIX-PEND-78: custo de aquisição pelo regime do estabelecimento (PostgreSQL, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  const est = { simples: '', presumidoDepoisReal: '', real: '', corrigido: '', semPerfil: '' };
  const ids = { supplier: randomUUID(), paraf: randomUUID(), porca: randomUUID(), location: '' };
  const objects = new Map<string, Uint8Array>();
  const storage = { getObject: async (key: string) => ({ body: objects.get(key) ?? new Uint8Array() }) };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-03-10' });
  const now = () => new Date('2027-03-10T12:00:00.000Z');
  let noteNumber = 0;

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
  /** `payable`: a nota também gera a conta a pagar. */
  const service = (payable = false) => new PurchaseXmlEntryService({ backend: postgresXmlEntryBackend(database, { storage, ledger, now, ...(payable ? { payable: postgresPurchaseReceiptEffects({ now }) } : {}) }) });
  const ctx = (actorId: string): PurchaseActorContext => ({
    scope: A, actorId, access: STOCKKEEPER, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });

  async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    return (await admin.query<T>(text, values)).rows;
  }

  async function profile(establishmentId: string, regime: string, crt: string, pisCofins: string, validFrom: string, validTo: string | null): Promise<void> {
    await sql(`INSERT INTO public.fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime, valid_from, valid_to, reason, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'teste FIX-PEND-78', 'teste:fix-pend-78')`,
    [A.tenantId, A.companyId, establishmentId, regime, crt, pisCofins, crt === '3' ? 'regular' : 'simples', validFrom, validTo]);
  }

  /** Nota recebida SINTETICA (autorizada, produção) do estabelecimento, com o XML guardado. */
  async function received(establishmentId: string, issuedAt: string): Promise<{ id: string; accessKey: string }> {
    noteNumber += 1;
    const accessKey = keyFor(noteNumber);
    const xml = creditXml(accessKey);
    const id = randomUUID();
    const objectKey = `fiscal/${A.tenantId}/${A.companyId}/2026-12/${accessKey}-xml_recebido-${sha(xml).slice(0, 16)}.xml`;
    objects.set(objectKey, xml);
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
      await app.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
          issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 140833, $7, 'autorizada', 'completo', 'ciencia', 'teste:fix-pend-78')`,
      [id, A.tenantId, A.companyId, establishmentId, accessKey, EMITTER_CNPJ, issuedAt]);
      await app.query(`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
          size_bytes, sha256, retention_class, retention_policy_version, created_by)
        VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', 'producao', $5, '2026-12', $6, 'application/xml', $7, $8, 'nota_fiscal', 1, 'teste:fix-pend-78')`,
      [randomUUID(), A.tenantId, A.companyId, id, establishmentId, objectKey, xml.byteLength, sha(xml)]);
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    return { id, accessKey };
  }

  async function enter(establishmentId: string, issuedAt = '2026-12-08T12:00:00Z', payable = false) {
    const note = await received(establishmentId, issuedAt);
    const input = { receivedDocumentId: note.id, locationId: ids.location };
    const preview = await service(payable).preview(ctx('estoquista-p78'), input);
    const result = await service(payable).confirm(ctx('estoquista-p78'), { ...input, previewHash: preview.previewHash, idempotencyKey: `p78-${randomUUID()}`,
      ...(preview.reform && preview.reform.pendingReviewIds.length > 0 ? { acceptedReviewIds: preview.reform.pendingReviewIds } : {}) });
    const lines = await sql<{ item: number; cost: string }>(`SELECT l.xml_item_number AS item, l.cost_cents::text AS cost FROM public.purchase_receipt_lines AS l
      WHERE l.receipt_id = $1 ORDER BY l.line_no`, [result.receiptId]);
    const movements = await sql<{ product: string; value: string }>(`SELECT m.product_id::text AS product, m.value_cents::text AS value FROM public.inventory_stock_movements AS m
      WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.origin_kind = 'purchase_receipt' AND m.origin_id = $3 ORDER BY m.value_cents DESC`, [A.tenantId, A.companyId, result.receiptId]);
    return { preview, result, lines: lines.map((row) => [row.item, Number(row.cost)]), movements: movements.map((row) => [row.product, Number(row.value)]) };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'fix-pend-78', 1);
    tenantId = created.tenantId;
    [A] = created.scopes as [PurchaseScope];
    const establishment = async (field: keyof typeof est, base12: string, headOffice: boolean) => {
      const row = await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
        VALUES ($1, $2, $3, $4, $5, 'America/Sao_Paulo', 'teste:fix-pend-78') RETURNING id::text AS id`, [A.tenantId, A.companyId, headOffice, `Estabelecimento ${field} SINTETICO`, cnpj(base12)]);
      est[field] = row.rows[0]!.id;
    };
    await establishment('simples', '112223330001', true);
    await establishment('presumidoDepoisReal', '112223330002', false);
    await establishment('real', '112223330003', false);
    await establishment('corrigido', '112223330004', false);
    await establishment('semPerfil', '112223330005', false);
    await profile(est.simples, 'simples_nacional', '1', 'simples', '2026-01-01', null);
    await profile(est.presumidoDepoisReal, 'lucro_presumido', '3', 'cumulativo', '2026-01-01', '2027-01-01');
    await profile(est.presumidoDepoisReal, 'lucro_real', '3', 'nao_cumulativo', '2027-01-01', null);
    await profile(est.real, 'lucro_real', '3', 'nao_cumulativo', '2026-01-01', null);
    // Correção (bi-temporal): gravado como Presumido, corrigido para Real na MESMA vigência (fecha a corrente e insere a nova).
    await profile(est.corrigido, 'lucro_presumido', '3', 'cumulativo', '2026-01-01', null);
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      await admin.query(`UPDATE public.fiscal_profile_versions SET superseded_at = now(), superseded_by = 'teste:fix-pend-78'
        WHERE tenant_id = $1 AND company_id = $2 AND establishment_id = $3 AND superseded_at IS NULL`, [A.tenantId, A.companyId, est.corrigido]);
      await admin.query(`INSERT INTO public.fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime, valid_from, reason, created_by)
        VALUES ($1, $2, $3, 'lucro_real', '3', 'nao_cumulativo', 'regular', '2026-01-01', 'correção FIX-PEND-78', 'teste:fix-pend-78')`, [A.tenantId, A.companyId, est.corrigido]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    await sql(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor SINTETICO', 'cnpj', $4, 'p78', 'p78', 'p78')`, [ids.supplier, A.tenantId, A.companyId, EMITTER_CNPJ]);
    for (const [id, name, sku, gtin] of [[ids.paraf, 'Parafuso', 'PARAF-SINT-01', '7891234567895'], [ids.porca, 'Porca', 'PORCA-SINT-02', null]] as const) {
      await sql(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, gtin, sale_price, cost_price, owner_id, tracks_lots, tracks_expiry)
        VALUES ($1, $2, $3, 'produto', $4, $5, $6, 10.00, NULL, 'dono', false, false)`, [id, A.tenantId, A.companyId, `${name} SINTETICO`, sku, gtin]);
    }
    ids.location = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
  }, 60_000);

  afterAll(async () => {
    // Banco descartável (dz23_fixp78, apagado no fim da tarefa): o perfil fiscal é só-inserção, então só a parte de estoque e
    // compras é limpa como nas integrações da F5.
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['purchase_receipt_line_reform_taxes', 'purchase_xml_entries', 'purchase_supplier_product_links', 'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts'];
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  it('o app roda como dz23_app', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
  });

  it('Simples Nacional: nada abatido — custo = vNF (140833) na linha, no movimento e no saldo', async () => {
    const { preview, lines, movements, result } = await enter(est.simples);
    expect(preview.acquisitionCredit).toMatchObject({ regime: 'simples_nacional', reason: 'simples_sem_credito' });
    expect(preview.totals).toEqual({ goodsCents: 133_333, totalCostCents: 140_833, recoverableCreditCents: 0 });
    expect(lines).toEqual([[1, 105_750], [2, 35_083]]);
    expect(movements).toEqual([[ids.paraf, 105_750], [ids.porca, 35_083]]);
    expect(result.receipt.totalCostCents).toBe(140_833);
  });

  it('Lucro Presumido (nota de 08/12/2026): abate o ICMS — 87750 e 31083; PIS/COFINS, IPI e ST ficam', async () => {
    const { preview, lines, movements } = await enter(est.presumidoDepoisReal, '2026-12-08T12:00:00Z');
    expect(preview.acquisitionCredit).toMatchObject({ regime: 'lucro_presumido', reason: 'presumido_abate_icms', abates: { icms: true, pisCofins: false, ipi: false, icmsSt: false } });
    expect(preview.lines.map((line) => [line.xmlItem, line.recoverableCredits])).toEqual([
      [1, { icmsCents: 18_000, pisCents: 0, cofinsCents: 0, totalCents: 18_000 }], [2, { icmsCents: 4_000, pisCents: 0, cofinsCents: 0, totalCents: 4_000 }]]);
    expect(preview.totals).toEqual({ goodsCents: 133_333, totalCostCents: 118_833, recoverableCreditCents: 22_000 });
    expect(lines).toEqual([[1, 87_750], [2, 31_083]]);
    expect(movements).toEqual([[ids.paraf, 87_750], [ids.porca, 31_083]]);
  });

  it('a data de emissão no fuso do estabelecimento escolhe a vigência: 31/12 às 23h30 em São Paulo (02h30 UTC de 01/01) ainda é Presumido', async () => {
    const before = await enter(est.presumidoDepoisReal, '2027-01-01T02:30:00Z');
    expect(before.preview.acquisitionCredit.regime).toBe('lucro_presumido');
    expect(before.lines).toEqual([[1, 87_750], [2, 31_083]]);
    const after = await enter(est.presumidoDepoisReal, '2027-01-01T03:30:00Z');
    expect(after.preview.acquisitionCredit.regime).toBe('lucro_real');
    // PIS e COFINS valem até 28/02/2027: em 01/01/2027 o Real ainda se credita deles, sem nada a conferir.
    expect(after.preview.reform).toBeUndefined();
    expect(after.lines).toEqual([[1, 80_096], [2, 28_347]]);
  });

  it('fim de PIS e COFINS: 28/02/2027 às 23h30 em São Paulo ainda abate; em 01/03 o Real abate só o ICMS e a pessoa confere o destaque', async () => {
    const last = await enter(est.real, '2027-03-01T02:30:00Z');
    expect(last.preview.reform).toBeUndefined();
    expect(last.lines).toEqual([[1, 80_096], [2, 28_347]]);
    const first = await enter(est.real, '2027-03-01T03:30:00Z');
    expect(first.preview.acquisitionCredit).toMatchObject({ regime: 'lucro_real', reason: 'real_abate_icms_2027' });
    expect(first.preview.reform?.pendingReviewIds).toEqual(['PIS_COFINS_EM_2027:1', 'PIS_COFINS_EM_2027:2']);
    expect(first.lines).toEqual([[1, 87_750], [2, 31_083]]);
  });

  it('Lucro Real não cumulativo: abate ICMS, PIS e COFINS — 80096 e 28347 (Σ 108443 = 140833 − 32390); trilha com o regime e o crédito', async () => {
    const { preview, lines, movements, result } = await enter(est.real);
    expect(preview.acquisitionCredit).toMatchObject({ regime: 'lucro_real', reason: 'real_abate_icms_pis_cofins' });
    expect(preview.totals).toEqual({ goodsCents: 133_333, totalCostCents: 108_443, recoverableCreditCents: 32_390 });
    expect(lines).toEqual([[1, 80_096], [2, 28_347]]);
    expect(movements).toEqual([[ids.paraf, 80_096], [ids.porca, 28_347]]);
    expect(await sql<{ cost: string }>('SELECT total_cost_cents::text AS cost FROM public.purchase_receipts WHERE id = $1', [result.receiptId])).toEqual([{ cost: '108443' }]);
    // A trilha guarda `changes` como { campo: [antes, depois] }.
    const audit = await sql<{ credit: Record<string, unknown> }>(`SELECT changes -> 'acquisitionCredit' -> 1 AS credit FROM public.audit_trail
      WHERE tenant_id = $1 AND action = 'purchases.xml_entry.confirm' AND changes -> 'receiptId' ->> 1 = $2`, [tenantId, result.receiptId]);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.credit).toEqual({ regime: 'lucro_real', reason: 'real_abate_icms_pis_cofins', recoverableCreditCents: 32_390,
      abates: { icms: true, pisCofins: true, ipi: false, icmsSt: false } });
  });

  it('nota de janeiro de 2027 no Lucro Real: a DRE abate o crédito no mês da conta, igual à conferência diária; no Simples, nada', async () => {
    const period = { from: '2027-01-01', to: '2027-01-31' };
    const credits = async () => [await database.withTenantScope(A, (tx: DatabaseTransaction) => postgresPurchaseCredits(tx, A, period)),
      await database.withTenantScope(A, (tx: DatabaseTransaction) => boughtCredits(tx, { ...A, timeZone: 'America/Sao_Paulo', today: '2027-01-15', ...period }))];
    expect(await credits()).toEqual([{ purchaseCredits: [], reformCredits: [] }, { credits: 0n, reform: 0n }]);
    await database.withTenantScope(A, (tx: DatabaseTransaction) => provisionFinanceDefaults(tx, A));
    await enter(est.simples, '2027-01-11T12:00:00Z', true);
    expect(await credits()).toEqual([{ purchaseCredits: [], reformCredits: [] }, { credits: 0n, reform: 0n }]);
    const { preview } = await enter(est.real, '2027-01-11T12:00:00Z', true);
    // Compra sem conta a pagar não tem despesa na DRE, e por isso também não tem crédito.
    await enter(est.real, '2027-01-12T12:00:00Z');
    const cents = preview.totals!.recoverableCreditCents!;
    expect(cents).toBeGreaterThan(18_000);
    expect(await credits()).toEqual([{ purchaseCredits: [{ month: '2027-01', cents }], reformCredits: [] }, { credits: BigInt(cents), reform: 0n }]);
  });

  it('versão corrigida (fechada) não vale: o estabelecimento corrigido de Presumido para Real abate como Real', async () => {
    const { preview, lines } = await enter(est.corrigido);
    expect(preview.acquisitionCredit.regime).toBe('lucro_real');
    expect(lines).toEqual([[1, 80_096], [2, 28_347]]);
  });

  it('estabelecimento sem perfil fiscal na data: nada abatido (comportamento anterior) e a prévia diz como resolver', async () => {
    const { preview, lines } = await enter(est.semPerfil);
    expect(preview.acquisitionCredit).toMatchObject({ regime: null, reason: 'sem_perfil_fiscal' });
    expect(lines).toEqual([[1, 105_750], [2, 35_083]]);
  });

  it('o saldo da empresa soma os custos líquidos de todas as entradas (razão sem divergência)', async () => {
    // paraf no Real: 1000,00 + frete 7,50 + IPI 50,00 − ICMS 180,00 − PIS 13,65 − COFINS 62,89 (1,65 % e 7,6 % de 1000,00 + 7,50 − 180,00) = 800,96
    // Simples 105750 ×2 + Presumido 87750 ×2 + Real 80096 ×6 (Real, corrigido, 01/01, 28/02 e os dois de janeiro de 2027) + Real de 01/03/2027 87750 (sem PIS e COFINS) + sem perfil 105750
    const expected = 105_750 * 2 + 87_750 * 2 + 80_096 * 6 + 87_750 + 105_750;
    expect(await sql<{ value: string }>(`SELECT s.stock_value_cents::text AS value FROM public.inventory_item_stock AS s
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.product_id = $3`, [A.tenantId, A.companyId, ids.paraf])).toEqual([{ value: String(expected) }]);
  });
});
