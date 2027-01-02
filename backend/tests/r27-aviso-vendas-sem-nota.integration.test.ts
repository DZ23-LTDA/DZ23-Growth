import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { SaleNoteMarkService, postgresSaleNoteMarks } from '../api/src/fiscal/alerts/sale-note-marks.js';
import { postgresSalesWithoutDocument } from '../api/src/fiscal/alerts/sales-without-document.js';
import { postgresYearEndPending, readYearEndPending, yearEndWindow } from '../api/src/fiscal/alerts/year-end-pending.js';
import { markedSalesCsv, postgresMarkedSales } from '../api/src/fiscal/delivery/marked-sales.js';
import { PostgresFiscalDocumentRepository } from '../api/src/fiscal/issuance/fiscal-document.repository.js';
import { PostgresAutoIssueRepository } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { postgresFiscalOriginSources } from '../api/src/fiscal/origins/origin-sources.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { documentosDaEmpresa } from './helpers/documentos-da-empresa.js';
import { validEnv } from './helpers/env.js';
import { syntheticAccessKey } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SaleNoteMarkContext, SaleNoteMarkInput } from '../api/src/fiscal/alerts/sale-note-marks.js';
import type { YearEndFilter, YearEndQuery } from '../api/src/fiscal/alerts/year-end-pending.js';
import type { FiscalDocumentRow } from '../api/src/fiscal/issuance/index.js';

/*
 * R27-AVISO (R-27-33) no Postgres real, como dz23_app com RLS: quais vendas de antes da virada estão sem nota (venda, caixa, ordem
 * de serviço e contrato cobrados), o que NÃO pode virar alarme falso, isolamento entre inquilinos e empresas, "só os seus" e
 * unidade, e a virada no fuso da empresa. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Company = { tenantId: string; companyId: string; establishmentId: string; customerId: string; product: string; service: string };
type SaleInput = {
  number: number; date?: string; owner?: string; status?: string; kind?: string; origin?: string; demo?: boolean; notes?: string; /** Quando o servidor gravou (padrão: dezembro). */ recordedAt?: string; serviceOrderId?: string; sourceId?: string;
  /** Reais por item; o padrão é um produto de 100,00. */
  items?: Array<{ item: 'product' | 'service'; reais: string; allocated?: string }>; total?: string;
};
type NoteInput = {
  kind?: 'venda' | 'contrato_ciclo' | 'pdv'; originId: string; type?: 'nfe' | 'nfce' | 'nfse' | 'nfse_nacional'; environment?: 'simulacao' | 'producao' | 'homologacao';
  status?: 'enviando' | 'autorizada' | 'rejeitada' | 'cancelada' | 'erro_envio' | 'cancelamento_pendente'; attempt?: number; purpose?: 'normal' | 'devolucao'; rejectionCode?: string;
};
const OWNER = 'dono-sintetico-aviso';
const SELLER = 'vendedor-sintetico-aviso';
const WINDOW = yearEndWindow(productionReleaseGates.startsOn);

describeWithDatabase('R27-AVISO no Postgres', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const documents = new PostgresFiscalDocumentRepository();
  const calculations = new PostgresTaxCalculationRepository();
  const tenants = [randomUUID(), randomUUID()] as const;
  let database: DatabaseService;
  let main: Company;
  let sequence = 0;

  async function scoped(company: Company, units: readonly string[] = []): Promise<void> {
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false), set_config('dz23.business_unit_ids', $3, false)",
      [company.tenantId, company.companyId, units.join(',')]);
  }

  async function createCompany(tenantId: string, options: { timeZone?: string; profileSince?: string | null } = {}): Promise<Company> {
    const companyId = randomUUID();
    sequence += 1;
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status, timezone) VALUES ($1, $2, $3, 'Empresa SINTETICO AVISO', 'active', $4)",
      [companyId, tenantId, `company-aviso-${companyId}`, options.timeZone ?? 'America/Sao_Paulo']);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
       VALUES ($1, $2, true, 'Matriz SINTETICA LTDA', $3, 'America/Sao_Paulo', 'teste:aviso', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')
       RETURNING id::text AS id`, [tenantId, companyId, ['12345678000195', '98765432000198', '11222333000181', '45997418000153', '11444777000161'][(sequence - 1) % 5]]);
    const establishmentId = establishment.rows[0]!.id;
    if (options.profileSince !== null) {
      await admin.query(`INSERT INTO fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime, valid_from, reason, created_by)
        VALUES ($1, $2, $3::uuid, 'simples_nacional', '1', 'simples', 'simples', $4, 'AVISO SINTETICO', 'teste:aviso')`, [tenantId, companyId, establishmentId, options.profileSince ?? '2026-01-01']);
    }
    const scope = { tenantId, companyId };
    const customer = await database.withTenantScope(scope, (tx) => new DrizzlePartiesRepository(database).create(tx, scope, { kind: 'pf', roles: ['customer'], name: 'Cliente Aviso SINTETICO' }, OWNER));
    const [product, service] = [randomUUID(), randomUUID()];
    for (const [id, type] of [[product, 'produto'], [service, 'servico']] as const) {
      await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, $4, 'Item Aviso SINTETICO', $5, 100, $6)`,
        [id, tenantId, companyId, type, `AVISO-${id}`, OWNER]);
    }
    return { tenantId, companyId, establishmentId, customerId: customer.id, product, service };
  }

  async function sale(company: Company, input: SaleInput): Promise<string> {
    const id = randomUUID();
    const owner = input.owner ?? OWNER;
    const items = input.items ?? [{ item: 'product' as const, reais: '100.00' }];
    const total = input.total ?? items.reduce((sum, item) => sum + Number(item.reais) - Number(item.allocated ?? 0), 0).toFixed(2);
    const gross = items.reduce((sum, item) => sum + Number(item.reais), 0).toFixed(2);
    const discount = items.reduce((sum, item) => sum + Number(item.allocated ?? 0), 0).toFixed(2);
    await database.withTenantScope(company, async (tx) => {
      await tx.execute(sql`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, discount, total, origin, owner_id, is_demo, internal_notes,
          service_order_id, source_document_id, created_by, updated_by)
        VALUES (${id}::uuid, ${company.tenantId}, ${company.companyId}, ${input.kind ?? 'venda'}, ${input.number}, ${input.status ?? 'confirmada'}, ${company.customerId}::uuid,
          ${input.date ?? '2026-12-10'}::date, ${gross}::numeric, ${discount}::numeric, ${total}::numeric, ${input.origin ?? 'manual'}, ${owner}, ${input.demo ?? false}, ${input.notes ?? null},
          ${input.serviceOrderId ?? null}::uuid, ${input.sourceId ?? null}::uuid, ${owner}, ${owner})`);
      for (const [index, item] of items.entries()) {
        await tx.execute(sql`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total, allocated_discount)
          VALUES (${company.tenantId}, ${company.companyId}, ${id}::uuid, ${index + 1}, ${company[item.item]}::uuid, 'Item SINTETICO', 1, ${item.reais}::numeric, ${item.reais}::numeric, ${item.allocated ?? '0'}::numeric)`);
      }
      await tx.execute(sql`INSERT INTO public.sales_document_installments (tenant_id, company_id, document_id, number, due_date, amount, method)
        VALUES (${company.tenantId}, ${company.companyId}, ${id}::uuid, 1, '2027-01-20', ${total}::numeric, 'pix')`);
    });
    // O instante da gravação é do servidor e não muda; só o teste, como dono das tabelas, volta a venda no tempo.
    await admin.query(`BEGIN; SELECT set_config('dz23.tenant_id', '${company.tenantId}', true), set_config('dz23.company_id', '${company.companyId}', true);
      ALTER TABLE public.sales_documents DISABLE TRIGGER trg_sales_documents_guard;
      UPDATE public.sales_documents SET created_at = '${input.recordedAt ?? '2026-12-10T12:00:00Z'}' WHERE id = '${id}';
      SET CONSTRAINTS ALL IMMEDIATE;
      ALTER TABLE public.sales_documents ENABLE TRIGGER trg_sales_documents_guard; COMMIT`);
    return id;
  }

  /** Chave SINTETICA com o dígito certo, do jeito que o banco confere em nota autorizada. */
  function proofKey(type: string): string | null {
    if (type === 'nfse') return null;
    if (type === 'nfse_nacional') return String(sequence).padStart(50, '3');
    return syntheticAccessKey(type === 'nfce' ? '65' : type === 'nfcom' ? '62' : type === 'nfgas' ? '76' : '55', sequence);
  }

  async function note(company: Company, input: NoteInput): Promise<string> {
    sequence += 1;
    const line = { taxKind: 'icms' as const, cst: '00', baseCents: 10_000, ratePpm: 180_000, amountCents: 1_800, ruleId: 'regra-icms-sintetico', ruleVersion: 1, informative: false, withheld: false };
    const at = `2026-12-05T12:${String(Math.floor(sequence / 60) % 60).padStart(2, '0')}:${String(sequence % 60).padStart(2, '0')}.000Z`;
    const row = {
      id: randomUUID(), tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, providerId: 'open_notas_br',
      environment: input.environment ?? 'simulacao', authority: input.environment ? 'sefaz' : 'simulador', type: input.type ?? 'nfe', purpose: input.purpose ?? 'normal',
      origin: { kind: input.kind ?? 'venda', id: input.originId }, originOwnerId: OWNER, attempt: input.attempt ?? 1,
      reference: `AVISO${String(sequence).padStart(12, '0')}${randomUUID().replace(/-/gu, '').slice(0, 16)}`, replacesReference: null, replacesDocumentId: null, status: 'enviando',
      providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, accessKey: null, number: null, series: null, verificationCode: null, protocol: null,
      authorizedAt: null, processedAt: null, authorityStatusCode: null, authorityEnvironment: null, factDate: '2026-12-05',
      calculationId: (await database.withTenantScope(company, (tx) => calculations.insert(tx as DatabaseTransaction, {
        tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, input: { marca: 'SINTETICO', id: randomUUID() },
        factDate: '2026-12-05', knownAt: new Date('2026-12-05T12:00:00.000Z'), engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE,
        rules: [{ id: line.ruleId, version: 1 }], result: { items: [{ itemId: '1', taxes: [line] }], totals: { icms: { baseCents: 10_000, amountCents: 1_800 } } }, totalCents: 1_800, createdBy: OWNER,
      }))).id,
      previewHash: 'a'.repeat(64), totals: { documentCents: 10_000, withheldCents: 0, expectedNetCents: 10_000 }, recipientPartyId: null,
      referencedDocumentId: null, standingApprovalId: null, rejection: null,
      recheck: { pendingSince: at, nextCheckAt: at, checkCount: 0, alertAt: null, lastCheckedAt: null },
      issueIdempotencyKeyHash: randomUUID().replace(/-/gu, '') + randomUUID().replace(/-/gu, ''), issueRequestHash: 'b'.repeat(64), rowVersion: 0,
      createdBy: OWNER, createdAt: at, updatedAt: at, providerConnectionRef: null,
    } as FiscalDocumentRow;
    expect(await database.withTenantScope(company, (tx) => documents.insertReservation(tx as DatabaseTransaction, row))).toBe(true);
    if ((input.status ?? 'autorizada') !== 'enviando') {
      // Só o estado interessa a esta consulta: o caminho até ele é provado nos testes da emissão.
      await admin.query('BEGIN');
      await admin.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER USER');
      await admin.query(`UPDATE public.fiscal_documents SET canonical_status = $2, next_check_at = NULL, access_key = $3, number = $4, series = '1', verification_code = 'SINTETICO1',
          protocol = $6, authorized_at = $5, processed_at = $5, authority_status_code = '100', rejection_code = $7::text, rejection_message = CASE WHEN $7::text IS NOT NULL THEN 'SINTETICO' END WHERE id = $1`,
      [row.id, input.status ?? 'autorizada', proofKey(row.type), String(sequence), at, row.type === 'nfcom' || row.type === 'nfgas' ? '1352600000000001' : '135260000000001', input.rejectionCode ?? null]);
      await admin.query('ALTER TABLE public.fiscal_documents ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    }
    return row.id;
  }

  async function contractSale(company: Company, input: { number: number; date: string; competence: string; billingStatus?: string; owner?: string; contractOwner?: string }): Promise<{ saleId: string; cycle: string }> {
    const saleId = await sale(company, { number: input.number, date: input.date, origin: 'contrato', items: [{ item: 'service', reais: '250.00' }], ...(input.owner ? { owner: input.owner } : {}) });
    const contract = await admin.query<{ id: string }>(`INSERT INTO public.sales_contracts (tenant_id, company_id, number, party_id, start_date, owner_id, created_by) VALUES ($1, $2, $3, $4, '2026-01-01', $5, $5) RETURNING id::text AS id`,
      [company.tenantId, company.companyId, input.number, company.customerId, input.contractOwner ?? input.owner ?? OWNER]);
    const billing = await admin.query<{ id: string }>(`INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount, sales_document_id, status, created_by)
      VALUES ($1, $2, $3, $4, '2027-01-10', 250.00, $5, $6, 'teste:aviso') RETURNING id::text AS id`, [company.tenantId, company.companyId, contract.rows[0]!.id, input.competence, saleId, input.billingStatus ?? 'gerada']);
    return { saleId, cycle: `${contract.rows[0]!.id}:${billing.rows[0]!.id}` };
  }

  async function unit(company: Company, code: string): Promise<string> {
    const id = randomUUID();
    await scoped(company);
    await admin.query("INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'Unidade SINTETICO', 'ACTIVE', 'teste:aviso', now(), now())",
      [id, company.tenantId, company.companyId, code]);
    return id;
  }

  /** `waiting`: a venda só está no caixa (ainda não chegou em Vendas), feita às 14:32 de 20/12 em São Paulo; o vendedor é quem abriu o turno. */
  async function posSale(company: Company, input: { number: number; unit?: string; status?: string; owner?: string; waiting?: boolean; recordedAt?: string; soldAt?: string; openedAt?: string; closedAt?: string; establishmentId?: string }): Promise<{ saleId: string; posId: string }> {
    const [posId, terminal, register] = [randomUUID(), randomUUID(), randomUUID()];
    await scoped(company, input.unit ? [input.unit] : []);
    await admin.query("INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by, establishment_id) VALUES ($1, $2, $3, $4, $5, $5, 'teste:aviso', 'teste:aviso', $6)",
      [terminal, company.tenantId, company.companyId, input.unit ?? null, `AV${terminal.slice(0, 8).toUpperCase()}`, input.establishmentId ?? null]);
    await admin.query("INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount_cents, opened_at, created_by, closed_at) VALUES ($1, $2, $3, $4, $5, 'Operadora SINTETICO', 'fechado', 0, $7, $6, $8)",
      [register, company.tenantId, company.companyId, input.unit ?? null, terminal, input.owner ?? OWNER, input.openedAt ?? '2026-12-20T12:00:00Z', input.closedAt ?? null]);
    await admin.query("INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, status, business_unit_id, client_id, created_at, sold_at) VALUES ($1, $2, $3, $4, 0, 10000, 10000, $5, $6, $7, $8, $9)",
      [posId, company.tenantId, company.companyId, register, input.status ?? 'concluida', input.unit ?? null, input.waiting ? company.customerId : null,
        input.recordedAt ?? '2026-12-20T17:32:00Z', input.soldAt ?? null]);
    if (!input.waiting) return { saleId: await sale(company, { number: input.number, origin: 'pdv', notes: posMirrorMarker(posId), ...(input.owner ? { owner: input.owner } : {}) }), posId };
    for (const [item, cents] of [[company.product, 7_500], [company.service, 2_500]] as const) {
      await admin.query("INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, unit_price_cents, quantity, discount_cents) VALUES ($1, $2, $3, $4, $5, 'Item SINTETICO', $6, 1, 0)",
        [randomUUID(), company.tenantId, company.companyId, posId, item, cents]);
    }
    return { saleId: '', posId };
  }

  async function serviceOrderSale(company: Company, input: { number: number; unit?: string }): Promise<string> {
    const id = randomUUID();
    await scoped(company, input.unit ? [input.unit] : []);
    await admin.query(`INSERT INTO public.service_orders (id, tenant_id, company_id, number, sequence_number, customer_party_id, business_unit_id, reported_issue, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'Defeito SINTETICO', 'teste:aviso')`, [id, company.tenantId, company.companyId, `OS-${String(input.number).padStart(6, '0')}`, input.number, company.customerId, input.unit ?? null]);
    return sale(company, { number: input.number, origin: 'ordem_servico', serviceOrderId: id, items: [{ item: 'service', reais: '80.00' }] });
  }

  /** Como a conversão gravava antes: a venda herdava a origem "caixa" do orçamento, sem passar pelo caixa. */
  async function quoteSale(company: Company, input: SaleInput): Promise<string> {
    const sourceId = await sale(company, { number: 10_000 + input.number, kind: 'orcamento', status: 'rascunho', origin: 'pdv', ...(input.owner ? { owner: input.owner } : {}) });
    return sale(company, { ...input, origin: 'pdv', sourceId });
  }

  const query = (overrides: Partial<YearEndQuery> = {}): YearEndQuery => ({ owner: null, businessUnitIds: null, situation: 'pendentes', limit: 50, offset: 0, ...overrides });
  const list = (company: { tenantId: string; companyId: string }, overrides: Partial<YearEndQuery> = {}) => postgresYearEndPending(database).list(company, WINDOW, query(overrides));
  const numbers = async (company: Company, situation: YearEndFilter, overrides: Partial<YearEndQuery> = {}) => (await list(company, { situation, ...overrides })).items.map((item) => Number(item.number)).sort((a, b) => a - b);

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    for (const tenantId of tenants) await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO AVISO', 'active')", [tenantId, `tenant-aviso-${tenantId}`]);
    main = await createCompany(tenants[0], { profileSince: '2026-03-01' });
  }, 60_000);

  afterAll(async () => {
    // Uma transação só, com os gatilhos de volta no fim: se algo não puder ser apagado, desfaz tudo e o teste falha.
    const byCompany = ['fiscal_sale_note_marks', 'fiscal_document_origins', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'sales_contract_billings', 'sales_contracts', 'sales_document_installments', 'sales_document_items',
      'sales_documents', 'service_orders', 'pos_sale_items', 'pos_sales', 'pos_cash_registers', 'pos_terminals', 'fiscal_profile_versions', 'business_units', 'catalog_items', 'parties', 'company_establishments'];
    const byTenant = ['audit_trail', 'companies'];
    try {
      const companies = await admin.query<{ id: string; tenant_id: string }>('SELECT id::text AS id, tenant_id::text AS tenant_id FROM companies WHERE tenant_id::text = ANY ($1)', [tenants]);
      await admin.query('BEGIN');
      for (const table of [...byCompany, ...byTenant]) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const company of companies.rows) {
        await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true)", [company.tenant_id, company.id]);
        const units = await admin.query<{ ids: string | null }>("SELECT string_agg(id::text, ',') AS ids FROM public.business_units WHERE company_id::text = $1", [company.id]);
        await admin.query("SELECT set_config('dz23.business_unit_ids', $1, true)", [units.rows[0]?.ids ?? '']);
        for (const table of byCompany) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1 AND company_id::text = $2`, [company.tenant_id, company.id]);
      }
      for (const table of byTenant) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = ANY ($1)`, [tenants]);
      expect((await admin.query('DELETE FROM public.tenants WHERE id::text = ANY ($1)', [tenants])).rowCount).toBe(tenants.length);
      for (const table of [...byCompany, ...byTenant]) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    } finally {
      await database?.shutdown();
      await admin.end();
    }
  });
  it('venda direta: só entra a confirmada, com data na janela e sem nota que valha; cada situação no seu lugar', async () => {
    const free = await sale(main, { number: 1, date: '2026-12-31', total: '123.45', items: [{ item: 'product', reais: '123.45' }] });
    await sale(main, { number: 2, date: '2027-01-01' });
    await sale(main, { number: 3, date: '2025-12-31' });
    await sale(main, { number: 4, status: 'cancelada' });
    await sale(main, { number: 5, demo: true });
    await sale(main, { number: 6, kind: 'orcamento', status: 'rascunho' });
    await sale(main, { number: 7, date: '2026-02-10' });
    await note(main, { originId: await sale(main, { number: 10 }) });
    await note(main, { originId: await sale(main, { number: 11 }), status: 'rejeitada' });
    await note(main, { originId: await sale(main, { number: 12 }), status: 'enviando' });
    await note(main, { originId: await sale(main, { number: 13 }), environment: 'homologacao' });
    await note(main, { originId: await sale(main, { number: 14 }), status: 'cancelada' });
    await note(main, { originId: await sale(main, { number: 15 }), status: 'cancelamento_pendente' });
    const late = await note(main, { originId: await sale(main, { number: 18 }), type: 'nfce', status: 'rejeitada', rejectionCode: '704' });
    // A recusa por atraso que não é a última tentativa não manda mais na venda.
    const overcome = await sale(main, { number: 19 });
    await note(main, { originId: overcome, type: 'nfce', status: 'rejeitada', rejectionCode: '704' });
    await note(main, { originId: overcome, type: 'nfce', status: 'rejeitada', rejectionCode: '539', attempt: 2 });
    const again = await sale(main, { number: 16 });
    await note(main, { originId: again, status: 'rejeitada' });
    await note(main, { originId: again, status: 'enviando', attempt: 2 });
    const returned = await sale(main, { number: 17 });
    await note(main, { originId: returned });
    await note(main, { originId: returned, purpose: 'devolucao', status: 'rejeitada' });

    expect(await numbers(main, 'sem_nota')).toEqual([1, 14]);
    expect(await numbers(main, 'rejeitada')).toEqual([11, 18, 19]);
    expect((await list(main, { situation: 'rejeitada' })).items.map((item) => [item.number, item.lateReceiptNoteId]).sort()).toEqual([['11', undefined], ['18', late], ['19', undefined]]);
    expect(await numbers(main, 'nota_de_teste')).toEqual([13]);
    expect(await numbers(main, 'em_processamento')).toEqual([12, 16]);
    expect(await numbers(main, 'sem_configuracao')).toEqual([7]);
    const page = await list(main);
    expect(page.issuesNotes).toBe(true);
    expect(page.summary.sem_nota).toEqual({ count: 2, cents: 22_345 });
    expect(page.items[0]).toEqual({
      saleId: free, number: '1', origin: 'manual', factDate: '2026-12-31', totalCents: 12_345, missingCents: 12_345, partyName: 'Cliente Aviso SINTETICO', situation: 'sem_nota', missing: ['produto'],
    });
  });

  it('venda gravada depois da virada com data de antes: continua pendente e leva o dia do registro, no fuso da empresa', async () => {
    const company = await createCompany(tenants[0]);
    await sale(company, { number: 1, date: '2026-12-31', recordedAt: '2027-01-01T02:59:59Z' });
    await sale(company, { number: 2, date: '2026-12-31', recordedAt: '2027-01-01T03:00:00Z' });
    await sale(company, { number: 3, date: '2026-12-20', recordedAt: '2027-01-15T12:00:00Z' });
    expect((await list(company)).items.map((item) => [item.number, item.recordedLate])).toEqual([['2', '2027-01-01'], ['1', undefined], ['3', '2027-01-15']]);
    // No caixa vale a gravação do caixa, não a do espelho em Vendas.
    const cashier = await createCompany(tenants[0]);
    const { posId } = await posSale(cashier, { number: 90, waiting: true });
    expect((await list(cashier)).items.map((item) => item.recordedLate)).toEqual([undefined]);
    await sale(cashier, { number: 91, origin: 'pdv', notes: posMirrorMarker(posId), recordedAt: '2027-01-02T12:00:00Z' });
    expect((await list(cashier)).items.map((item) => [item.number, item.recordedLate])).toEqual([['91', undefined]]);
  });

  it('a venda do caixa tem um dia só: o da trava e da nota é o das listas, com ou sem o espelho em Vendas, e a de 2026 só com prova do servidor', async () => {
    const company = await createCompany(tenants[0]);
    const place = async (timeZone: string, cnpj: string) => (await admin.query<{ id: string }>(`INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, false, $3, $4, $5, 'teste:aviso') RETURNING id::text AS id`, [company.tenantId, company.companyId, `Loja SINTETICA ${timeZone}`, cnpj, timeZone])).rows[0]!.id;
    const [manaus, noronha] = [await place('America/Manaus', '11222333000262'), await place('America/Noronha', '11222333000424')];
    const sold = { openedAt: '2026-12-31T12:00:00Z', recordedAt: '2027-01-05T15:00:00Z', soldAt: '2026-12-31T22:00:00Z' };
    const cases = [
      ['2026-12-31', { ...sold, soldAt: undefined, recordedAt: '2027-01-01T03:30:00Z', establishmentId: manaus }], // com internet, 23h30 em Manaus
      ['2027-01-01', { ...sold, soldAt: undefined, recordedAt: '2027-01-01T02:30:00Z', establishmentId: noronha }], // com internet, 00h30 em Noronha
      ['2026-12-31', { ...sold, closedAt: '2027-01-01T02:59:00Z' }], // turno fechado às 23h59 de 31/12, no fuso da matriz
      ['2027-01-01', { ...sold, closedAt: '2027-01-01T03:00:00Z' }],
      ['2027-01-05', sold], // turno só aberto: o dia em que chegou
      ['2027-01-05', { ...sold, openedAt: '2026-12-30T12:00:00Z', soldAt: '2026-12-30T15:00:00Z' }], // aparelho atrasado
      ['2026-12-31', { ...sold, soldAt: '2027-01-01T03:02:00Z', recordedAt: '2027-01-01T02:58:00Z' }], // aparelho 4 minutos adiantado
      ['2026-12-31', { ...sold, openedAt: '2026-12-31T20:00:00Z', soldAt: '2026-12-30T15:00:00Z', closedAt: '2027-01-01T01:00:00Z' }], // antes da abertura do turno
      ['2027-01-03', { ...sold, soldAt: '2027-01-03T15:00:00Z', closedAt: '2027-01-01T01:00:00Z' }], // depois do fechamento do turno: ele não prova a venda
      ['2028-01-03', { openedAt: '2027-12-31T12:00:00Z', soldAt: '2027-12-31T22:00:00Z', recordedAt: '2028-01-03T15:00:00Z' }], // a mesma regra em toda virada de ano
      ['2027-12-31', { openedAt: '2027-12-31T12:00:00Z', soldAt: '2027-12-31T22:00:00Z', recordedAt: '2028-01-03T15:00:00Z', closedAt: '2028-01-01T02:00:00Z' }],
      ['2027-03-05', { openedAt: '2027-02-28T12:00:00Z', soldAt: '2027-02-28T22:00:00Z', recordedAt: '2027-03-05T15:00:00Z' }], // e no início da cobrança
      ['2027-02-28', { openedAt: '2027-02-28T12:00:00Z', soldAt: '2027-02-28T22:00:00Z', recordedAt: '2027-03-05T15:00:00Z', closedAt: '2027-03-01T02:59:00Z' }],
      ['2027-03-01', { openedAt: '2027-02-28T12:00:00Z', soldAt: '2027-02-28T22:00:00Z', recordedAt: '2027-03-05T15:00:00Z', closedAt: '2027-03-01T03:00:00Z' }],
      ['2027-03-05', { openedAt: '2027-02-28T12:00:00Z', soldAt: '2027-03-01T02:40:00Z', recordedAt: '2027-03-05T15:00:00Z', closedAt: '2027-03-01T02:37:00Z' }], // três minutos depois do fechamento
      ['2027-03-05', { openedAt: '2026-12-31T12:00:00Z', soldAt: '2026-12-31T22:00:00Z', recordedAt: '2027-03-05T15:00:00Z' }], // duas viradas de uma vez
      ['2027-01-20', { openedAt: '2027-01-20T12:00:00Z', soldAt: '2027-01-20T15:00:00Z', recordedAt: '2027-02-10T15:00:00Z' }], // sem virada no meio
    ] as const;
    const expected = new Map<string, string>();
    for (const [index, [day, moment]] of cases.entries()) {
      for (const waiting of [false, true]) {
        const input = Object.fromEntries(Object.entries(moment).filter(([, value]) => value !== undefined));
        const { saleId, posId } = await posSale(company, { number: index + 1, waiting, ...input });
        expect((await database.withTenantScope(company, (tx) => postgresFiscalOriginSources(database).posSaleDay(tx, company, posId)))?.day, `caso ${index + 1}`).toBe(day);
        expected.set(waiting ? posId : saleId, day);
      }
    }
    const before = (await list(company, { limit: 50 })).items;
    const after = (await postgresSalesWithoutDocument(database).list(company, { limit: 50, from: WINDOW.startsOn })).items;
    expect(new Map([...before.map((item) => [item.saleId, item.factDate] as const), ...after.map((item) => [item.saleId, item.issueDate] as const)])).toEqual(expected);
    expect(before.map((item) => item.recordedLate)).toEqual(before.map(() => undefined));
    expect([before.length, after.length]).toEqual([8, 26]); // quatro casos de 2026 e treze depois da virada, com e sem o espelho
    // Matriz em outro fuso que o da empresa: o terminal sem estabelecimento usa o da matriz.
    await admin.query("UPDATE company_establishments SET time_zone = 'America/Manaus' WHERE company_id = $1 AND is_head_office", [company.companyId]);
    const head = await posSale(company, { number: 20, recordedAt: '2027-01-01T03:30:00Z', openedAt: sold.openedAt });
    expect((await list(company, { limit: 50 })).items.find((item) => item.saleId === head.saleId)?.factDate).toBe('2026-12-31');
    expect((await database.withTenantScope(company, (tx) => postgresFiscalOriginSources(database).posSaleDay(tx, company, head.posId)))).toEqual({ day: '2026-12-31', provenOn: '2026-12-31' });
  });

  it('o registro que a trava lê é o do servidor: a hora do aparelho não entra, a unidade não esconde e ninguém muda o instante da venda', async () => {
    const company = await createCompany(tenants[0]);
    const sources = postgresFiscalOriginSources(database);
    const offline = await posSale(company, { number: 1, unit: await unit(company, 'U1'), recordedAt: '2027-01-05T15:00:00Z', soldAt: '2026-12-31T22:00:00Z' });
    const read = await database.withTenantScope(company, async (tx) => ({
      pos: await sources.posSaleDay(tx, company, offline.posId), none: await sources.posSaleDay(tx, company, randomUUID()),
      sale: (await sources.sale(tx, company, offline.saleId))!.createdAt,
    }));
    expect(read).toEqual({ pos: { day: '2027-01-05', provenOn: '2027-01-05', movedFrom: '2026-12-31' }, none: null, sale: '2026-12-10T12:00:00.000Z' });
    await expect(database.withTenantScope(company, (tx) => tx.execute(sql`UPDATE public.sales_documents SET created_at = '2026-01-01T00:00:00Z' WHERE id = ${offline.saleId}::uuid`)))
      .rejects.toMatchObject({ cause: { message: expect.stringContaining('permission denied for table sales_documents') } });
    // Nem na criação: venda gravada com instante escolhido não recebe itens.
    await expect(database.withTenantScope(company, async (tx) => {
      const id = randomUUID();
      await tx.execute(sql`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, discount, total, origin, owner_id, created_by, updated_by, created_at)
        VALUES (${id}::uuid, ${company.tenantId}, ${company.companyId}, 'venda', 77, 'confirmada', ${company.customerId}::uuid, '2026-12-31', 100, 0, 100, 'manual', ${OWNER}, ${OWNER}, ${OWNER}, '2026-12-31T12:00:00Z')`);
      await tx.execute(sql`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total, allocated_discount)
        VALUES (${company.tenantId}, ${company.companyId}, ${id}::uuid, 1, ${company.product}::uuid, 'Item SINTETICO', 1, 100, 100, 0)`);
    })).rejects.toMatchObject({ cause: { message: expect.stringContaining('SALE_LOCKED') } });
  });

  it('venda de produto e serviço: falta só o grupo sem nota, com o valor dele e o desconto rateado', async () => {
    const mixed = await createCompany(tenants[0]);
    const id = await sale(mixed, { number: 1, items: [{ item: 'product', reais: '100.00', allocated: '10.00' }, { item: 'service', reais: '50.05', allocated: '5.01' }] });
    expect((await list(mixed)).items).toEqual([expect.objectContaining({ situation: 'sem_nota', missing: ['produto', 'servico'], totalCents: 13_504, missingCents: 13_504 })]);
    await note(mixed, { originId: id, type: 'nfe' });
    expect((await list(mixed)).items).toEqual([expect.objectContaining({ situation: 'sem_nota', missing: ['servico'], totalCents: 13_504, missingCents: 4_504 })]);
    await note(mixed, { originId: id, type: 'nfse_nacional', status: 'enviando' });
    expect((await list(mixed, { situation: 'em_processamento' })).items).toEqual([expect.objectContaining({ missing: ['servico'], missingCents: 4_504 })]);
    expect((await list(mixed)).items).toEqual([]);
  });

  it('contrato cobrado: vale a competência (a data que a emissão usa), a nota do ciclo cobre a venda e a cobrança cancelada não entra', async () => {
    const company = await createCompany(tenants[0]);
    await contractSale(company, { number: 1, date: '2027-01-05', competence: '2026-12' });
    await contractSale(company, { number: 2, date: '2026-12-28', competence: '2027-01' });
    await contractSale(company, { number: 3, date: '2026-12-10', competence: '2026-11', billingStatus: 'cancelada' });
    const issued = await contractSale(company, { number: 4, date: '2026-12-10', competence: '2026-10' });
    await note(company, { kind: 'contrato_ciclo', originId: issued.cycle, type: 'nfse' });
    const page = await list(company);
    expect(page.items).toEqual([expect.objectContaining({ number: '1', origin: 'contrato', factDate: '2026-12-01', missingCents: 25_000, missing: ['servico'] })]);
    // O aviso geral segue a mesma regra: a nota do ciclo tira a venda dele, a cobrança cancelada não pede nota e a data é a da competência.
    expect((await postgresSalesWithoutDocument(database).list(company, { limit: 50 })).items.map((item) => item.number).sort()).toEqual(['1', '2']);
    expect((await postgresSalesWithoutDocument(database).list(company, { limit: 50, from: WINDOW.startsOn })).items.map((item) => item.number)).toEqual(['2']);
  });

  it('caixa e ordem de serviço cobrados: nota do caixa cobre o espelho, venda cancelada no caixa não entra e a unidade é respeitada', async () => {
    const company = await createCompany(tenants[0]);
    const [u1, u2] = [await unit(company, 'U1'), await unit(company, 'U2')];
    const issued = await posSale(company, { number: 1 });
    await note(company, { kind: 'pdv', originId: issued.posId, type: 'nfce' });
    await posSale(company, { number: 2 });
    await posSale(company, { number: 3, status: 'cancelada' });
    await posSale(company, { number: 4, unit: u1 });
    await serviceOrderSale(company, { number: 5 });
    await serviceOrderSale(company, { number: 6, unit: u2 });
    expect(await numbers(company, 'pendentes')).toEqual([2, 4, 5, 6]);
    expect(await numbers(company, 'pendentes', { businessUnitIds: [] })).toEqual([2, 5]);
    expect(await numbers(company, 'pendentes', { businessUnitIds: [u1] })).toEqual([2, 4, 5]);
    expect(await numbers(company, 'pendentes', { businessUnitIds: [u2] })).toEqual([2, 5, 6]);
    expect((await list(company, { businessUnitIds: [] })).summary.sem_nota).toEqual({ count: 2, cents: 18_000 });
    expect((await postgresSalesWithoutDocument(database).list(company, { limit: 50 })).items.map((item) => item.number)).not.toContain('1');
  });

  it('nota ligada só pelo vínculo (fiscal_document_origins) também cobre a venda', async () => {
    const company = await createCompany(tenants[0]);
    const linked = await sale(company, { number: 1 });
    const other = randomUUID();
    const documentId = await note(company, { originId: other });
    expect(await numbers(company, 'pendentes')).toEqual([1]);
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.fiscal_document_origins DISABLE TRIGGER USER');
    await admin.query(`INSERT INTO public.fiscal_document_origins (tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, total_cents, created_by)
      VALUES ($1, $2, $3, 'venda', $4, $5, 10000, 'teste:aviso')`, [company.tenantId, company.companyId, documentId, other, linked]);
    await admin.query('ALTER TABLE public.fiscal_document_origins ENABLE TRIGGER USER');
    await admin.query('COMMIT');
    expect(await numbers(company, 'pendentes')).toEqual([]);
    expect((await postgresSalesWithoutDocument(database).list(company, { limit: 50 })).count).toBe(0);
  });

  it('empresa sem configuração fiscal não emite nota: nada é contado', async () => {
    const company = await createCompany(tenants[0], { profileSince: null });
    await sale(company, { number: 1 });
    expect(await list(company)).toMatchObject({ issuesNotes: false, items: [], summary: { sem_nota: { count: 0, cents: 0 }, sem_configuracao: { count: 0, cents: 0 } } });
  });

  it('perfil fiscal que começa na virada ou depois: as vendas de antes aparecem como "antes da configuração fiscal", sem alarme', async () => {
    for (const since of [WINDOW.startsOn, '2027-03-01']) {
      const company = await createCompany(tenants[0], { profileSince: since });
      await sale(company, { number: 1 });
      expect(await list(company, { situation: 'sem_configuracao' }), since).toMatchObject({
        issuesNotes: true, summary: { sem_nota: { count: 0, cents: 0 }, sem_configuracao: { count: 1, cents: 10_000 } }, items: [{ number: '1', situation: 'sem_configuracao' }],
      });
      expect(await numbers(company, 'pendentes'), since).toEqual([]);
    }
  });

  it('venda e contrato de antes da configuração fiscal com a nota em processamento aparecem como em processamento, com esse nome', async () => {
    const company = await createCompany(tenants[0], { profileSince: '2026-12-15' });
    const direct = await sale(company, { number: 1, date: '2026-12-10' });
    const contract = await contractSale(company, { number: 2, date: '2026-12-20', competence: '2026-12' });
    await sale(company, { number: 3, date: '2026-12-10' });
    await note(company, { originId: direct, status: 'enviando' });
    await note(company, { kind: 'contrato_ciclo', originId: contract.cycle, type: 'nfse_nacional', status: 'enviando' });
    expect((await list(company, { situation: 'em_processamento' })).items.map((item) => [item.number, item.situation])).toEqual([['1', 'em_processamento'], ['2', 'em_processamento']]);
    expect(await list(company, { situation: 'sem_configuracao' })).toMatchObject({ summary: { sem_configuracao: { count: 1 }, em_processamento: { count: 2 } }, items: [{ number: '3', situation: 'sem_configuracao' }] });
  });

  it('venda do caixa cancelada ou apagada sai dos dois avisos, com nota ou sem nota: a regra é uma só', async () => {
    const company = await createCompany(tenants[0]);
    await posSale(company, { number: 1 });
    await posSale(company, { number: 2, status: 'cancelada' });
    const erased = await posSale(company, { number: 3 });
    const noted = await posSale(company, { number: 4, status: 'cancelada' });
    await note(company, { kind: 'pdv', originId: noted.posId, type: 'nfce' });
    await scoped(company);
    expect((await admin.query('UPDATE public.pos_sales SET deleted_at = now() WHERE id = $1', [erased.posId])).rowCount).toBe(1);
    expect(await numbers(company, 'pendentes')).toEqual([1]);
    const general = await postgresSalesWithoutDocument(database).list(company, { limit: 50 });
    expect({ count: general.count, numbers: general.items.map((item) => item.number) }).toEqual({ count: 1, numbers: ['1'] });
  });

  it('isolamento: cada empresa e cada inquilino veem só as próprias vendas, também com o escopo cruzado', async () => {
    const sister = await createCompany(tenants[0]);
    const stranger = await createCompany(tenants[1]);
    await sale(sister, { number: 501 });
    await sale(stranger, { number: 601 });
    expect(await numbers(sister, 'pendentes')).toEqual([501]);
    expect(await numbers(stranger, 'pendentes')).toEqual([601]);
    expect((await numbers(main, 'pendentes')).filter((number) => number >= 500)).toEqual([]);
    expect(await list({ tenantId: tenants[1], companyId: sister.companyId })).toMatchObject({ issuesNotes: false, items: [] });
  });

  it('"só os seus": a venda do outro não aparece nem no total; no contrato, nem quando o contrato é de outra pessoa', async () => {
    const company = await createCompany(tenants[0]);
    await sale(company, { number: 1, owner: SELLER });
    await sale(company, { number: 2 });
    await contractSale(company, { number: 3, date: '2026-12-10', competence: '2026-12', owner: SELLER });
    await contractSale(company, { number: 4, date: '2026-12-10', competence: '2026-12', owner: SELLER, contractOwner: OWNER });
    expect(await numbers(company, 'pendentes', { owner: SELLER, businessUnitIds: [] })).toEqual([1, 3]);
    expect((await list(company, { owner: SELLER, businessUnitIds: [] })).summary.sem_nota).toEqual({ count: 2, cents: 35_000 });
    expect(await numbers(company, 'pendentes')).toEqual([1, 2, 3, 4]);
  });

  it('páginas sem repetir nem pular, com o total de todas; a leitura não muda venda nem nota', async () => {
    const company = await createCompany(tenants[0]);
    for (let number = 1; number <= 5; number += 1) await sale(company, { number, date: `2026-12-0${number}` });
    const before = await admin.query('SELECT md5(string_agg(d::text, $2 ORDER BY d.id)) AS hash FROM public.sales_documents AS d WHERE d.company_id = $1', [company.companyId, '|']);
    const pages = [await list(company, { limit: 2 }), await list(company, { limit: 2, offset: 2 }), await list(company, { limit: 2, offset: 4 }), await list(company, { limit: 2, offset: 6 })];
    expect(pages.map((page) => page.items.map((item) => item.number))).toEqual([['5', '4'], ['3', '2'], ['1'], []]);
    expect(pages.map((page) => page.summary.sem_nota.count)).toEqual([5, 5, 5, 5]);
    const after = await admin.query('SELECT md5(string_agg(d::text, $2 ORDER BY d.id)) AS hash FROM public.sales_documents AS d WHERE d.company_id = $1', [company.companyId, '|']);
    expect(after.rows).toEqual(before.rows);
  });

  const marks = () => new SaleNoteMarkService(postgresSaleNoteMarks(database), { now: () => new Date('2026-12-26T15:00:00.000Z') });
  const context = (company: { tenantId: string; companyId: string }, units: readonly string[] | null = null): SaleNoteMarkContext<DatabaseTransaction> => ({ scope: company, actorId: OWNER, businessUnitIds: units, audit: async () => undefined });
  const outside = (source: 'vendas' | 'caixa', saleId: string): SaleNoteMarkInput => ({ source, saleId, kind: 'outro_sistema', reason: 'Nota do sistema antigo SINTETICO', documentNumber: '4512' });
  const general = async (company: Company, extra: { owner?: string; businessUnitIds?: readonly string[] } = {}) => (await postgresSalesWithoutDocument(database).list(company, { limit: 50, ...extra })).items;

  it('PEND-226: a venda marcada sai dos dois avisos e vem à parte; desfeita, volta; o histórico fica com quem e por quê', async () => {
    const company = await createCompany(tenants[0]);
    const marked = await sale(company, { number: 1 });
    await sale(company, { number: 2 });
    const documentos = await documentosDaEmpresa(admin, company);
    expect(documentos).toMatchObject({ sales_documents: 2, fiscal_documents: 0, fin_charges: 0 });
    const mark = await marks().mark(context(company), outside('vendas', marked));
    // Marcar só registra: nenhuma venda, nota ou cobrança nova.
    expect(await documentosDaEmpresa(admin, company)).toEqual(documentos);
    expect(mark).toMatchObject({ salesDocumentId: marked, posSaleId: null, createdBy: OWNER, createdAt: '2026-12-26T15:00:00.000Z', undoneAt: null });
    const page = await list(company);
    expect(page).toMatchObject({ summary: { sem_nota: { count: 1, cents: 10_000 } }, marked: { count: 1, cents: 10_000 }, items: [{ number: '2' }] });
    expect(page.items[0]).not.toHaveProperty('mark');
    expect((await list(company, { situation: 'marcada' })).items).toEqual([expect.objectContaining({
      number: '1', situation: 'sem_nota', mark: { id: mark.id, kind: 'outro_sistema', reason: 'Nota do sistema antigo SINTETICO', documentNumber: '4512', accessKey: null, createdBy: OWNER, createdAt: '2026-12-26T15:00:00.000Z' },
    })]);
    expect((await general(company)).map((item) => item.number)).toEqual(['2']);
    await expect(marks().mark(context(company), outside('vendas', marked))).rejects.toMatchObject({ statusCode: 409, code: 'SALE_NOTE_MARK_ALREADY_MARKED' });
    // A conferência da emissão automática respeita a marcação enquanto ela vale.
    const autoIssue = new PostgresAutoIssueRepository();
    const seenByAutoIssue = () => database.withTenantScope(company, (tx) => autoIssue.saleMarkedWithoutNote(tx, company, mark.salesDocumentId!));
    expect(await seenByAutoIssue()).toBe(true);
    expect(await marks().undo(context(company), mark.id, 'Marquei a venda errada')).toMatchObject({ undoneBy: OWNER, undoneReason: 'Marquei a venda errada' });
    expect(await seenByAutoIssue()).toBe(false);
    await expect(marks().undo(context(company), mark.id, 'Desfazer de novo')).rejects.toMatchObject({ statusCode: 409, code: 'SALE_NOTE_MARK_ALREADY_UNDONE' });
    expect(await numbers(company, 'pendentes')).toEqual([1, 2]);
    expect((await general(company)).map((item) => item.number)).toEqual(['2', '1']);
    await marks().mark(context(company), { source: 'vendas', saleId: marked, kind: 'dispensada', reason: 'Conferido com o contador' });
    expect((await marks().history(context(company), { source: 'vendas', saleId: marked })).map((item) => [item.kind, item.undoneAt === null]).sort()).toEqual([['dispensada', true], ['outro_sistema', false]]);
  });

  it('PEND-226: duas pessoas marcam a mesma venda ao mesmo tempo: uma marcação só', async () => {
    const company = await createCompany(tenants[0]);
    const id = await sale(company, { number: 1 });
    const results = await Promise.allSettled([marks().mark(context(company), outside('vendas', id)), marks().mark(context(company), outside('vendas', id))]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await list(company)).marked.count).toBe(1);
  });

  it('PEND-226: só venda confirmada da própria empresa; o banco não deixa apagar nem mudar a marcação', async () => {
    const company = await createCompany(tenants[0]);
    const stranger = await createCompany(tenants[1]);
    const id = await sale(company, { number: 1 });
    for (const [who, target] of [[stranger, id], [company, await sale(company, { number: 2, status: 'cancelada' })], [company, await sale(company, { number: 3, demo: true })], [company, randomUUID()]] as const) {
      await expect(marks().mark(context(who), outside('vendas', target))).rejects.toMatchObject({ statusCode: 404, code: 'SALE_NOTE_MARK_SALE_NOT_FOUND' });
    }
    const mark = await marks().mark(context(company), outside('vendas', id));
    await expect(marks().undo(context(stranger), mark.id, 'De outra empresa')).rejects.toMatchObject({ statusCode: 404 });
    await scoped(company);
    for (const statement of ['DELETE FROM public.fiscal_sale_note_marks WHERE id = $1', "UPDATE public.fiscal_sale_note_marks SET reason = 'Outro motivo' WHERE id = $1"]) await expect(admin.query(statement, [mark.id])).rejects.toMatchObject({ code: '23514' });
    await expect(database.withTenantScope(company, (tx) => tx.execute(sql`UPDATE public.fiscal_sale_note_marks SET reason = 'Outro motivo' WHERE id = ${mark.id}::uuid`))).rejects.toThrow();
    // Escopo de outra empresa não grava aqui (RLS).
    await expect(database.withTenantScope(stranger, (tx) => tx.execute(sql`INSERT INTO public.fiscal_sale_note_marks (tenant_id, company_id, sales_document_id, kind, reason, created_by)
      VALUES (${company.tenantId}, ${company.companyId}, ${id}::uuid, 'dispensada', 'Tentativa SINTETICA', 'x')`))).rejects.toThrow();
  });

  it('PEND-226: a venda do caixa que ainda não chegou em Vendas entra nos dois avisos, por dono e por unidade, e a marcação dela vale também depois que ela chega', async () => {
    const company = await createCompany(tenants[0]);
    const [u1, u2] = [await unit(company, 'W1'), await unit(company, 'W2')];
    const waiting = await posSale(company, { number: 0, waiting: true, unit: u1, owner: SELLER });
    await posSale(company, { number: 0, waiting: true, status: 'cancelada', unit: u1 });
    const expected = { saleId: waiting.posId, number: 'do caixa às 14:32', origin: 'pdv', factDate: '2026-12-20', totalCents: 10_000, missingCents: 10_000, partyName: 'Cliente Aviso SINTETICO', situation: 'sem_nota', missing: ['produto', 'servico'], inSales: false };
    expect((await list(company)).items).toEqual([expected]);
    expect(await general(company)).toEqual([{ saleId: waiting.posId, number: 'do caixa às 14:32', issueDate: '2026-12-20', totalCents: 10_000, partyName: 'Cliente Aviso SINTETICO', ownerId: SELLER, inSales: false }]);
    expect((await list(company, { businessUnitIds: [u1], owner: SELLER })).items).toEqual([expected]);
    for (const hidden of [{ businessUnitIds: [u2] }, { businessUnitIds: [u1], owner: 'outra-pessoa' }]) {
      expect((await list(company, hidden)).summary.sem_nota.count, JSON.stringify(hidden)).toBe(0);
      expect(await general(company, hidden), JSON.stringify(hidden)).toEqual([]);
    }
    await expect(marks().mark(context(company, [u2]), outside('caixa', waiting.posId))).rejects.toMatchObject({ statusCode: 404 });
    const mark = await marks().mark(context(company), outside('caixa', waiting.posId));
    expect(await list(company)).toMatchObject({ items: [], marked: { count: 1, cents: 10_000 } });
    expect(await general(company)).toEqual([]);
    const arrived = await sale(company, { number: 9, origin: 'pdv', notes: posMirrorMarker(waiting.posId) });
    expect(await list(company, { situation: 'marcada' })).toMatchObject({ marked: { count: 1 }, items: [{ saleId: arrived, number: '9', mark: { id: mark.id } }] });
    expect(await general(company)).toEqual([]);
    await expect(marks().mark(context(company), outside('vendas', arrived))).rejects.toMatchObject({ statusCode: 409 });
    await marks().undo(context(company), mark.id, 'A nota sai por aqui');
    expect(await numbers(company, 'pendentes')).toEqual([9]);
  });

  it('PEND-226: nota pelo caixa tira a venda que ainda não chegou em Vendas; a nota em processamento vale mais que a marcação', async () => {
    const company = await createCompany(tenants[0]);
    const noted = await posSale(company, { number: 0, waiting: true });
    expect((await list(company)).items).toHaveLength(1);
    await note(company, { kind: 'pdv', originId: noted.posId, type: 'nfce' });
    // A NFC-e cobre os produtos: falta a nota dos 25,00 de serviço.
    expect(await list(company)).toMatchObject({ summary: { sem_nota: { count: 1, cents: 2_500 } }, items: [{ saleId: noted.posId, missing: ['servico'], missingCents: 2_500 }] });
    await note(company, { kind: 'pdv', originId: noted.posId, type: 'nfse_nacional' });
    expect((await list(company)).items).toEqual([]);
    expect(await general(company)).toEqual([]);
    const sending = await sale(company, { number: 1 });
    await marks().mark(context(company), outside('vendas', sending));
    await note(company, { originId: sending, status: 'enviando' });
    expect(await list(company, { situation: 'em_processamento' })).toMatchObject({ marked: { count: 0 }, items: [{ number: '1', situation: 'em_processamento' }] });
  });

  /** Em que lugar cada venda aparece: a lista de antes da virada, o aviso geral de depois dela, as em processamento dos dois anos e as marcadas. */
  async function placesOf(company: Company): Promise<Record<string, string[]>> {
    const places: Record<string, string[]> = {};
    const put = (place: string, items: ReadonlyArray<{ number: string }>) => { for (const item of items) (places[item.number] ??= []).push(place); };
    put('pendente', [...(await list(company)).items, ...(await list(company, { situation: 'sem_configuracao' })).items]);
    put('pendente', (await postgresSalesWithoutDocument(database).list(company, { limit: 50, from: WINDOW.startsOn })).items);
    for (const window of [WINDOW, { ...WINDOW, from: WINDOW.startsOn, startsOn: '2028-01-01' }]) put('em processamento', (await postgresYearEndPending(database).list(company, window, query({ situation: 'em_processamento' }))).items);
    put('marcada', (await list(company, { situation: 'marcada' })).items);
    return places;
  }

  it('R27 (REV2), invariante: toda venda confirmada que pede nota está em exatamente um lugar, em 2026 e em 2027', async () => {
    const company = await createCompany(tenants[0]);
    const both = [{ item: 'product' as const, reais: '100.00' }, { item: 'service' as const, reais: '50.00' }];
    const mark = (id: string) => marks().mark(context(company), outside('vendas', id));
    const expected: Record<string, string[]> = {};
    let number = 0;
    for (const date of ['2026-12-31', '2027-01-01', '2027-06-15']) {
      const add = async (places: string[], prepare: (id: string) => Promise<unknown> = async () => undefined, items?: SaleInput['items']) => {
        const id = await sale(company, { number: number += 1, date, ...(items ? { items } : {}) });
        await prepare(id);
        if (places.length > 0) expected[number] = places;
      };
      const [pending, running, marked, noted] = [['pendente'], ['em processamento'], ['marcada'], []];
      await add(pending);
      for (const status of ['rejeitada', 'cancelada', 'erro_envio'] as const) await add(pending, (id) => note(company, { originId: id, status }));
      await add(pending, (id) => note(company, { originId: id, environment: 'homologacao' }));
      await add(pending, (id) => note(company, { originId: id }), both);
      await add(pending, async (id) => { await admin.query('ALTER TABLE public.sales_document_items DISABLE TRIGGER USER'); await scoped(company); await admin.query('DELETE FROM public.sales_document_items WHERE document_id = $1', [id]);
        await admin.query('ALTER TABLE public.sales_document_items ENABLE TRIGGER USER'); });
      await add(pending, async (id) => { const { id: done } = await mark(id); await marks().undo(context(company), done, 'Marcação desfeita'); });
      await add(running, (id) => note(company, { originId: id, status: 'enviando' }));
      await add(running, async (id) => { await mark(id); await note(company, { originId: id, status: 'enviando' }); });
      await add(marked, mark);
      await add(marked, async (id) => { await note(company, { originId: id, status: 'rejeitada' }); await mark(id); });
      await add(marked, async (id) => { await note(company, { originId: id }); await mark(id); }, both);
      await add(noted, (id) => note(company, { originId: id }));
      await add(noted, async (id) => { await note(company, { originId: id }); await note(company, { originId: id, type: 'nfse_nacional' }); }, both);
      await add(noted, async (id) => { await mark(id); await note(company, { originId: id }); });
    }
    // Contrato: a competência decide o lado da virada, qualquer que seja a data da venda.
    for (const [date, competence] of [['2027-01-05', '2026-12'], ['2026-12-28', '2027-01']] as const) {
      await contractSale(company, { number: number += 1, date, competence });
      expected[number] = ['pendente'];
    }
    expect(await placesOf(company)).toEqual(expected);
  }, 120_000);

  it('R27 (REV2): a lista das marcadas olha todas as datas, com filtro, e mostra a situação da nota de cada venda; o arquivo do contador sai igual, por mês', async () => {
    const company = await createCompany(tenants[0]);
    const old = await sale(company, { number: 1, date: '2025-11-30' });
    const refused = await sale(company, { number: 2, date: '2026-12-10' });
    await note(company, { originId: refused, status: 'rejeitada' });
    const later = await sale(company, { number: 3, date: '2027-01-05', items: [{ item: 'product', reais: '5000.00' }] });
    for (const id of [old, refused, later]) await marks().mark(context(company), outside('vendas', id));
    const page = await list(company, { situation: 'marcada' });
    expect(page.items.map((item) => [item.number, item.factDate, item.situation])).toEqual([['3', '2027-01-05', 'sem_nota'], ['2', '2026-12-10', 'rejeitada'], ['1', '2025-11-30', 'sem_nota']]);
    expect(page).toMatchObject({ total: 3, marked: { count: 3, cents: 520_000 }, summary: { sem_nota: { count: 0 }, rejeitada: { count: 0 } } });
    const january = await list(company, { situation: 'marcada', since: '2027-01-01', until: '2027-01-05' });
    expect([january.total, january.items.map((item) => item.number), january.marked.count]).toEqual([1, ['3'], 3]);
    expect((await list(company, { situation: 'marcada', limit: 1, offset: 1 })).items.map((item) => item.number)).toEqual(['2']);
    expect(await list(company)).toMatchObject({ total: 0, items: [], marked: { count: 3 } });
    // Empresa sem configuração fiscal: a marcada também não some.
    const plain = await createCompany(tenants[0], { profileSince: null });
    await marks().mark(context(plain), outside('vendas', await sale(plain, { number: 1 })));
    expect(await list(plain, { situation: 'marcada' })).toMatchObject({ issuesNotes: false, marked: { count: 1 }, items: [{ number: '1' }] });

    const reader = postgresMarkedSales(database, async (ids) => new Map(ids.map((id) => [id, 'Dona SINTETICA'])));
    expect((await reader(company, '2026-11'))).toEqual([]);
    expect(markedSalesCsv(await reader(company, '2026-12')).split('\r\n')).toEqual([
      'venda,data,valor_da_venda,valor_sem_nota,situacao_da_nota,marcada_como,motivo,numero_da_nota,chave,marcada_por,marcada_em',
      '2,2026-12-10,100.00,100.00,nota rejeitada,nota emitida por outro sistema,Nota do sistema antigo SINTETICO,4512,,Dona SINTETICA,2026-12-26T15:00:00.000Z', '',
    ]);
    expect((await reader(company, '2027-01')).map((row) => [row.number, row.totalCents, row.markedByName])).toEqual([['3', 500_000, 'Dona SINTETICA']]);
  });

  it('PEND-226: a venda do caixa marcada em outra data continua na lista das marcadas antes e depois de chegar em Vendas', async () => {
    const company = await createCompany(tenants[0]);
    for (const [number, day] of [[31, '2025-11-30'], [32, '2027-02-10']] as const) {
      const { posId } = await posSale(company, { number: 0, waiting: true, openedAt: `${day}T12:00:00Z` });
      await admin.query('ALTER TABLE public.pos_sales DISABLE TRIGGER USER');
      await admin.query("UPDATE public.pos_sales SET business_date = $2::date, created_at = $2::date + interval '15 hours' WHERE id = $1", [posId, day]);
      await admin.query('ALTER TABLE public.pos_sales ENABLE TRIGGER USER');
      const mark = await marks().mark(context(company), outside('caixa', posId));
      const shown = async () => (await list(company, { situation: 'marcada', since: day, until: day })).items.map((item) => [item.saleId, item.factDate, item.mark?.id]);
      expect(await shown(), day).toEqual([[posId, day, mark.id]]);
      const arrived = await sale(company, { number, date: day, origin: 'pdv', notes: posMirrorMarker(posId) });
      expect(await shown(), day).toEqual([[arrived, day, mark.id]]);
    }
    expect(await list(company, { situation: 'marcada' })).toMatchObject({ total: 2, marked: { count: 2 } });
  });

  it('R27 (REV2): só quem alcança a unidade da ordem de serviço desfaz; o histórico continua à vista depois de a venda ser cancelada', async () => {
    const company = await createCompany(tenants[0]);
    const [u1, u2] = [await unit(company, 'X1'), await unit(company, 'X2')];
    const id = await serviceOrderSale(company, { number: 1, unit: u1 });
    const mark = await marks().mark(context(company, [u1]), outside('vendas', id));
    await expect(marks().undo(context(company, [u2]), mark.id, 'De outra unidade')).rejects.toMatchObject({ statusCode: 404, code: 'SALE_NOTE_MARK_NOT_FOUND' });
    await expect(marks().history(context(company, [u2]), { source: 'vendas', saleId: id })).rejects.toMatchObject({ code: 'SALE_NOTE_MARK_SALE_NOT_FOUND' });
    expect(await marks().undo(context(company, [u1]), mark.id, 'Da mesma unidade')).toMatchObject({ undoneBy: OWNER });
    await marks().mark(context(company), outside('vendas', id));
    await scoped(company, [u1]);
    await admin.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
    await admin.query("UPDATE public.sales_documents SET status = 'cancelada' WHERE id = $1", [id]);
    await admin.query('ALTER TABLE public.sales_documents ENABLE TRIGGER USER');
    expect(await marks().history(context(company), { source: 'vendas', saleId: id })).toHaveLength(2);
    expect(await placesOf(company)).toEqual({});
    await expect(marks().mark(context(company), outside('vendas', id))).rejects.toMatchObject({ code: 'SALE_NOTE_MARK_SALE_NOT_FOUND' });
  });

  it('R27 (REV2): ao marcar, a própria consulta confere a empresa, além do isolamento do banco', async () => {
    const [company, sister, stranger] = [await createCompany(tenants[0]), await createCompany(tenants[0]), await createCompany(tenants[1])];
    const id = await sale(company, { number: 1 });
    // A conexão enxerga a venda (escopo da empresa dona); quem pede é outra empresa.
    const find = (who: Company) => database.withTenantScope(company, (tx) => postgresSaleNoteMarks(database).findSale(tx, { tenantId: who.tenantId, companyId: who.companyId }, null, { source: 'vendas', saleId: id }));
    expect(await find(company)).toMatchObject({ salesDocumentId: id });
    expect(await find(sister)).toBeNull();
    expect(await find(stranger)).toBeNull();
  });

  it('a virada usa o fuso gravado na empresa: a de Manaus ainda está em 31/12 quando a de São Paulo já travou', async () => {
    const [saoPaulo, manaus] = [await createCompany(tenants[0]), await createCompany(tenants[0], { timeZone: 'America/Manaus' })];
    for (const company of [saoPaulo, manaus]) await sale(company, { number: 1, date: '2026-12-31' });
    const read = (company: Company, instant: string) => readYearEndPending({ source: postgresYearEndPending(database), gates: productionReleaseGates, clock: { now: () => new Date(instant) } }, company, query());
    expect(await read(saoPaulo, '2027-01-01T03:30:00.000Z')).toMatchObject({ today: '2027-01-01', phase: 'travada', notify: true, pending: { count: 1, cents: 10_000 } });
    expect(await read(manaus, '2027-01-01T03:30:00.000Z')).toMatchObject({ today: '2026-12-31', phase: 'antes_da_virada', notify: true, pending: { count: 1, cents: 10_000 } });
    expect(await read(manaus, '2027-01-01T04:00:00.000Z')).toMatchObject({ today: '2027-01-01', phase: 'travada' });
  });

  it('venda nascida de um orçamento do caixa: uma linha só, com a origem dela, para o dono e para os demais; a nota emitida na própria venda tira da lista', async () => {
    const company = await createCompany(tenants[0]);
    const id = await quoteSale(company, { number: 2 });
    for (const units of [null, []]) {
      expect((await list(company, { businessUnitIds: units })).items, String(units)).toEqual([expect.objectContaining({ saleId: id, number: '2', origin: 'orcamento_do_caixa', missingCents: 10_000 })]);
      expect((await postgresSalesWithoutDocument(database).list(company, { limit: 50, businessUnitIds: units })).items.map((item) => item.saleId)).toEqual([id]);
    }
    await note(company, { originId: id, type: 'nfce' });
    expect((await list(company)).items).toEqual([]);
    expect((await postgresSalesWithoutDocument(database).list(company, { limit: 50 })).items).toEqual([]);
  });

  it('sorteio de 260 vendas de todas as origens, com o orçamento do caixa: cada uma aparece em um lugar só, com o valor certo', async () => {
    const company = await createCompany(tenants[0], { profileSince: '2026-03-01' });
    const [u1, u2] = [await unit(company, 'R1'), await unit(company, 'R2')];
    let seed = 20261227; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
    type Need = { grp: 'produto' | 'servico'; cents: number };
    type Rec = { id: string; canal: string; fact: string; total: number; needs: Need[]; notes: Array<{ grp: string; ok: boolean; running: boolean }>; marked: boolean; eligible: boolean; unit: string | null };
    const all: Rec[] = [];
    const ESTADOS = [['autorizada', 'simulacao', 1, 0], ['cancelamento_pendente', 'simulacao', 1, 0], ['enviando', 'simulacao', 0, 1], ['enviando', 'homologacao', 0, 0], ['autorizada', 'homologacao', 0, 0], ['rejeitada', 'simulacao', 0, 0], ['cancelada', 'simulacao', 0, 0], ['erro_envio', 'simulacao', 0, 0]] as const;
    for (let n = 1; n <= 260; n += 1) {
      const canal = pick(['manual', 'manual', 'manual', 'os', 'contrato', 'caixa', 'caixa_espera', 'orcamento_do_caixa', 'orcamento_do_caixa']);
      const date = pick(['2025-11-30', '2026-02-10', '2026-03-01', '2026-12-31', '2027-01-01', '2027-03-03']);
      const rec: Rec = { id: '', canal, fact: date, total: 0, needs: [], notes: [], marked: false, eligible: true, unit: null };
      let kind: 'venda' | 'pdv' | 'contrato_ciclo' = 'venda'; let origin = ''; let source: 'vendas' | 'caixa' = 'vendas';
      if (canal === 'manual' || canal === 'orcamento_do_caixa') {
        const shape = pick(['p', 's', 'ps']);
        const items = [...(shape.includes('p') ? [{ item: 'product' as const, reais: '100.00', allocated: '7.33' }] : []), ...(shape.includes('s') ? [{ item: 'service' as const, reais: '50.00' }] : [])];
        const dead = rnd() < 0.12 ? pick(['cancelada', 'demo', 'orcamento']) : '';
        rec.id = await (canal === 'manual' ? sale : quoteSale)(company, { number: n, date, items, ...(dead === 'cancelada' ? { status: 'cancelada' } : dead === 'demo' ? { demo: true } : dead === 'orcamento' ? { kind: 'orcamento', status: 'rascunho' } : {}) });
        rec.eligible = dead === ''; origin = rec.id;
        if (shape.includes('p')) rec.needs.push({ grp: 'produto', cents: 9_267 }); if (shape.includes('s')) rec.needs.push({ grp: 'servico', cents: 5_000 });
      } else if (canal === 'os') {
        rec.unit = pick([null, u1, u2]); rec.id = await serviceOrderSale(company, { number: n, ...(rec.unit ? { unit: rec.unit } : {}) }); origin = rec.id; rec.fact = '2026-12-10'; rec.needs.push({ grp: 'servico', cents: 8_000 });
      } else if (canal === 'contrato') {
        const competence = pick(['2025-12', '2026-02', '2026-12', '2027-01']); const off = rnd() < 0.15;
        const made = await contractSale(company, { number: n, date, competence, ...(off ? { billingStatus: 'cancelada' } : {}) });
        rec.id = made.saleId; origin = made.cycle; kind = 'contrato_ciclo'; rec.fact = `${competence}-01`; rec.eligible = !off; rec.needs.push({ grp: 'servico', cents: 25_000 });
      } else {
        rec.unit = pick([null, u1, u2]); const off = rnd() < 0.15; const waiting = canal === 'caixa_espera';
        const made = await posSale(company, { number: n, ...(rec.unit ? { unit: rec.unit } : {}), ...(off ? { status: 'cancelada' } : {}), ...(waiting ? { waiting: true } : {}) });
        rec.id = waiting ? made.posId : made.saleId; origin = made.posId; kind = 'pdv'; rec.eligible = !off; rec.fact = waiting ? '2026-12-20' : '2026-12-10';
        if (waiting) { source = 'caixa'; rec.needs.push({ grp: 'produto', cents: 7_500 }, { grp: 'servico', cents: 2_500 }); } else rec.needs.push({ grp: 'produto', cents: 10_000 });
      }
      rec.total = rec.needs.reduce((sum, need) => sum + need.cents, 0);
      let attempt = 0;
      const emit = async () => {
        for (const need of rec.needs) {
          if (rnd() < 0.4) continue;
          const type = need.grp === 'servico' ? pick(['nfse', 'nfse_nacional'] as const) : kind === 'pdv' ? 'nfce' as const : 'nfe' as const;
          for (let tries = pick([0, 0, 1, 2]); tries > 0; tries -= 1) await note(company, { kind, originId: origin, type, status: pick(['rejeitada', 'cancelada', 'erro_envio'] as const), attempt: attempt += 1 });
          const [status, environment, ok, running] = pick(ESTADOS);
          await note(company, { kind, originId: origin, type, status, attempt: attempt += 1, ...(environment === 'homologacao' ? { environment } : {}) });
          rec.notes.push({ grp: need.grp, ok: ok === 1, running: running === 1 });
        }
      };
      const tag = async () => {
        if (!rec.eligible || rnd() >= 0.3) return;
        await scoped(company, rec.unit ? [rec.unit] : []);
        try { const made = await marks().mark(context(company), outside(source, source === 'caixa' ? origin : rec.id)); rec.marked = true; if (rnd() < 0.25) { await marks().undo(context(company), made.id, 'Desfeita no sorteio'); rec.marked = false; } }
        catch (error) { expect((error as { code?: string }).code).toMatch(/^SALE_NOTE_MARK_/u); }
      };
      if (rnd() < 0.5) { await tag(); await emit(); } else { await emit(); await tag(); }
      all.push(rec);
    }
    /** A regra escrita à parte, só a partir do que foi gravado. */
    const placeOf = (rec: Rec): { place: string; cents: number } => {
      if (!rec.eligible) return { place: 'nao pede', cents: 0 };
      const open = rec.needs.filter((need) => !rec.notes.some((row) => row.grp === need.grp && row.ok));
      if (open.length === 0) return { place: 'com nota', cents: 0 };
      const act = open.filter((need) => !rec.notes.some((row) => row.grp === need.grp && row.running));
      const shown = act.length > 0 ? act : open; const cents = shown.length === rec.needs.length ? rec.total : shown.reduce((sum, need) => sum + need.cents, 0);
      if (act.length === 0) return { place: rec.fact < '2026-01-01' ? 'processando 2025' : 'processando', cents };
      if (rec.marked) return { place: 'marcada', cents };
      return { place: rec.fact < '2026-01-01' ? 'pendente 2025' : 'pendente', cents };
    };
    const check = async (units: readonly string[] | null) => {
      const seen = new Map<string, Array<{ place: string; cents: number | null }>>();
      const put = (place: string, items: ReadonlyArray<{ saleId: string; missingCents?: number }>) => { for (const item of items) seen.set(item.saleId, [...(seen.get(item.saleId) ?? []), { place, cents: item.missingCents ?? null }]); };
      const big = { limit: 1_000, businessUnitIds: units };
      put('pendente', (await list(company, big)).items); put('pendente', (await list(company, { ...big, situation: 'sem_configuracao' })).items);
      put('pendente', (await postgresSalesWithoutDocument(database).list(company, { limit: 1_000, from: WINDOW.startsOn, businessUnitIds: units })).items);
      for (const window of [WINDOW, { ...WINDOW, from: WINDOW.startsOn, startsOn: '2028-01-01' }]) put('processando', (await postgresYearEndPending(database).list(company, window, query({ ...big, situation: 'em_processamento' }))).items);
      put('marcada', (await list(company, { ...big, situation: 'marcada' })).items);
      const wrong: unknown[] = [];
      for (const rec of all.filter((row) => units === null || row.unit === null || units.includes(row.unit))) {
        const want = placeOf(rec); const got = seen.get(rec.id) ?? []; seen.delete(rec.id);
        const visible = ['pendente', 'processando', 'marcada'].includes(want.place);
        if (visible ? got.length !== 1 || got[0]!.place !== want.place || (got[0]!.cents !== null && got[0]!.cents !== want.cents) : got.length !== 0) wrong.push({ rec, want, got });
      }
      return [...wrong, ...[...seen].map(([id, got]) => ({ id, got }))];
    };
    const total = [...await check(null), ...await check([u1]), ...await check([])];
    expect(total).toEqual([]);
    expect(all.filter((rec) => rec.canal === 'orcamento_do_caixa' && placeOf(rec).place === 'pendente').length).toBeGreaterThan(5);
  }, 400_000);
});