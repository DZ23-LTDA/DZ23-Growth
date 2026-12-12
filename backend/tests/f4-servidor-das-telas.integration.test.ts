import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresFiscalDeliveryRepository } from '../api/src/fiscal/delivery/delivery.repository.js';
import { PostgresFiscalDocumentRepository } from '../api/src/fiscal/issuance/fiscal-document.repository.js';
import { PostgresFiscalReceivedRepository } from '../api/src/fiscal/received/received.repository.js';
import { PostgresCalculationRuleSources } from '../api/src/fiscal/tax-engine/calculation-view.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FiscalDocumentRow, FiscalDocumentType, FiscalOriginKind } from '../api/src/fiscal/issuance/index.js';
import type { ReceivedRow } from '../api/src/fiscal/received/index.js';

/*
 * F4-SRV-TELAS no Postgres real (banco descartável dz23_f4_srvtelas, migrações até a 20261210001250), como dz23_app com RLS:
 *   - lista: valores por grupo (bigint → centavos), vários modelos, busca pelo NOME do cliente (nunca anonimizado, nunca o
 *     CPF), IBS/CBS do snapshot por nota e no período; a empresa B não vê nada da A;
 *   - uma nota viva por GRUPO de itens da venda (índice único): NFS-e Nacional com a NFS-e municipal viva não entra; a NF-e
 *     (outro grupo) entra;
 *   - recebidas: IBS/CBS lido uma vez só (gatilho), só com XML guardado (regra), soma por fornecedor; B não soma as da A;
 *   - as consultas novas da fonte das regras e da seleção de arquivos rodam no banco. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Company = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-SRV-TELAS: servidor das telas no Postgres', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Company;
  let companyB: Company;
  const documents = new PostgresFiscalDocumentRepository();
  const calculations = new PostgresTaxCalculationRepository();
  const received = new PostgresFiscalReceivedRepository();
  const actor = 'pessoa-sintetica-srv-telas';

  async function createCompany(cnpj: string): Promise<Company> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO SRV-TELAS', 'active')",
      [companyId, tenantId, `company-srvtelas-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
       VALUES ($1, $2, true, 'Matriz SINTETICA LTDA', $3, 'America/Sao_Paulo', 'teste:srv-telas', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')
       RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  async function calculation(company: Company, cents: { cbs: number; ibs: number } | null, zeroReformTotals = false): Promise<string> {
    const lines = cents ? [
      { taxKind: 'cbs' as const, cst: '000', baseCents: 10_000, ratePpm: 9_000, amountCents: cents.cbs, ruleId: 'regra-cbs-sintetico', ruleVersion: 1, informative: true, withheld: false },
      { taxKind: 'ibs_uf' as const, cst: '000', baseCents: 10_000, ratePpm: 1_000, amountCents: cents.ibs, ruleId: 'regra-ibs-sintetico', ruleVersion: 1, informative: true, withheld: false },
    ] : [{ taxKind: 'icms' as const, cst: '00', baseCents: 10_000, ratePpm: 180_000, amountCents: 1_800, ruleId: 'regra-icms-sintetico', ruleVersion: 1, informative: false, withheld: false }];
    const rules = lines.map((line) => ({ id: line.ruleId, version: 1 }));
    const totals: Record<string, { baseCents: number; amountCents: number }> = Object.fromEntries(lines.map((line) => [line.taxKind, { baseCents: line.baseCents, amountCents: line.amountCents }]));
    // FIX-CODEX-O6 (C12): como o motor, totais de CBS/IBS zerados mesmo sem linha desses tributos nos itens.
    if (zeroReformTotals) for (const kind of ['cbs', 'ibs_uf', 'ibs_mun']) totals[kind] = { baseCents: 0, amountCents: 0 };
    const result = await database.withTenantScope(company, (tx) => calculations.insert(tx as DatabaseTransaction, {
      tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, input: { marca: 'SINTETICO', id: randomUUID() },
      factDate: '2026-12-05', knownAt: new Date('2026-12-05T12:00:00.000Z'), engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE, rules,
      result: { items: [{ itemId: '1', taxes: lines }], totals }, totalCents: lines.reduce((sum, line) => sum + line.amountCents, 0), createdBy: actor,
    }));
    return result.id;
  }

  let seq = 0;
  async function reserve(company: Company, input: { type?: FiscalDocumentType; originKind?: FiscalOriginKind; originId?: string; cents?: number;
    reform?: { cbs: number; ibs: number } | null; recipientPartyId?: string | null; owner?: string; environment?: 'simulacao' | 'homologacao' | 'producao';
    zeroReformTotals?: boolean }): Promise<{ row: FiscalDocumentRow; inserted: boolean }> {
    seq += 1;
    const n = String(seq).padStart(12, '0');
    const row = {
      id: randomUUID(), tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, providerId: 'open_notas_br',
      environment: input.environment ?? 'simulacao', authority: (input.environment ?? 'simulacao') === 'simulacao' ? 'simulador' : 'sefaz', type: input.type ?? 'nfe', purpose: 'normal',
      origin: { kind: input.originKind ?? 'manual', id: input.originId ?? randomUUID() }, originOwnerId: input.owner ?? actor, attempt: 1,
      reference: `SRVT${n}${randomUUID().replace(/-/gu, '').slice(0, 16)}`, replacesReference: null, replacesDocumentId: null, status: 'enviando',
      providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, accessKey: null, number: null, series: null, verificationCode: null, protocol: null,
      authorizedAt: null, processedAt: null, authorityStatusCode: null, authorityEnvironment: null, factDate: '2026-12-05',
      calculationId: await calculation(company, input.reform === undefined ? null : input.reform, input.zeroReformTotals ?? false), previewHash: 'a'.repeat(64),
      totals: { documentCents: input.cents ?? 1_000, withheldCents: 0, expectedNetCents: input.cents ?? 1_000 }, recipientPartyId: input.recipientPartyId ?? null,
      referencedDocumentId: null, standingApprovalId: null, rejection: null,
      recheck: { pendingSince: '2026-12-05T12:00:00.000Z', nextCheckAt: '2026-12-05T12:05:00.000Z', checkCount: 0, alertAt: null, lastCheckedAt: null },
      issueIdempotencyKeyHash: randomUUID().replace(/-/gu, '') + randomUUID().replace(/-/gu, ''), issueRequestHash: 'b'.repeat(64), rowVersion: 0,
      createdBy: actor, createdAt: '2026-12-05T12:00:00.000Z', updatedAt: '2026-12-05T12:00:00.000Z', providerConnectionRef: null,
    } as FiscalDocumentRow;
    const inserted = await database.withTenantScope(company, (tx) => documents.insertReservation(tx as DatabaseTransaction, row));
    return { row, inserted };
  }

  const list = (company: Company, query: Parameters<PostgresFiscalDocumentRepository['list']>[2], owner?: string) =>
    database.withTenantScope(company, (tx) => documents.list(tx as DatabaseTransaction, company, query, owner));

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO SRV-TELAS', 'active')", [tenantId, `tenant-srvtelas-${tenantId}`]);
    companyA = await createCompany('12345678000195');
    companyB = await createCompany('98765432000198');
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      const tables = ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'fiscal_received_documents'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const table of ['party_addresses', 'parties', 'company_establishments', 'companies']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('lista: valores por grupo, vários modelos, IBS/CBS do snapshot e busca pelo nome do cliente — e a empresa B não vê a A', async () => {
    const parties = new DrizzlePartiesRepository(database);
    const maria = await database.withTenantScope(companyA, (tx) => parties.create(tx, companyA, {
      kind: 'pf', roles: ['customer'], name: 'Maria Conceição SINTETICA', document: { kind: 'cpf', value: '52998224725' },
    }, actor));
    const anon = await database.withTenantScope(companyA, (tx) => parties.create(tx, companyA, { kind: 'pf', roles: ['customer'], name: 'Maria Anonimizada SINTETICA' }, actor));
    await admin.query('UPDATE parties SET anonymized_at = now() WHERE tenant_id = $1 AND id = $2', [tenantId, anon.id]);

    const first = await reserve(companyA, { type: 'nfse', cents: 12_345, reform: { cbs: 90, ibs: 10 }, recipientPartyId: maria.id });
    const second = await reserve(companyA, { type: 'nfse_nacional', cents: 655, reform: { cbs: 180, ibs: 20 } });
    await reserve(companyA, { type: 'nfe', cents: 1_000, recipientPartyId: anon.id, owner: 'outra-pessoa-sintetica' });
    expect([first.inserted, second.inserted]).toEqual([true, true]);

    const services = await list(companyA, { types: ['nfse', 'nfse_nacional'] });
    expect(services.rows.map((row) => row.type).sort()).toEqual(['nfse', 'nfse_nacional']);
    expect(services.counters.amountsCents).toEqual({ pendentes: 13_000, autorizadas: 0, canceladas: 0, rejeitadas: 0, total: 13_000 });
    expect(services.counters.reformTaxesCents).toEqual({ ibsCents: 30, cbsCents: 270 });
    const byId = new Map(services.rows.map((row) => [row.id, row.reformTaxes]));
    expect(byId.get(first.row.id)).toEqual({ ibsCents: 10, cbsCents: 90 });

    const all = await list(companyA, {});
    expect(all.counters.amountsCents.total).toBe(14_000);
    expect(all.rows.find((row) => row.type === 'nfe')?.reformTaxes).toBeNull();
    expect((await list(companyA, {}, actor)).counters.amountsCents.total).toBe(13_000);

    expect((await list(companyA, { search: 'maria conceicao' })).rows.map((row) => row.id)).toEqual([first.row.id]);
    expect((await list(companyA, { search: 'Anonimizada' })).total).toBe(0);
    expect((await list(companyA, { search: '52998224725' })).total).toBe(0);
    expect((await list(companyA, { search: '%' })).total).toBe(0);

    const fromB = await list(companyB, { search: 'maria' });
    expect(fromB.total).toBe(0);
    expect((await list(companyB, {})).counters.amountsCents.total).toBe(0);
  });

  it('uma nota viva por grupo de itens da venda: NFS-e Nacional com a NFS-e viva não entra; a NF-e dos produtos entra', async () => {
    const sale = randomUUID();
    expect((await reserve(companyA, { type: 'nfse', originKind: 'venda', originId: sale })).inserted).toBe(true);
    expect((await reserve(companyA, { type: 'nfse_nacional', originKind: 'venda', originId: sale })).inserted).toBe(false);
    expect((await reserve(companyA, { type: 'nfe', originKind: 'venda', originId: sale })).inserted).toBe(true);
    expect((await reserve(companyA, { type: 'nfce', originKind: 'venda', originId: sale })).inserted).toBe(false);
    // Outra empresa, mesma origem textual: nada a ver.
    expect((await reserve(companyB, { type: 'nfse_nacional', originKind: 'venda', originId: sale })).inserted).toBe(true);
  });

  it('FIX-CODEX-O6 C12 + D2: destaque só com linha de IBS/CBS; contadores de UM ambiente só (pedido ou o mais real)', async () => {
    const company = await createCompany('55666777000181');
    const icmsOnly = await reserve(company, { type: 'nfe', cents: 1_000, zeroReformTotals: true });
    const zeroLine = await reserve(company, { type: 'nfe', cents: 2_000, reform: { cbs: 0, ibs: 0 } });
    const production = await reserve(company, { type: 'nfe', cents: 5_000, reform: { cbs: 90, ibs: 10 }, environment: 'producao' });
    await reserve(company, { type: 'nfe', cents: 70_000, reform: { cbs: 700, ibs: 70 }, environment: 'homologacao' });
    expect([icmsOnly.inserted, zeroLine.inserted, production.inserted]).toEqual([true, true, true]);

    const all = await list(company, {});
    expect(all.total).toBe(4);
    const byId = new Map(all.rows.map((row) => [row.id, row.reformTaxes]));
    expect(byId.get(icmsOnly.row.id)).toBeNull();
    expect(byId.get(zeroLine.row.id)).toEqual({ ibsCents: 0, cbsCents: 0 });
    expect(byId.get(production.row.id)).toEqual({ ibsCents: 10, cbsCents: 90 });
    expect(all.counters.environment).toBe('producao');
    expect(all.counters.otherEnvironments).toEqual(['homologacao', 'simulacao']);
    expect(all.counters.pendentes).toBe(1);
    expect(all.counters.amountsCents.total).toBe(5_000);
    expect(all.counters.reformTaxesCents).toEqual({ ibsCents: 10, cbsCents: 90 });

    const simulation = await list(company, { environment: 'simulacao' });
    expect(simulation.rows.map((row) => row.id).sort()).toEqual([icmsOnly.row.id, zeroLine.row.id].sort());
    expect(simulation.total).toBe(2);
    expect(simulation.counters.environment).toBe('simulacao');
    expect(simulation.counters.amountsCents.total).toBe(3_000);
    expect(simulation.counters.reformTaxesCents).toEqual({ ibsCents: 0, cbsCents: 0 });
    expect(simulation.counters.otherEnvironments).toEqual(['producao', 'homologacao']);

    const none = await list(company, { from: '2027-01-01' });
    expect(none.counters).toMatchObject({ environment: null, otherEnvironments: [], amountsCents: { total: 0 } });
  });

  it('FIX-CODEX-O6 D1: soma por fornecedor de UM ambiente só (pedido ou o mais real), com o ambiente na resposta', async () => {
    const company = await createCompany('33444555000181');
    const at = '2026-12-08T12:00:00.000Z';
    const keys = { sim: '35261211222333000181550010000000031000000031', prod: '35261211222333000181550010000000041000000041' };
    const rows: Array<[keyof typeof keys, 'simulacao' | 'producao', number, { ibsCents: number; cbsCents: number }]> = [
      ['sim', 'simulacao', 900_000, { ibsCents: 900, cbsCents: 9_000 }], ['prod', 'producao', 5_000, { ibsCents: 5, cbsCents: 50 }],
    ];
    for (const [key, environment, totalCents, taxes] of rows) {
      const item: ReceivedRow = {
        id: randomUUID(), tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, providerId: 'open_notas_br',
        environment, model: 'nfe', accessKey: keys[key], nsu: null, issuerCnpj: '11222333000181', issuerName: 'Fornecedor SINTETICO', recipientCnpj: null,
        totalCents, issuedAt: at, providerStatus: 'autorizada', payloadKind: 'completo', manifestationStatus: 'sem_manifestacao', manifestationDeadline: null,
        xmlDownloaded: false, payableDocumentId: null, productImportId: null, firstSeenAt: at, lastSeenAt: at, createdBy: actor,
      };
      await database.withTenantScope(company, async (tx) => {
        await received.upsert(tx as DatabaseTransaction, item);
        await received.markXmlDownloaded(tx as DatabaseTransaction, company, item.id, at);
        await received.recordReformTaxes(tx as DatabaseTransaction, company, item.id, taxes, at);
      });
    }
    const totals = (query: Parameters<PostgresFiscalReceivedRepository['supplierTotals']>[2]) =>
      database.withTenantScope(company, (tx) => received.supplierTotals(tx as DatabaseTransaction, company, query));

    const chosen = await totals({ from: '2026-12-01', to: '2026-12-31' });
    expect(chosen.environment).toBe('producao');
    expect(chosen.otherEnvironments).toEqual(['simulacao']);
    expect(chosen.totals).toEqual({ documents: 1, totalCents: 5_000, ibsCents: 5, cbsCents: 50, unreadDocuments: 0 });
    const simulation = await totals({ environment: 'simulacao' });
    expect(simulation.environment).toBe('simulacao');
    expect(simulation.otherEnvironments).toEqual(['producao']);
    expect(simulation.totals).toEqual({ documents: 1, totalCents: 900_000, ibsCents: 900, cbsCents: 9_000, unreadDocuments: 0 });
    const none = await totals({ from: '2026-11-01', to: '2026-11-30' });
    expect(none).toMatchObject({ environment: null, otherEnvironments: [], items: [] });
  });

  it('recebidas: IBS/CBS só com XML guardado, lido uma vez (o banco recusa trocar), soma por fornecedor isolada por empresa', async () => {
    const at = '2026-12-08T12:00:00.000Z';
    const row = (company: Company, accessKey: string, totalCents: number): ReceivedRow => ({
      id: randomUUID(), tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, providerId: 'open_notas_br',
      environment: 'simulacao', model: 'nfe', accessKey, nsu: null, issuerCnpj: '11222333000181', issuerName: 'Fornecedor SINTETICO', recipientCnpj: null,
      totalCents, issuedAt: at, providerStatus: 'autorizada', payloadKind: 'completo', manifestationStatus: 'sem_manifestacao', manifestationDeadline: null,
      xmlDownloaded: false, payableDocumentId: null, productImportId: null, firstSeenAt: at, lastSeenAt: at, createdBy: actor,
    });
    const keyA = '35261211222333000181550010000000011000000011';
    const keyB = '35261211222333000181550010000000021000000021';
    const inA = row(companyA, keyA, 10_000);
    const inB = row(companyB, keyB, 50_000);
    await database.withTenantScope(companyA, (tx) => received.upsert(tx as DatabaseTransaction, inA));
    await database.withTenantScope(companyB, (tx) => received.upsert(tx as DatabaseTransaction, inB));

    // Sem XML guardado o IBS/CBS não é gravado (regra do banco).
    await expect(database.withTenantScope(companyA, (tx) => received.recordReformTaxes(tx as DatabaseTransaction, companyA, inA.id, { ibsCents: 10, cbsCents: 90 }, at)))
      .rejects.toMatchObject({ cause: expect.objectContaining({ constraint: 'fiscal_received_documents_reform_check' }) });

    for (const [company, item, taxes] of [[companyA, inA, { ibsCents: 10, cbsCents: 90 }], [companyB, inB, { ibsCents: 500, cbsCents: 900 }]] as const) {
      await database.withTenantScope(company, async (tx) => {
        await received.markXmlDownloaded(tx as DatabaseTransaction, company, item.id, at);
        await received.recordReformTaxes(tx as DatabaseTransaction, company, item.id, taxes, at);
        // Repetir não muda (lido uma vez).
        await received.recordReformTaxes(tx as DatabaseTransaction, company, item.id, { ibsCents: 1, cbsCents: 1 }, at);
      });
    }
    const stored = await database.withTenantScope(companyA, (tx) => received.findById(tx as DatabaseTransaction, companyA, inA.id));
    expect(stored?.reformRead).toEqual({ ibsCents: 10, cbsCents: 90 });

    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [companyA.tenantId, companyA.companyId]);
      const refused = await app.query('UPDATE fiscal_received_documents SET reform_cbs_cents = 1 WHERE id = $1', [inA.id]).then(() => null, (error: Error) => error.message);
      expect(refused).toBe('FISCAL_RECEIVED_REFORM_IMMUTABLE');
    } finally {
      await app.query('ROLLBACK');
    }

    const totals = await database.withTenantScope(companyA, (tx) => received.supplierTotals(tx as DatabaseTransaction, companyA, { from: '2026-12-01', to: '2026-12-31' }));
    expect(totals.items).toEqual([{ issuerCnpj: '11222333000181', issuerName: 'Fornecedor SINTETICO', documents: 1, totalCents: 10_000, ibsCents: 10, cbsCents: 90, unreadDocuments: 0 }]);
    expect(totals.totals).toEqual({ documents: 1, totalCents: 10_000, ibsCents: 10, cbsCents: 90, unreadDocuments: 0 });
    const page = await database.withTenantScope(companyA, (tx) => received.list(tx as DatabaseTransaction, companyA, { hasXml: true }, at));
    expect(page.items.map((item) => [item.accessKey, item.reformTaxes])).toEqual([[keyA, { status: 'lido', ibsCents: 10, cbsCents: 90 }]]);
  });

  it('consultas novas rodam no banco: fonte das regras do snapshot e seleção de arquivos (com "só os seus")', async () => {
    const sources = await database.withTenantScope(companyA, (tx) => new PostgresCalculationRuleSources().sources(tx as DatabaseTransaction, companyA,
      [{ id: 'regra-inexistente-sintetica', version: 1 }, { id: randomUUID(), version: 2 }]));
    expect(sources.size).toBe(0);
    const doc = await reserve(companyA, { type: 'nfe', owner: 'dono-da-selecao-sintetico' });
    const deliveries = new PostgresFiscalDeliveryRepository();
    const mine = await database.withTenantScope(companyA, (tx) => deliveries.selection(tx as DatabaseTransaction, companyA, { documentIds: [doc.row.id], owner: 'dono-da-selecao-sintetico' }));
    expect(mine.documents.map((item) => item.id)).toEqual([doc.row.id]);
    expect(mine.files).toEqual([]);
    const someoneElse = await database.withTenantScope(companyA, (tx) => deliveries.selection(tx as DatabaseTransaction, companyA, { documentIds: [doc.row.id], owner: 'outra' }));
    expect(someoneElse.documents).toEqual([]);
    const fromB = await database.withTenantScope(companyB, (tx) => deliveries.selection(tx as DatabaseTransaction, companyB, { documentIds: [doc.row.id] }));
    expect(fromB.documents).toEqual([]);
  });
});
