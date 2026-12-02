import { InMemoryCatalogRepository, inMemoryCatalogBackend } from '../catalog/index.js';
import { CatalogFiscalProductImportRepository, InMemoryFiscalImportLedger } from './catalog-fiscal-product-import.repository.js';

import type { AuditEvent } from '../audit-trail/index.js';

export type InMemoryFiscalStockEntry = { tenantId: string; companyId: string; accessKey: string; productId: string; quantity: number; businessUnitId?: string };

/**
 * F2-I2: importação da NF-e recebida em memória (testes e desenvolvimento sem banco), sobre o
 * catálogo em memória — mesmo comportamento do Postgres. Expõe o catálogo, as entradas de estoque e
 * os eventos da trilha para conferência.
 */
export class InMemoryFiscalProductImportRepository extends CatalogFiscalProductImportRepository<unknown> {
  readonly stockEntries: InMemoryFiscalStockEntry[] = [];
  readonly auditEvents: AuditEvent[] = [];

  constructor(readonly catalogRepository = new InMemoryCatalogRepository()) {
    const stockEntries: InMemoryFiscalStockEntry[] = [];
    const auditEvents: AuditEvent[] = [];
    super({
      backend: inMemoryCatalogBackend(catalogRepository),
      ledger: new InMemoryFiscalImportLedger(),
      audit: async (events) => { auditEvents.push(...events); },
      stock: {
        async record(_tx, context, entry) {
          stockEntries.push({ tenantId: context.tenantId, companyId: context.companyId, ...entry });
        },
      },
    });
    this.stockEntries = stockEntries;
    this.auditEvents = auditEvents;
  }

  /** Quantidade que entrou por nota para o item na empresa (soma das entradas). */
  stockOf(scope: { tenantId: string; companyId: string }, productId: string): number {
    return this.stockEntries
      .filter((entry) => entry.tenantId === scope.tenantId && entry.companyId === scope.companyId && entry.productId === productId)
      .reduce((total, entry) => total + entry.quantity, 0);
  }
}
