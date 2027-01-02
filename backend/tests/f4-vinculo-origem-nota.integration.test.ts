import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { dispatchFiscalOriginReaders } from '../api/src/fiscal/dce/index.js';
import { FiscalIssuanceService, manualFiscalOriginReader, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  OriginFiscalService,
  PostgresFiscalOriginLinkRepository,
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
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalActorContext, FiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import type { FiscalOriginLinkRepository } from '../api/src/fiscal/origins/index.js';

/*
 * F4-H1 no Postgres real (banco descartável dz23_f4_h1, migrações até a 20261210000800 + a 000850):
 *   - leitor da venda (travada), emissão da D4 (compositor SINTETICO da D4 atrás do rascunho por modelo da H1; provedor
 *     falso) e o vínculo nota ↔ venda ↔ parcelas em fiscal_document_origins;
 *   - B não emite nem lê a venda/vínculo da A (RLS + escopo);
 *   - duas emissões concorrentes da mesma venda → uma nota (a outra 409);
 *   - guarda do banco: venda com nota viva não cancela nem troca a regra de operação (SALE_LOCKED_BY_FISCAL_DOCUMENT), mesmo
 *     por SQL direto; sem nota viva, a regra de operação da venda confirmada muda; o espelho do PDV também trava (vínculo);
 *   - vínculo só-inserção (UPDATE/DELETE recusados).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Company = { tenantId: string; companyId: string; establishmentId: string; customerId: string; productId: string };

describeWithDatabase('F4-H1: nota a partir da venda no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Company;
  let companyB: Company;
  const actor = 'vendedor-sintetico-1';

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { message?: string; code?: string }) => ({ message: failure.message, code: failure.code }));
  const failure = (promise: Promise<unknown>) => promise.then(() => null, (error: Error & { code?: string; statusCode?: number }) => error);

  async function company(cnpj: string): Promise<Company> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-H1', 'active')", [companyId, tenantId, `company-f4h1-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
       VALUES ($1, $2, true, 'Matriz SINTETICA LTDA', $3, 'America/Sao_Paulo', 'teste:f4-h1', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')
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
  async function sale(scope: Company, options: { id?: string; origin?: 'manual' | 'pdv'; partyId?: string } = {}) {
    number += 1;
    return database.withTenantScope(scope, (tx) => new DrizzleSalesRepository(database).create(tx, scope, {
      ...(options.id ? { id: options.id } : {}), kind: 'venda', number, partyId: options.partyId ?? scope.customerId, issueDate: '2026-12-10',
      items: [{ itemId: scope.productId, description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 10000 }],
      installments: [{ number: 1, dueDate: '2027-01-10', amountCents: 10000, method: 'pix' }], ownerId: actor, origin: options.origin ?? 'manual',
    }, actor));
  }

  function setup(scope: Company) {
    const backend = postgresFiscalIssuanceBackend(database) as FiscalIssuanceBackend<unknown>;
    const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(postgresFiscalOriginSources(database)), manualFiscalOriginReader());
    const clock = { now: () => new Date() };
    // Estabelecimento real (na transação da emissão); regras de operação SINTETICAS (a C2 tem a integração dela).
    const drafts = { ...postgresOriginDraftDependencies(database, clock),
      operationRules: async () => [operationFor({ name: 'Venda SINTETICO' }), operationFor({ id: '0c5a0000-0000-4000-8000-00000000b002', documentType: 'nfce' })] };
    const composer = fakeComposer();
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const issuance = new FiscalIssuanceService({
      backend, origins, composer: withOriginDrafts(composer, drafts), calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider),
      quota: fakeQuota(), clock,
    });
    const service = new OriginFiscalService({
      backend, origins, drafts, preview: { preview: async () => { throw new Error('prévia da C5 fora deste teste'); } }, issuance,
      links: new PostgresFiscalOriginLinkRepository() as unknown as FiscalOriginLinkRepository<unknown>,
    });
    const ctx = (actorId = actor): FiscalActorContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'pessoa', ownOnly: false,
      audit: async () => undefined });
    return { service, ctx, composer, provider };
  }

  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-H1', 'active')", [tenantId, `tenant-f4h1-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11444777000161');
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      const tables = ['fiscal_document_origins', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'sales_documents',
        'sales_document_items', 'sales_document_installments', 'sales_document_events'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM fiscal_document_origins WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_document_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_documents WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM sales_document_installments WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM sales_document_items WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM sales_document_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM sales_documents WHERE tenant_id = $1', [tenantId]);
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

  it('venda confirmada → nota viva ligada à venda e às parcelas; B não emite nem lê a venda da A', async () => {
    const env = setup(companyA);
    const created = await sale(companyA);
    const issued = await env.service.issue(env.ctx(), { kind: 'venda', id: created.id }, { type: 'nfe', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-h1-integracao-${randomUUID()}` });
    expect(issued.document).toMatchObject({ status: 'autorizada', type: 'nfe', origin: { kind: 'venda', id: created.id }, originOwnerId: actor,
      establishmentId: companyA.establishmentId });
    const links = await asApp(companyA, () => app.query('SELECT origin_kind, sales_document_id::text AS sale, installments, total_cents::text AS total FROM fiscal_document_origins WHERE fiscal_document_id = $1', [issued.document.id]));
    expect(links.rows).toEqual([{ origin_kind: 'venda', sale: created.id, installments: [{ number: 1, dueDate: '2027-01-10', amountCents: 10000 }], total: '10000' }]);
    const view = await postgresSaleFiscalView(database).documentsForSale(companyA, created.id);
    expect(view).toEqual([expect.objectContaining({ id: issued.document.id, status: 'autorizada', live: true })]);

    const fromB = setup(companyB);
    expect(await failure(fromB.service.issue(fromB.ctx(), { kind: 'venda', id: created.id }, { type: 'nfe', previewHash: fromB.composer.previewHash(),
      idempotencyKey: `chave-h1-integracao-${randomUUID()}` }))).toMatchObject({ code: 'FISCAL_ORIGIN_NOT_FOUND', statusCode: 404 });
    expect((await asApp(companyB, () => app.query('SELECT count(*)::int AS n FROM fiscal_document_origins'))).rows[0]).toEqual({ n: 0 });
    expect(await postgresSaleFiscalView(database).documentsForSale(companyB, created.id)).toEqual([]);
  });

  it('duas emissões concorrentes da mesma venda → uma nota', async () => {
    const env = setup(companyA);
    const created = await sale(companyA);
    const attempts = await Promise.allSettled([1, 2, 3].map(() => env.service.issue(env.ctx(), { kind: 'venda', id: created.id },
      { type: 'nfe', previewHash: env.composer.previewHash(), idempotencyKey: `chave-h1-concorrente-${randomUUID()}` })));
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    const rejected = attempts.filter((attempt): attempt is PromiseRejectedResult => attempt.status === 'rejected');
    const reasons = rejected.map((attempt) => attempt.reason as { code?: string; message?: string });
    expect(reasons.map((reason) => reason.code), JSON.stringify(reasons.map((reason) => reason.message))).toEqual(['FISCAL_DOCUMENT_ALREADY_ISSUED', 'FISCAL_DOCUMENT_ALREADY_ISSUED']);
    const count = await admin.query("SELECT count(*)::int AS n FROM fiscal_documents WHERE origin_kind = 'venda' AND origin_id = $1", [created.id]);
    expect(count.rows[0]).toEqual({ n: 1 });
    expect(env.provider.issued).toHaveLength(1);
  });

  it('guarda do banco: nota viva trava cancelar e trocar a regra da venda (também o espelho do PDV, pelo vínculo); sem nota, a regra muda', async () => {
    const env = setup(companyA);
    const free = await sale(companyA);
    const rule = '0c5a0000-0000-4000-8000-00000000b001';
    await asApp(companyA, () => app.query('UPDATE sales_documents SET fiscal_operation_rule_id = $1 WHERE id = $2', [rule, free.id]));

    const locked = await sale(companyA);
    await env.service.issue(env.ctx(), { kind: 'venda', id: locked.id }, { type: 'nfe', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-h1-trava-${randomUUID()}` });
    for (const statement of ["UPDATE sales_documents SET status = 'cancelada' WHERE id = $1", `UPDATE sales_documents SET fiscal_operation_rule_id = '${rule}' WHERE id = $1`]) {
      const refused = await asApp(companyA, () => pgFailure(app.query(statement, [locked.id])));
      expect(refused?.message).toBe('SALE_LOCKED_BY_FISCAL_DOCUMENT');
    }
    // Observações continuam livres.
    await asApp(companyA, () => app.query("UPDATE sales_documents SET notes = 'entregar SINTETICO' WHERE id = $1", [locked.id]));

    const posSaleId = randomUUID();
    const mirror = await sale(companyA, { id: posMirrorSaleId(companyA, posSaleId), origin: 'pdv', partyId: posConsumerPartyId(companyA) });
    const nfce = await env.service.issue(env.ctx(), { kind: 'pdv', id: posSaleId }, { type: 'nfce', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-h1-pdv-${randomUUID()}` });
    expect(nfce.document).toMatchObject({ type: 'nfce', recipientPartyId: null });
    const mirrorRefused = await asApp(companyA, () => pgFailure(app.query("UPDATE sales_documents SET status = 'cancelada' WHERE id = $1", [mirror.id])));
    expect(mirrorRefused?.message).toBe('SALE_LOCKED_BY_FISCAL_DOCUMENT');
  });

  it('vínculo só-inserção: UPDATE e DELETE recusados; app sem privilégio de DELETE', async () => {
    const env = setup(companyA);
    const created = await sale(companyA);
    const issued = await env.service.issue(env.ctx(), { kind: 'venda', id: created.id }, { type: 'nfe', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-h1-vinculo-${randomUUID()}` });
    const update = await pgFailure(admin.query('UPDATE fiscal_document_origins SET total_cents = 1 WHERE fiscal_document_id = $1', [issued.document.id]));
    expect(update).not.toBeNull();
    const del = await asApp(companyA, () => pgFailure(app.query('DELETE FROM fiscal_document_origins WHERE fiscal_document_id = $1', [issued.document.id])));
    expect(del?.code).toBe('42501');
    const privileges = await admin.query("SELECT has_table_privilege('dz23_app', 'public.fiscal_document_origins', 'DELETE') AS del, has_table_privilege('dz23_app', 'public.fiscal_document_origins', 'UPDATE') AS upd");
    expect(privileges.rows[0]).toEqual({ del: false, upd: false });
  });
});
