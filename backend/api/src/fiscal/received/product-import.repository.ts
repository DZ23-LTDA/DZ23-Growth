import { sql } from 'drizzle-orm';

import { DrizzleCatalogRepository } from '../../catalog/catalog.repository.js';
import { InMemoryCatalogRepository } from '../../catalog/in-memory-catalog.repository.js';
import { RECEIVED_PRODUCT_IMPORT_PROVIDER } from './product-import.service.js';

import type { InMemoryCatalogTransaction } from '../../catalog/in-memory-catalog.repository.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { ReceivedPayableStorage } from './payable-suggestion.repository.js';
import type { ProductImportLedgerRow, ProductImportReceived, ProductImportScope, ReceivedProductImportBackend } from './product-import.service.js';

/**
 * F4-F3 (I4 "Importar produtos"): dados da importação de produtos da nota recebida.
 *   public.fiscal_received_documents (F1)       — a nota recebida, travada (FOR UPDATE) ao confirmar (duas confirmações seguidas).
 *   public.fiscal_document_files (G1)           — o objeto do XML completo guardado (`xml_recebido`), lido do armazenamento.
 *   public.catalog_items (F2)                   — produtos: leitura pela sugestão; criação pelo repositório do catálogo na transação.
 *   public.fiscal_received_product_imports      — registro da chave (UNIQUE tenant, empresa, chave): o `productImportId` da recebida.
 * Nada de estoque (`inventory_*`): a entrada por XML com estoque e custo é da F5.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type ReceivedDb = { id: string; model: ProductImportReceived['model']; access_key: string; provider_status: string; manifestation_status: string; environment: string };

export function postgresReceivedProductImportBackend(database: DatabaseService, storage?: ReceivedPayableStorage): ReceivedProductImportBackend<DatabaseTransaction> {
  return {
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    received: {
      async find(tx, scope, id, options = {}) {
        if (!UUID.test(id)) return null;
        const result = await tx.execute(sql`SELECT r.id::text AS id, r.model, r.access_key, r.provider_status, r.manifestation_status, r.environment
          FROM public.fiscal_received_documents AS r
          WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.id = ${id}::uuid
          ${options.lock ? sql`FOR UPDATE OF r` : sql``}`);
        const row = result.rows[0] as ReceivedDb | undefined;
        return row ? {
          id: row.id, model: row.model, accessKey: row.access_key, providerStatus: row.provider_status, manifestationStatus: row.manifestation_status, environment: row.environment,
        } : null;
      },
    },
    xml: {
      async read(scope, receivedId) {
        if (!storage || !UUID.test(receivedId)) return null;
        const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT f.object_key FROM public.fiscal_document_files AS f
          WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid AND f.received_id = ${receivedId}::uuid AND f.kind = 'xml_recebido'
          ORDER BY f.created_at DESC LIMIT 1`));
        const key = (result.rows[0] as { object_key?: string } | undefined)?.object_key;
        if (!key) return null;
        return (await storage.getObject(key)).body;
      },
    },
    catalog: new DrizzleCatalogRepository(database),
    imports: {
      async find(tx, scope, accessKey) {
        const result = await tx.execute(sql`SELECT p.id::text AS id, p.result FROM public.fiscal_received_product_imports AS p
          WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.access_key = ${accessKey} LIMIT 1`);
        const row = result.rows[0] as { id: string; result: Record<string, unknown> } | undefined;
        return row ? { id: row.id, result: row.result } : null;
      },
      async save(tx, scope, row) {
        await tx.execute(sql`INSERT INTO public.fiscal_received_product_imports (id, tenant_id, company_id, access_key, provider_id, result, created_by, created_at)
          VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.accessKey}, ${RECEIVED_PRODUCT_IMPORT_PROVIDER}, ${JSON.stringify(row.result)}::jsonb,
            ${row.actorId}, pg_catalog.now())`);
      },
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste)
 * ---------------------------------------------------------------------------------------------- */

export type InMemoryReceivedProductImportBackend = ReceivedProductImportBackend<InMemoryCatalogTransaction> & {
  memory: {
    catalog: InMemoryCatalogRepository;
    addReceived(scope: ProductImportScope, row: ProductImportReceived): void;
    addXml(scope: ProductImportScope, receivedId: string, body: Uint8Array): void;
    imports(scope: ProductImportScope): ProductImportLedgerRow[];
  };
};

export function inMemoryReceivedProductImportBackend(options: { catalog?: InMemoryCatalogRepository } = {}): InMemoryReceivedProductImportBackend {
  const catalog = options.catalog ?? new InMemoryCatalogRepository();
  const received = new Map<string, ProductImportReceived>();
  const xmls = new Map<string, Uint8Array>();
  const imports = new Map<string, ProductImportLedgerRow>();
  const key = (scope: ProductImportScope, id: string) => `${scope.tenantId}\u0000${scope.companyId}\u0000${id.toLowerCase()}`;
  return {
    transaction: (_scope, work) => catalog.transaction(work),
    auditTransaction: () => undefined,
    received: {
      find: async (_tx, scope, id) => {
        const row = received.get(key(scope, id));
        return row ? { ...row } : null;
      },
    },
    xml: { read: async (scope, receivedId) => xmls.get(key(scope, receivedId)) ?? null },
    catalog,
    imports: {
      find: async (_tx, scope, accessKey) => {
        const row = imports.get(key(scope, accessKey));
        return row ? structuredClone(row) : null;
      },
      save: async (_tx, scope, row) => {
        if (imports.has(key(scope, row.accessKey))) throw Object.assign(new Error('FISCAL_IMPORT_DUPLICATE'), { code: '23505' });
        imports.set(key(scope, row.accessKey), structuredClone({ id: row.id, result: row.result }));
      },
    },
    memory: {
      catalog,
      addReceived: (scope, row) => { received.set(key(scope, row.id), { ...row, id: row.id.toLowerCase() }); },
      addXml: (scope, receivedId, body) => { xmls.set(key(scope, receivedId), body); },
      imports: (scope) => [...imports.entries()].filter(([entryKey]) => entryKey.startsWith(`${scope.tenantId}\u0000${scope.companyId}\u0000`)).map(([, row]) => structuredClone(row)),
    },
  };
}
