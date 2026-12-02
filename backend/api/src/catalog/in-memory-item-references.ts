import type { CatalogItemReferenceSource } from './in-memory-catalog.repository.js';
import type { CatalogScope } from './catalog.types.js';

/*
 * F2-C3: adaptadores das fontes de uso do item para o catálogo em memória — as mesmas tabelas que o
 * Postgres olha (`FUTURE_ITEM_REFERENCES`): `price_list_items`, `sales_document_items` e
 * `sales_contract_items`. Tipos estruturais (sem importar os domínios), para o catálogo não depender
 * de preços, vendas e contratos.
 *
 * Diferença conhecida: vendas e contratos em memória só expõem os documentos não excluídos; no
 * Postgres o documento excluído (deleted_at) ainda guarda a linha e também conta. Na prática a venda
 * não é excluída (é cancelada) e contrato excluído é raro em teste.
 */

/** Tabelas de preço (inclusive excluídas, como no banco). */
export function pricingItemReferences(pricing: { referencesItem(scope: CatalogScope, itemId: string): boolean }): CatalogItemReferenceSource {
  return (scope, itemId) => pricing.referencesItem(scope, itemId);
}

type SalesReader = {
  list(scope: CatalogScope, query: { page: number; pageSize: number }): Promise<{ items: ReadonlyArray<{ id: string }>; total: number }>;
  get(scope: CatalogScope, id: string): Promise<{ items: ReadonlyArray<{ itemId: string }> } | null>;
};

/** Documentos de venda (orçamento, pedido, venda) de qualquer estado. */
export function salesItemReferences(sales: SalesReader): CatalogItemReferenceSource {
  return async (scope, itemId) => {
    const pageSize = 200;
    for (let page = 1; ; page += 1) {
      const result = await sales.list(scope, { page, pageSize });
      for (const summary of result.items) {
        const document = await sales.get(scope, summary.id);
        if (document?.items.some((line) => line.itemId === itemId)) return true;
      }
      if (page * pageSize >= result.total || result.items.length === 0) return false;
    }
  };
}

type ContractsReader = {
  list(scope: CatalogScope): Promise<ReadonlyArray<{ id: string }>>;
  get(scope: CatalogScope, id: string): Promise<{ items: ReadonlyArray<{ itemId: string }> } | null>;
};

/** Contratos recorrentes de qualquer estado. */
export function contractItemReferences(contracts: ContractsReader): CatalogItemReferenceSource {
  return async (scope, itemId) => {
    for (const summary of await contracts.list(scope)) {
      const contract = await contracts.get(scope, summary.id);
      if (contract?.items.some((line) => line.itemId === itemId)) return true;
    }
    return false;
  };
}
