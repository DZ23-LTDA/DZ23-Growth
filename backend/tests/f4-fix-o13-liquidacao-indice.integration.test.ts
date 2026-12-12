import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { financialEffectEnvironments } from '../api/src/fiscal/issuance/financial-effects.js';
import { PostgresSettlementFiscalReader } from '../api/src/fiscal/settlement/settlement-link.repository.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { DocumentKind } from '../api/src/fiscal/providers/fiscal-provider.port.js';

/*
 * FIX-O13 (item 1): "notas desta venda/PDV" da conferência nota × liquidação (`PostgresSettlementFiscalReader.documentsOfSale`)
 * no Postgres real, como dz23_app (RLS). A J2 deixou a consulta certa (nota pelo vínculo nota ↔ origem OU pela origem gravada
 * na própria nota, com minúsculas), mas com `COALESCE(...) = ... OR COALESCE(...) = ...` sobre o LEFT JOIN ela varria as
 * notas da empresa. Aqui:
 *   1. o resultado é EXATAMENTE o da consulta da J2 (guardada abaixo como referência) em todos os casos: venda sem vínculo,
 *      origem gravada em maiúsculas, ciclo do contrato só pelo vínculo, prioridade do vínculo sobre a origem da nota, PDV
 *      sem e com vínculo, venda e PDV juntos, outra empresa com a mesma venda e id inválido;
 *   2. o plano (EXPLAIN com varredura sequencial desligada, para a tabela pequena do teste não esconder o índice) usa os
 *      índices de cada ramo e nenhuma varredura das notas da empresa.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };
type Input = { salesDocumentId: string | null; posSaleId: string | null };

/** A consulta da J2 (antes do FIX-O13), como referência de resultado. */
function j2Reference(scope: Scope, input: Input): SQL {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
  const sale = input.salesDocumentId && uuid.test(input.salesDocumentId) ? input.salesDocumentId.toLowerCase() : null;
  const pos = input.posSaleId && uuid.test(input.posSaleId) ? input.posSaleId.toLowerCase() : null;
  const environments = sql.join(financialEffectEnvironments().map((environment) => sql`${environment}`), sql`, `);
  return sql`SELECT d.id::text AS id, d.canonical_status AS status, d.document_cents
      FROM public.fiscal_documents AS d
      LEFT JOIN public.fiscal_document_origins AS o ON o.tenant_id = d.tenant_id AND o.company_id = d.company_id AND o.fiscal_document_id = d.id
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid
        AND (COALESCE(o.sales_document_id::text, CASE WHEN d.origin_kind = 'venda' THEN lower(d.origin_id) END) = ${sale}
          OR COALESCE(o.pos_sale_id::text, CASE WHEN d.origin_kind = 'pdv' THEN lower(d.origin_id) END) = ${pos})
        AND d.model_version = 2 AND d.purpose = 'normal' AND d.environment IN (${environments}) AND d.canonical_status IN ('autorizada', 'cancelamento_pendente', 'cancelada')
      ORDER BY d.created_at, d.id`;
}

describeWithDatabase('FIX-O13: notas da venda/PDV na conferência nota × liquidação, por índice e com o mesmo resultado', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let scope: Scope;
  let other: Scope;
  let seq = 0;
  const reader = new PostgresSettlementFiscalReader();
  const ids = {
    saleNoLink: randomUUID(), saleUpper: randomUUID(), cycleSale: randomUUID(), saleOwnOrigin: randomUUID(), saleOfLink: randomUUID(),
    posNoLink: randomUUID(), posLinked: randomUUID(), cycle: randomUUID(),
  };
  const docs: Record<string, string> = {};

  async function company(name: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [companyId, tenantId, `company-fixo13-${companyId}`, name]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:fix-o13') RETURNING id::text AS id`, [tenantId, companyId]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  async function issue(target: Scope, kind: 'venda' | 'pdv' | 'contrato_ciclo', originId: string, type: DocumentKind): Promise<string> {
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, documentType) => authorizedOutcome(documentType, ++seq);
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider), quota: fakeQuota(), clock: { now: () => new Date('2026-12-10T15:00:00.000Z') },
    });
    const { document } = await issuance.issue({ tenantId: target.tenantId, companyId: target.companyId, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined },
      { origin: { kind, id: originId }, type, establishmentId: target.establishmentId, previewHash: composer.previewHash(), idempotencyKey: `chave-fixo13-${originId}` });
    expect(document.status, JSON.stringify({ type, kind, rejection: document.rejection })).toBe('autorizada');
    return document.id;
  }

  async function link(target: Scope, documentId: string, row: { kind: 'venda' | 'pdv' | 'contrato_ciclo'; originId: string; sale: string; pos?: string }) {
    const contract = row.kind === 'contrato_ciclo' ? [randomUUID(), randomUUID()] : [null, null];
    await admin.query(`INSERT INTO fiscal_document_origins (tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, contract_id,
        contract_billing_id, pos_sale_id, total_cents, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 10000, 'teste:fix-o13')`,
    [target.tenantId, target.companyId, documentId, row.kind, row.originId, row.sale, contract[0], contract[1], row.pos ?? null]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-O13', 'active')", [tenantId, `tenant-fixo13-${tenantId}`]);
    scope = await company('Empresa SINTETICO FIX-O13');
    other = await company('Outra empresa SINTETICO FIX-O13');

    // Venda sem vínculo ainda (nota autorizada no próprio pedido): só a origem gravada na nota.
    docs.saleNoLink = await issue(scope, 'venda', ids.saleNoLink, 'nfe');
    // Origem gravada em MAIÚSCULAS na nota: a consulta acha pela venda em minúsculas.
    docs.saleUpper = await issue(scope, 'venda', ids.saleUpper.toUpperCase(), 'nfe');
    // Ciclo do contrato: só pelo vínculo (a venda gerada não é a origem da nota).
    docs.cycle = await issue(scope, 'contrato_ciclo', ids.cycle, 'nfe');
    await link(scope, docs.cycle, { kind: 'contrato_ciclo', originId: ids.cycle, sale: ids.cycleSale });
    // Prioridade do vínculo: a nota diz a venda X, o vínculo diz a venda Y → vale Y.
    docs.linkWins = await issue(scope, 'venda', ids.saleOwnOrigin, 'nfce');
    await link(scope, docs.linkWins, { kind: 'venda', originId: ids.saleOwnOrigin, sale: ids.saleOfLink });
    // PDV sem vínculo e com vínculo.
    docs.posNoLink = await issue(scope, 'pdv', ids.posNoLink, 'nfce');
    const posSaleOfLink = randomUUID();
    docs.posLinked = await issue(scope, 'pdv', ids.posLinked, 'nfe');
    await link(scope, docs.posLinked, { kind: 'pdv', originId: ids.posLinked, sale: posSaleOfLink, pos: ids.posLinked });
    // Outra empresa com a MESMA venda: nunca aparece.
    docs.otherCompany = await issue(other, 'venda', ids.saleNoLink, 'nfe');
    // Volume da empresa (outras vendas e PDV, metade com vínculo) e estatísticas: o planejador escolhe o índice pelo custo, e
    // numa tabela de 7 linhas qualquer índice de (tenant, empresa) custa o mesmo.
    for (let batch = 0; batch < 30; batch += 1) {
      await Promise.all(Array.from({ length: 10 }, async (_unused, index) => {
        const kind = (batch + index) % 2 === 0 ? 'venda' : 'pdv';
        const originId = randomUUID();
        const id = await issue(scope, kind, originId, kind === 'pdv' ? 'nfce' : 'nfe');
        if (index % 2 === 0) await link(scope, id, kind === 'pdv' ? { kind, originId, sale: randomUUID(), pos: originId } : { kind, originId, sale: originId });
      }));
    }
    await admin.query('ANALYZE public.fiscal_documents');
    await admin.query('ANALYZE public.fiscal_document_origins');
  }, 600_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const read = (target: Scope, input: Input) => database.withTenantScope(target, (tx) => reader.documentsOfSale(tx, target, input));
  const reference = (target: Scope, input: Input) => database.withTenantScope(target, async (tx) => {
    const result = await tx.execute(j2Reference(target, input));
    return (result.rows as Array<{ id: string; status: string; document_cents: string | number | null }>)
      .map((row) => ({ id: row.id, status: row.status, totalCents: Number(row.document_cents ?? 0) }));
  });

  it('devolve exatamente o que a consulta da J2 devolvia, caso a caso (tenant e empresa em todos os ramos, minúsculas, prioridade do vínculo)', async () => {
    const cases: Array<{ input: Input; expected: string[] }> = [
      { input: { salesDocumentId: ids.saleNoLink, posSaleId: null }, expected: [docs.saleNoLink!] },
      { input: { salesDocumentId: ids.saleNoLink.toUpperCase(), posSaleId: null }, expected: [docs.saleNoLink!] },
      { input: { salesDocumentId: ids.saleUpper, posSaleId: null }, expected: [docs.saleUpper!] },
      { input: { salesDocumentId: ids.cycleSale, posSaleId: null }, expected: [docs.cycle!] },
      { input: { salesDocumentId: ids.cycle, posSaleId: null }, expected: [] },
      { input: { salesDocumentId: ids.saleOwnOrigin, posSaleId: null }, expected: [] },
      { input: { salesDocumentId: ids.saleOfLink, posSaleId: null }, expected: [docs.linkWins!] },
      { input: { salesDocumentId: null, posSaleId: ids.posNoLink }, expected: [docs.posNoLink!] },
      { input: { salesDocumentId: null, posSaleId: ids.posLinked.toUpperCase() }, expected: [docs.posLinked!] },
      { input: { salesDocumentId: ids.saleNoLink, posSaleId: ids.posNoLink }, expected: [docs.saleNoLink!, docs.posNoLink!] },
      { input: { salesDocumentId: 'nao-e-uuid', posSaleId: null }, expected: [] },
      { input: { salesDocumentId: null, posSaleId: null }, expected: [] },
    ];
    for (const { input, expected } of cases) {
      const found = await read(scope, input);
      expect(found.map((row) => row.id), JSON.stringify(input)).toEqual(expected);
      const sale = input.salesDocumentId === null || input.salesDocumentId === 'nao-e-uuid' ? null : input.salesDocumentId;
      if (sale !== null || input.posSaleId !== null) expect(found, JSON.stringify(input)).toEqual(await reference(scope, input));
    }
    expect((await read(other, { salesDocumentId: ids.saleNoLink, posSaleId: null })).map((row) => row.id)).toEqual([docs.otherCompany]);
    expect(await read(other, { salesDocumentId: ids.cycleSale, posSaleId: null })).toEqual([]);
  });

  it('o plano usa os índices de cada ramo e não varre as notas da empresa (EXPLAIN, varredura sequencial desligada)', async () => {
    const plan = (input: Input) => database.withTenantScope(scope, async (tx) => {
      let captured: SQL | null = null;
      const spy = { execute: (query: SQL) => { captured = query; return tx.execute(query); } } as unknown as DatabaseTransaction;
      await reader.documentsOfSale(spy, scope, input);
      expect(captured).not.toBeNull();
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const result = await tx.execute(sql`EXPLAIN (COSTS OFF) ${captured!}`);
      return (result.rows as Array<{ 'QUERY PLAN': string }>).map((row) => row['QUERY PLAN']).join('\n');
    });
    const sale = await plan({ salesDocumentId: ids.saleNoLink, posSaleId: null });
    expect(sale).toContain('fiscal_document_origins_sale_idx');
    expect(sale).toContain('fiscal_documents_origin_ci_idx');
    const pos = await plan({ salesDocumentId: null, posSaleId: ids.posNoLink });
    expect(pos).toContain('fiscal_document_origins_pos_sale_idx');
    expect(pos).toContain('fiscal_documents_origin_ci_idx');
    for (const text of [sale, pos]) {
      expect(text).not.toMatch(/Seq Scan/u);
      // As notas da empresa só são lidas pelo id (chave primária), depois de os ramos acharem quais são.
      expect(text).not.toMatch(/Index (Only )?Scan using (idx_fiscal_documents_scope_created|fiscal_documents_v2_list_idx|idx_fiscal_documents_scope_provider)/u);
    }
    process.stdout.write(`\n--- EXPLAIN (venda) ---\n${sale}\n--- EXPLAIN (PDV) ---\n${pos}\n`);
  });
});
