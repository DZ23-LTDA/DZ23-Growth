import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { ReceivedProductImportService, postgresReceivedProductImportBackend } from '../api/src/fiscal/received/index.js';
import { validEnv } from './helpers/env.js';
import { FORNECEDOR_A, supplierKey } from './helpers/fiscal-received-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivedProductImportBackend, ReceivedProductImportContext } from '../api/src/fiscal/received/index.js';

/*
 * F4-F3 (I4, FIX-O8 item 16) no Postgres real (banco descartável, todas as migrações), como dz23_app: a importação de produtos
 * da nota recebida trava a recebida, cria os produtos no catálogo da F2 (RLS da empresa), grava o registro da chave em
 * fiscal_received_product_imports (o productImportId da recebida) e a trilha na MESMA transação; nada em estoque. O XML vem do
 * armazenamento (a leitura do objeto é a mesma da conta a pagar sugerida); aqui é servido em memória. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const auditRequest = { id: 'req-f4-f3-produtos', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

const xml = new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe>
<det nItem="1"><prod><cProd>PARAF-SINT-01</cProd><cEAN>SEM GTIN</cEAN><xProd>Parafuso SINTETICO</xProd><NCM>73181500</NCM><CFOP>5102</CFOP><uCom>UN</uCom><qCom>10.0000</qCom><vUnCom>2.50</vUnCom></prod></det>
<det nItem="2"><prod><cProd>ARRUELA-SINT</cProd><cEAN>SEM GTIN</cEAN><xProd>Arruela SINTETICA</xProd><NCM>73182200</NCM><CFOP>5102</CFOP><uCom>CX</uCom><qCom>1.0000</qCom><vUnCom>7.00</vUnCom></prod></det>
</infNFe></NFe></nfeProc>`);

describeWithDatabase('F4-F3 (I4): importar produtos da nota recebida no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let audit: AuditTrailService;
  let service: ReceivedProductImportService<DatabaseTransaction>;
  let scope: { tenantId: string; companyId: string };
  let other: { tenantId: string; companyId: string };
  let establishmentId: string;
  let seq = 60;
  const xmlOf = new Map<string, Uint8Array>();

  async function company(cnpj: string) {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-F3 produtos', 'active')",
      [companyId, tenantId, `company-f4f3p-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-f3-produtos') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { scope: { tenantId, companyId }, establishmentId: establishment.rows[0]!.id };
  }

  async function received(target = scope, establishment = establishmentId): Promise<string> {
    const id = randomUUID();
    seq += 1;
    await admin.query(`INSERT INTO fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
        issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
      VALUES ($1, $2, $3, $4, 'open_notas_br', 'simulacao', 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 3200, '2026-12-08T12:00:00Z', 'autorizada', 'completo',
        'ciencia', 'teste:f4-f3-produtos')`,
    [id, target.tenantId, target.companyId, establishment, supplierKey(seq), FORNECEDOR_A]);
    xmlOf.set(id, xml);
    return id;
  }

  const ledgerRows = (accessKey: string) => database.withTenantScope(scope, async (tx) => (await tx.execute(sql`SELECT id::text AS id, provider_id,
      result ->> 'idempotencyKey' AS key, created_by FROM public.fiscal_received_product_imports
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND access_key = ${accessKey}`)).rows);

  const ctx = (target = scope, actorId = 'comprador-SINTETICO'): ReceivedProductImportContext => ({
    ...target, actorId, requestId: 'req-f4-f3-produtos',
    audit: async (event, tx) => { await audit.recordInTransaction(auditRequest, { ...event, actorId }, tx!); },
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const backend: ReceivedProductImportBackend<DatabaseTransaction> = postgresReceivedProductImportBackend(database);
    // O objeto do XML vem do armazenamento (mesma leitura da conta a pagar sugerida); aqui, servido em memória.
    service = new ReceivedProductImportService({ backend: { ...backend, xml: { read: async (_tx, _scope, id) => xmlOf.get(id) ?? null } } });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-F3 produtos', 'active')", [tenantId, `tenant-f4f3p-${tenantId}`]);
    const a = await company('12345678000195');
    scope = a.scope;
    establishmentId = a.establishmentId;
    other = (await company('11222333000181')).scope;
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('cria e vincula os produtos, grava o registro da chave e a trilha na transação; sem estoque; repetir devolve o mesmo', async () => {
    const existing = randomUUID();
    await admin.query(`INSERT INTO catalog_items (id, tenant_id, company_id, type, format, name, sku, unit, sale_price, cost_price, active, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'produto', 'simples', 'Arruela da casa', 'arruela-sint', 'UN', 9.90, 4.00, true, 'dono', 'dono', 'dono')`, [existing, scope.tenantId, scope.companyId]);
    const id = await received();
    const preview = await service.previewProductImport(ctx(), id);
    expect(preview.items.map((item) => item.suggestion.action)).toEqual(['criar', 'vincular']);
    const body = { previewHash: preview.previewHash, idempotencyKey: `importar-f4f3-${id}` };
    const result = await service.confirmProductImport(ctx(), id, body);
    expect(result).toMatchObject({ replayed: false, created: 1, linked: 1 });
    expect(result.items[1]).toMatchObject({ action: 'vincular', productId: existing });

    // O registro da chave só é visível no escopo da empresa (RLS forçada, política do dz23_app).
    const ledger = await ledgerRows(preview.accessKey);
    expect(ledger).toEqual([{ id: result.productImportId, provider_id: 'xml_recebido', key: body.idempotencyKey, created_by: 'comprador-SINTETICO' }]);
    const created = await admin.query('SELECT sku, name, unit, sale_price::text AS sale, cost_price::text AS cost FROM catalog_items WHERE id = $1', [result.items[0]!.productId]);
    expect(created.rows).toEqual([{ sku: 'PARAF-SINT-01', name: 'Parafuso SINTETICO', unit: 'UN', sale: '2.50', cost: '2.50' }]);
    const kept = await admin.query('SELECT cost_price::text AS cost FROM catalog_items WHERE id = $1', [existing]);
    expect(kept.rows).toEqual([{ cost: '4.00' }]);
    const stock = await admin.query('SELECT count(*)::int AS total FROM inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
    expect(stock.rows).toEqual([{ total: 0 }]);
    // Mesma transação (mesmo instante): a ordem entre os dois não importa.
    const actions = await admin.query('SELECT action FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 ORDER BY action', [scope.tenantId, scope.companyId]);
    expect(actions.rows.map((row: { action: string }) => row.action)).toEqual(['catalog.item.create', 'fiscal_received.products.import']);

    expect(await service.confirmProductImport(ctx(), id, body)).toEqual({ ...result, replayed: true });
    await expect(service.confirmProductImport(ctx(), id, { ...body, idempotencyKey: `importar-f4f3-outra-${id}` }))
      .rejects.toMatchObject({ code: 'FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED' });
    expect((await service.previewProductImport(ctx(), id)).productImportId).toBe(result.productImportId);
  });

  it('trilha que falha desfaz o produto criado e o registro da chave', async () => {
    const id = await received();
    const preview = await service.previewProductImport(ctx(), id);
    const failing: ReceivedProductImportContext = { ...ctx(), audit: async () => { throw new Error('trilha SINTETICA fora do ar'); } };
    await expect(service.confirmProductImport(failing, id, { previewHash: preview.previewHash, idempotencyKey: `importar-f4f3-falha-${id}` }))
      .rejects.toThrow('trilha SINTETICA fora do ar');
    expect(await ledgerRows(preview.accessKey)).toEqual([]);
  });

  it('outra empresa não vê a recebida (RLS): 404', async () => {
    const id = await received();
    await expect(service.previewProductImport(ctx(other), id)).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_NOT_FOUND', statusCode: 404 });
  });
});
