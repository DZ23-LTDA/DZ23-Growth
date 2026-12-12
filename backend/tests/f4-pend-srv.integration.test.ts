import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresSalesWithoutDocument } from '../api/src/fiscal/alerts/sales-without-document.js';
import { FiscalCertificateService, postgresCertificateStore } from '../api/src/fiscal/certificates/index.js';
import { PostgresFiscalDocumentRepository } from '../api/src/fiscal/issuance/fiscal-document.repository.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';
import { PostgresMissionsRepository } from '../api/src/onboarding-missions/missions.repository.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FiscalDocumentRow } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-PEND-SRV no Postgres real (banco descartável dz23_f4_pendsrv, todas as migrações), como dz23_app com RLS:
 *   - item 2: a remoção do certificado grava `certificate_remove` em fiscal_audit_events NA MESMA transação da remoção; a CHECK
 *     continua recusando operação desconhecida;
 *   - item 3: o fato `hasFiscalSetup` só com emissor conectado E certificado A1 ativo (removido ou vencido não conta);
 *   - item 4: a busca acha a nota v2 por número, chave inteira, fim da chave e nome do cliente; "só os seus" pelo dono da
 *     operação; a empresa B não acha; o índice da 20261210001381 é criado com a nota já gravada sem tocar nela (guarda imutável);
 *   - item 5a: venda confirmada sem nota viva entra no sino; com nota viva sai; "só os seus" pelo dono da venda. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Company = { tenantId: string; companyId: string; establishmentId: string };
const actor = 'pessoa-sintetica-pend-srv';

/** Chave de acesso SINTETICA da NF-e (44 posições, DV módulo 11 como no MOC). */
function accessKey(cnpj: string, number: number): string {
  // cUF 35 · AAMM 2612 · CNPJ · modelo 55 · série 001 · nNF (9) · tpEmis 1 · cNF (8) = 43 posições + DV.
  const base = `352612${cnpj}55001${String(number).padStart(9, '0')}1${String(number).padStart(8, '0')}`;
  let sum = 0;
  let weight = 2;
  for (let index = base.length - 1; index >= 0; index -= 1) {
    sum += Number(base[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  return `${base}${remainder < 2 ? 0 : 11 - remainder}`;
}

describeWithDatabase('F4-PEND-SRV no Postgres', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let companyA: Company;
  let companyB: Company;
  const documents = new PostgresFiscalDocumentRepository();
  const calculations = new PostgresTaxCalculationRepository();

  async function createCompany(cnpj: string): Promise<Company> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO PEND-SRV', 'active')",
      [companyId, tenantId, `company-pendsrv-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
       VALUES ($1, $2, true, 'Matriz SINTETICA LTDA', $3, 'America/Sao_Paulo', 'teste:pend-srv', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')
       RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  async function calculation(company: Company): Promise<string> {
    const line = { taxKind: 'icms' as const, cst: '00', baseCents: 10_000, ratePpm: 180_000, amountCents: 1_800, ruleId: 'regra-icms-sintetico', ruleVersion: 1, informative: false, withheld: false };
    const result = await database.withTenantScope(company, (tx) => calculations.insert(tx as DatabaseTransaction, {
      tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, input: { marca: 'SINTETICO', id: randomUUID() },
      factDate: '2026-12-05', knownAt: new Date('2026-12-05T12:00:00.000Z'), engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE,
      rules: [{ id: line.ruleId, version: 1 }], result: { items: [{ itemId: '1', taxes: [line] }], totals: { icms: { baseCents: 10_000, amountCents: 1_800 } } },
      totalCents: 1_800, createdBy: actor,
    }));
    return result.id;
  }

  let seq = 0;
  async function reserve(company: Company, input: { originKind?: 'manual' | 'venda'; originId?: string; owner?: string; recipientPartyId?: string | null }): Promise<FiscalDocumentRow> {
    seq += 1;
    const row = {
      id: randomUUID(), tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, providerId: 'open_notas_br',
      environment: 'simulacao', authority: 'simulador', type: 'nfe', purpose: 'normal',
      origin: { kind: input.originKind ?? 'manual', id: input.originId ?? randomUUID() }, originOwnerId: input.owner ?? actor, attempt: 1,
      reference: `PEND${String(seq).padStart(12, '0')}${randomUUID().replace(/-/gu, '').slice(0, 16)}`, replacesReference: null, replacesDocumentId: null, status: 'enviando',
      providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, accessKey: null, number: null, series: null, verificationCode: null, protocol: null,
      authorizedAt: null, processedAt: null, authorityStatusCode: null, authorityEnvironment: null, factDate: '2026-12-05',
      calculationId: await calculation(company), previewHash: 'a'.repeat(64),
      totals: { documentCents: 1_000, withheldCents: 0, expectedNetCents: 1_000 }, recipientPartyId: input.recipientPartyId ?? null,
      referencedDocumentId: null, standingApprovalId: null, rejection: null,
      recheck: { pendingSince: '2026-12-05T12:00:00.000Z', nextCheckAt: '2026-12-05T12:05:00.000Z', checkCount: 0, alertAt: null, lastCheckedAt: null },
      issueIdempotencyKeyHash: randomUUID().replace(/-/gu, '') + randomUUID().replace(/-/gu, ''), issueRequestHash: 'b'.repeat(64), rowVersion: 0,
      createdBy: actor, createdAt: '2026-12-05T12:00:00.000Z', updatedAt: '2026-12-05T12:00:00.000Z', providerConnectionRef: null,
    } as FiscalDocumentRow;
    expect(await database.withTenantScope(company, (tx) => documents.insertReservation(tx as DatabaseTransaction, row))).toBe(true);
    return row;
  }

  async function authorize(company: Company, row: FiscalDocumentRow, number: number, key: string): Promise<FiscalDocumentRow> {
    const updated = await database.withTenantScope(company, (tx) => documents.applyOutcome(tx as DatabaseTransaction, company, row.id, row.rowVersion, {
      status: 'autorizada', providerStatus: 'autorizado', providerHttpStatus: 200, providerResponse: { estado: 'autorizado' }, accessKey: key, number: String(number),
      series: '1', verificationCode: null, protocol: '135260000000001', authorizedAt: '2026-12-05T12:01:00.000Z', processedAt: '2026-12-05T12:01:00.000Z',
      authorityStatusCode: '100', authorityEnvironment: '2', rejection: null, pendingSince: null, nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null,
    }));
    expect(updated).not.toBeNull();
    return updated!;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO PEND-SRV', 'active')", [tenantId, `tenant-pendsrv-${tenantId}`]);
    companyA = await createCompany('12345678000195');
    companyB = await createCompany('98765432000198');
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      // F4-FIX-O8 (item 7): a remoção grava a intenção antes do emissor; sai antes do certificado (FK).
      const tables = ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'fiscal_certificate_removal_intents',
        'fiscal_certificate_removals', 'fiscal_certificates', 'sales_documents'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const table of ['sales_document_installments', 'sales_document_items', 'catalog_items', 'integration_connections', 'audit_trail', 'party_addresses', 'parties', 'company_establishments', 'companies']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await admin.end();
  });

  it('itens 2 e 3: missão só com emissor conectado E A1 ativo; a remoção grava certificate_remove junto e a missão volta a "a fazer"', async () => {
    const missions = new PostgresMissionsRepository(database);
    const facts = async () => (await missions.loadContext({ tenantId, companyId: companyA.companyId, businessUnitIds: [] })).facts.hasFiscalSetup;
    expect(await facts()).toBe(false);

    const store = postgresCertificateStore(database);
    const certificate = await store.transaction(companyA, (tx) => store.insertCertificate(tx, companyA, {
      id: randomUUID(), establishmentId: companyA.establishmentId, providerId: 'open_notas_br', providerCertificateRef: 'onb-SINTETICO-1', cnpj: '12345678000195',
      subject: 'SINTETICO', issuer: 'SINTETICO', serialNumber: '01', notBefore: '2026-01-01T00:00:00.000Z', notAfter: '2099-01-01T00:00:00.000Z',
      sha256Fingerprint: 'ab'.repeat(32), chainStatus: 'autoassinado', chainLength: 1, rootSubject: null, requestSha256: 'cd'.repeat(32),
      createdAt: '2026-12-10T10:00:00.000Z', createdBy: actor,
    }));
    // Só certificado, sem emissor: ainda não.
    expect(await facts()).toBe(false);
    await admin.query(`INSERT INTO public.integration_connections (id, tenant_id, company_id, provider_id, credential_envelope, status, last_tested_at)
      VALUES ($1, $2, $3, 'open_notas_br', '{}'::jsonb, 'connected', now())`, [randomUUID(), tenantId, companyA.companyId]);
    expect(await facts()).toBe(true);
    // A empresa B não herda a da A.
    expect((await missions.loadContext({ tenantId, companyId: companyB.companyId, businessUnitIds: [] })).facts.hasFiscalSetup).toBe(false);

    const service = new FiscalCertificateService({
      store,
      providers: async () => ({
        providerId: 'open_notas_br',
        uploadCertificate: async () => ({ providerCertificateRef: null, sha256Fingerprint: null }),
        removeCertificate: async () => ({ removed: true }),
      }),
      crypto: new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'integration-v1' }),
      now: () => new Date('2026-12-11T15:00:00.000Z'),
      allowSelfSigned: true,
    });
    await service.remove({ scope: companyA, actorId: actor, requestId: 'req-SINTETICO', audit: async () => undefined }, { establishmentId: companyA.establishmentId, reason: 'Troca SINTETICA.' });
    const events = await admin.query<{ operation: string; outcome: string; provider_id: string }>(
      "SELECT operation, outcome, provider_id FROM fiscal_audit_events WHERE tenant_id = $1 AND company_id = $2 AND operation = 'certificate_remove'",
      [tenantId, companyA.companyId]);
    expect(events.rows).toEqual([{ operation: 'certificate_remove', outcome: 'success', provider_id: 'open_notas_br' }]);
    const removals = await admin.query('SELECT certificate_id::text FROM fiscal_certificate_removals WHERE tenant_id = $1', [tenantId]);
    expect(removals.rows).toEqual([{ certificate_id: certificate.id }]);
    expect(await facts()).toBe(false);

    // A CHECK continua fechada para operação desconhecida.
    await expect(admin.query(`INSERT INTO fiscal_audit_events (tenant_id, company_id, actor_id, type, reference, operation, outcome, occurred_at, provider_id)
      VALUES ($1, $2, 'x', 'nfe', 'ref-SINTETICO', 'certificate_delete', 'success', now(), 'open_notas_br')`, [tenantId, companyA.companyId]))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('item 4: busca a nota v2 por número, chave (inteira e o fim) e nome do cliente; "só os seus"; empresa B não acha', async () => {
    const parties = new DrizzlePartiesRepository(database);
    const maria = await database.withTenantScope(companyA, (tx) => parties.create(tx, companyA, { kind: 'pf', roles: ['customer'], name: 'Mariazinha Conceição SINTETICA' }, actor));
    const key = accessKey('12345678000195', 4321);
    const note = await authorize(companyA, await reserve(companyA, { recipientPartyId: maria.id, owner: 'vendedora-SINTETICA' }), 4321, key);
    const search = new PostgresSearchRepository(database);
    const find = async (company: Company, term: string, ownerId?: string) => (await search.search({
      tenantId, companyId: company.companyId, term, compact: null, types: [{ type: 'fiscal_document', ...(ownerId ? { ownerId } : {}) }], perTypeLimit: 5,
    })).map((candidate) => candidate.id);
    expect(await find(companyA, '4321')).toContain(note.id);
    expect(await find(companyA, key)).toEqual([note.id]);
    expect(await find(companyA, key.slice(-8))).toEqual([note.id]);
    expect(await find(companyA, 'mariazinha')).toEqual([note.id]);
    expect(await find(companyA, 'mariazinha', 'vendedora-SINTETICA')).toEqual([note.id]);
    expect(await find(companyA, 'mariazinha', 'outra-pessoa')).toEqual([]);
    expect(await find(companyB, key)).toEqual([]);
    const [candidate] = await search.search({ tenantId, companyId: companyA.companyId, term: key, compact: null, types: [{ type: 'fiscal_document' }], perTypeLimit: 5 });
    expect(candidate!.data).toMatchObject({ number: '4321', series: '1', key, recipient: 'Mariazinha Conceição SINTETICA', documentType: 'nfe', modelVersion: 2,
      ownerId: 'vendedora-SINTETICA' });

    // Índice da 20261210001381 recriado com a nota já gravada: nenhuma linha muda e a guarda da nota imutável não dispara.
    const before = await admin.query('SELECT row_version, updated_at, search_text FROM fiscal_documents WHERE id = $1', [note.id]);
    const migration = readFileSync(new URL('../api/src/database/migration/scripts/20261210001381_f4_busca_nota_v2.sql', import.meta.url), 'utf8');
    const create = /CREATE INDEX idx_fiscal_documents_v2_proof_search[\s\S]*?;/u.exec(migration)![0];
    await admin.query('BEGIN');
    try {
      await admin.query('DROP INDEX public.idx_fiscal_documents_v2_proof_search');
      await admin.query(create);
      const after = await admin.query('SELECT row_version, updated_at, search_text FROM fiscal_documents WHERE id = $1', [note.id]);
      expect(after.rows).toEqual(before.rows);
    } finally {
      await admin.query('ROLLBACK');
    }
    const index = await admin.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_fiscal_documents_v2_proof_search'");
    expect(index.rows).toHaveLength(1);
  });

  it('item 5a: venda confirmada sem nota viva entra no sino; com nota viva sai; "só os seus" pelo dono da venda', async () => {
    const parties = new DrizzlePartiesRepository(database);
    const customer = await database.withTenantScope(companyA, (tx) => parties.create(tx, companyA, { kind: 'pf', roles: ['customer'], name: 'Cliente Sino SINTETICO' }, actor));
    const product = randomUUID();
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id)
      VALUES ($1, $2, $3, 'produto', 'Produto Sino SINTETICO', $4, 123.45, $5)`, [product, tenantId, companyA.companyId, `SKU-SINO-${product}`, actor]);
    const sale = async (number: number, owner: string, status = 'confirmada') => {
      const id = randomUUID();
      await database.withTenantScope(companyA, async (tx) => {
        await tx.execute(sql`
        INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
        VALUES (${id}::uuid, ${tenantId}, ${companyA.companyId}, 'venda', ${number}, ${status}, ${customer.id}::uuid, '2026-12-10', 123.45, 123.45, ${owner}, ${owner}, ${owner})`);
        await tx.execute(sql`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
          VALUES (${tenantId}, ${companyA.companyId}, ${id}::uuid, 1, ${product}::uuid, 'Produto', 1, 123.45, 123.45)`);
        await tx.execute(sql`INSERT INTO public.sales_document_installments (tenant_id, company_id, document_id, number, due_date, amount, method)
          VALUES (${tenantId}, ${companyA.companyId}, ${id}::uuid, 1, '2026-12-20', 123.45, 'pix')`);
      });
      return id;
    };
    const withoutNote = await sale(9001, 'vendedor-sino');
    const withNote = await sale(9002, 'dono-sino');
    await sale(9003, 'dono-sino', 'cancelada');
    await reserve(companyA, { originKind: 'venda', originId: withNote });
    const source = postgresSalesWithoutDocument(database);
    const all = await source.list(companyA, { limit: 5 });
    expect(all.items.map((item) => item.saleId)).toContain(withoutNote);
    expect(all.items.map((item) => item.saleId)).not.toContain(withNote);
    expect(all.items.find((item) => item.saleId === withoutNote)).toMatchObject({ number: '9001', totalCents: 12_345, partyName: 'Cliente Sino SINTETICO', ownerId: 'vendedor-sino' });
    expect(all.count).toBe(all.items.length);
    expect((await source.list(companyA, { limit: 5, owner: 'dono-sino' })).count).toBe(0);
    expect((await source.list(companyA, { limit: 5, owner: 'vendedor-sino' })).items.map((item) => item.saleId)).toEqual([withoutNote]);
    expect((await source.list(companyB, { limit: 5 })).count).toBe(0);
  });
});
