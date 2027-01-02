import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { dispatchFiscalOriginReaders } from '../api/src/fiscal/dce/index.js';
import { FiscalIssuanceService, manualFiscalOriginReader, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  OriginFiscalService,
  postgresFiscalOriginSources,
  postgresOriginDraftDependencies,
  salesFiscalOriginReaders,
  withOriginDrafts,
} from '../api/src/fiscal/origins/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { posConsumerPartyId } from '../api/src/pos/pos-consumer.js';
import { POS_SYSTEM_ACTOR, posMirrorSaleId } from '../api/src/pos/pos-sales.bridge.js';
import { postgresSaleFiscalView } from '../api/src/sales/sales-fiscal-view.js';
import { DrizzleSalesRepository } from '../api/src/sales/sales.repository.js';
import { operationFor } from './helpers/fiscal-cenarios.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeQuota, fakeResolver, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { POS_SALE_TABLES, insertPosSale } from './helpers/pos-sale-row.js';

import type { FiscalActorContext, FiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import type { FiscalOriginLinkRepository } from '../api/src/fiscal/origins/index.js';

/*
 * F4-FIX-DS-C (C-01) no Postgres real (banco descartável dz23_f4_fixc, migrações até a 20261210001230):
 * a nota do CICLO DO CONTRATO e a da VENDA DO PDV não gravam o id da venda em origin_id; o vínculo nota ↔ venda é gravado
 * depois, em outra transação. Aqui o vínculo FALHA de propósito e mesmo assim:
 *   - a venda mostra a nota viva (porta SaleFiscalView) e o guarda do banco recusa cancelar e trocar a regra de operação
 *     (SALE_LOCKED_BY_FISCAL_DOCUMENT), achando a nota pela origem;
 *   - a marca {"pdvSaleId": ...} da venda espelho do PDV não muda (SALE_POS_MARKER_IMMUTABLE); as observações seguem livres.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Company = { tenantId: string; companyId: string; establishmentId: string; customerId: string; productId: string };

describeWithDatabase('F4-FIX-DS-C: venda travada pela nota do ciclo do contrato e do PDV mesmo sem o vínculo', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let company: Company;
  const actor = 'vendedor-sintetico-fixc';

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { message?: string; code?: string }) => ({ message: failure.message, code: failure.code }));

  async function createCompany(cnpj: string): Promise<Company> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-C', 'active')", [companyId, tenantId, `company-fixc-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
       VALUES ($1, $2, true, 'Matriz SINTETICA LTDA', $3, 'America/Sao_Paulo', 'teste:fix-c', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')
       RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    const scope = { tenantId, companyId };
    const parties = new DrizzlePartiesRepository(database);
    const catalog = new DrizzleCatalogRepository(database);
    const customer = await database.withTenantScope(scope, (tx) => parties.create(tx, scope, {
      kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', document: { kind: 'cnpj', value: '11222333000181' }, taxpayerIndicator: 'nao_contribuinte',
      addresses: [{ kind: 'principal', street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }],
    }, actor));
    await database.withTenantScope(scope, (tx) => parties.create(tx, scope, {
      id: posConsumerPartyId(scope), kind: 'pf', roles: ['customer'], name: 'Consumidor final',
    }, POS_SYSTEM_ACTOR));
    const product = await database.withTenantScope(scope, (tx) => catalog.create(tx, scope, {
      type: 'produto', format: 'simples', name: 'Mesa SINTETICO', sku: `MESA-${companyId.slice(0, 8)}`, unit: 'UN', salePriceCents: 10000,
      fiscal: { ncm: '94036000', origin: 0 },
    }, actor));
    return { ...scope, establishmentId: establishment.rows[0]!.id, customerId: customer.id, productId: product.id };
  }

  let number = 0;
  async function sale(options: { id?: string; origin?: 'manual' | 'pdv' | 'contrato'; partyId?: string; internalNotes?: string } = {}) {
    number += 1;
    return database.withTenantScope(company, (tx) => new DrizzleSalesRepository(database).create(tx, company, {
      ...(options.id ? { id: options.id } : {}), kind: 'venda', number, partyId: options.partyId ?? company.customerId, issueDate: '2026-12-10',
      items: [{ itemId: company.productId, description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 10000 }],
      installments: [{ number: 1, dueDate: '2027-01-10', amountCents: 10000, method: 'pix' }], ownerId: actor, origin: options.origin ?? 'manual',
      ...(options.internalNotes ? { internalNotes: options.internalNotes } : {}),
    }, actor));
  }

  /** Emissão de verdade (D4 + rascunho da H1, provedor falso) com o vínculo FORÇADO a falhar. */
  function setup() {
    const backend = postgresFiscalIssuanceBackend(database) as FiscalIssuanceBackend<unknown>;
    const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(postgresFiscalOriginSources(database)), manualFiscalOriginReader());
    const clock = { now: () => new Date() };
    const drafts = { ...postgresOriginDraftDependencies(database, clock),
      operationRules: async () => [operationFor({ name: 'Venda SINTETICO' }), operationFor({ id: '0c5a0000-0000-4000-8000-00000000b002', documentType: 'nfce' })] };
    const composer = fakeComposer();
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const issuance = new FiscalIssuanceService({
      backend, origins, composer: withOriginDrafts(composer, drafts), calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider),
      quota: fakeQuota(), clock: emissionClock,
    });
    const failingLinks: FiscalOriginLinkRepository<unknown> = {
      ensure: async () => { throw Object.assign(new Error('vínculo SINTETICO indisponível'), { code: 'LINK_DOWN' }); },
      findByDocument: async () => null,
      listBySale: async () => [],
    };
    const logged: Array<Record<string, unknown>> = [];
    const service = new OriginFiscalService({
      backend, origins, drafts, preview: { preview: async () => { throw new Error('prévia da C5 fora deste teste'); } }, issuance, links: failingLinks, clock,
      logger: { error: (context) => { logged.push(context); } },
    });
    const ctx: FiscalActorContext = { tenantId: company.tenantId, companyId: company.companyId, actorId: actor, actorKind: 'pessoa', ownOnly: false,
      audit: async () => undefined };
    return { service, ctx, composer, logged };
  }

  async function asApp<T>(work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [company.tenantId, company.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  async function assertLocked(saleId: string, documentId: string) {
    const rows = await admin.query('SELECT count(*)::int AS n FROM fiscal_document_origins WHERE fiscal_document_id = $1', [documentId]);
    expect(rows.rows[0]).toEqual({ n: 0 });
    for (const statement of ["UPDATE sales_documents SET status = 'cancelada' WHERE id = $1",
      "UPDATE sales_documents SET fiscal_operation_rule_id = '0c5a0000-0000-4000-8000-00000000b001' WHERE id = $1"]) {
      const refused = await asApp(() => pgFailure(app.query(statement, [saleId])));
      expect(refused?.message, statement).toBe('SALE_LOCKED_BY_FISCAL_DOCUMENT');
    }
    await asApp(() => app.query("UPDATE sales_documents SET notes = 'entregar SINTETICO' WHERE id = $1", [saleId]));
    const view = await postgresSaleFiscalView(database).documentsForSale(company, saleId);
    expect(view).toEqual([expect.objectContaining({ id: documentId, status: 'autorizada', live: true })]);
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-C', 'active')", [tenantId, `tenant-fixc-${tenantId}`]);
    company = await createCompany('12345678000195');
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      const tables = ['fiscal_document_origins', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'sales_documents',
        'sales_document_items', 'sales_document_installments', 'sales_document_events', 'sales_contract_billings', 'sales_contracts', ...POS_SALE_TABLES];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of ['fiscal_document_origins', 'fiscal_document_events', 'fiscal_audit_events', 'fiscal_documents', 'fiscal_tax_calculations']) {
        await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      }
      for (const table of ['sales_contract_billings', 'sales_contracts', 'sales_document_installments', 'sales_document_items', 'sales_document_events', 'sales_documents', ...POS_SALE_TABLES]) {
        await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      }
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const table of ['catalog_items', 'party_addresses', 'parties', 'company_establishments', 'companies']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('ciclo do contrato: vínculo falhou, a venda da competência mesmo assim mostra a nota e não cancela nem troca a regra', async () => {
    const env = setup();
    const billed = await sale({ origin: 'contrato' });
    const contract = await admin.query<{ id: string }>(
      `INSERT INTO sales_contracts (tenant_id, company_id, number, party_id, start_date, owner_id, created_by)
       VALUES ($1, $2, 1, $3, '2026-12-01', $4, $4) RETURNING id::text AS id`, [company.tenantId, company.companyId, company.customerId, actor]);
    const billing = await admin.query<{ id: string }>(
      `INSERT INTO sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount, sales_document_id, status, created_by)
       VALUES ($1, $2, $3, '2026-12', '2026-12-10', 100.00, $4, 'gerada', $5) RETURNING id::text AS id`,
      [company.tenantId, company.companyId, contract.rows[0]!.id, billed.id, actor]);
    const cycle = `${contract.rows[0]!.id}:${billing.rows[0]!.id}`;
    const issued = await env.service.issue(env.ctx, { kind: 'contrato_ciclo', id: cycle }, { type: 'nfe', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-fixc-ciclo-${randomUUID()}` });
    expect(issued.document).toMatchObject({ status: 'autorizada', origin: { kind: 'contrato_ciclo', id: cycle } });
    expect(env.logged.map((entry) => entry.event)).toContain('fiscal.origin_link_failed');
    await assertLocked(billed.id, issued.document.id);
  });

  it('C-02: cliente anonimizado (LGPD) não entra na nota da venda — a leitura da pessoa não o devolve e a nota acusa a falta', async () => {
    const sources = postgresFiscalOriginSources(database);
    const holder = await database.withTenantScope(company, (tx) => new DrizzlePartiesRepository(database).create(tx, company, {
      kind: 'pf', roles: ['customer'], name: 'Titular SINTETICO', document: { kind: 'cpf', value: '52998224725' },
    }, actor));
    const created = await sale({ partyId: holder.id });
    expect((await database.withTenantScope(company, (tx) => sources.party(tx, company, holder.id, '2026-12-11')))?.name).toBe('Titular SINTETICO');
    const anonymized = await admin.query('UPDATE parties SET anonymized_at = now() WHERE tenant_id = $1 AND company_id = $2 AND id = $3',
      [company.tenantId, company.companyId, holder.id]);
    expect(anonymized.rowCount).toBe(1);
    const read = await database.withTenantScope(company, async (tx) => ({
      party: await sources.party(tx, company, holder.id, '2026-12-11'),
      snapshot: await salesFiscalOriginReaders(sources).venda.read(tx, company, { kind: 'venda', id: created.id }, { actorId: actor }),
    }));
    expect(read.party).toBeNull();
    const recipient = (read.snapshot.payload as { origin: { recipient: { name: string; gaps: Array<{ code: string }> } } }).origin.recipient;
    expect(recipient.name).not.toBe('Titular SINTETICO');
    expect(recipient.gaps.map((gap) => gap.code)).toContain('CUSTOMER_FISCAL_DATA_MISSING');
  });

  it('venda do PDV: vínculo falhou, o espelho mesmo assim mostra a NFC-e e não cancela; a marca do caixa não muda', async () => {
    const env = setup();
    const posSaleId = randomUUID();
    await insertPosSale(admin, company, posSaleId, 10_000);
    const mirror = await sale({ id: posMirrorSaleId(company, posSaleId), origin: 'pdv', partyId: posConsumerPartyId(company), internalNotes: posMirrorMarker(posSaleId) });
    const issued = await env.service.issue(env.ctx, { kind: 'pdv', id: posSaleId }, { type: 'nfce', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-fixc-pdv-${randomUUID()}` });
    expect(issued.document).toMatchObject({ status: 'autorizada', type: 'nfce', origin: { kind: 'pdv', id: posSaleId } });
    await assertLocked(mirror.id, issued.document.id);

    for (const notes of ['observação SINTETICA', null, posMirrorMarker(randomUUID())]) {
      const refused = await asApp(() => pgFailure(app.query('UPDATE sales_documents SET internal_notes = $2 WHERE id = $1', [mirror.id, notes])));
      expect(refused?.message, String(notes)).toBe('SALE_POS_MARKER_IMMUTABLE');
    }
    // Venda que não veio do PDV: observações internas livres como antes.
    const manual = await sale();
    await asApp(() => app.query("UPDATE sales_documents SET internal_notes = 'interna SINTETICA' WHERE id = $1", [manual.id]));
  });
});
