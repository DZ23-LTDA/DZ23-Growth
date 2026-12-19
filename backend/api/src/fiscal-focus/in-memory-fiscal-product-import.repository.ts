import { InMemoryCatalogRepository, inMemoryCatalogBackend } from '../catalog/index.js';
import { CatalogFiscalProductImportRepository, InMemoryFiscalImportLedger } from './catalog-fiscal-product-import.repository.js';

import type { AuditEvent } from '../audit-trail/index.js';

/**
 * F2-I2: importação da NF-e recebida em memória (testes e desenvolvimento sem banco), sobre o catálogo em memória — mesmo
 * comportamento do Postgres. Expõe o catálogo e os eventos da trilha para conferência. F5-L1: sem estoque (só catálogo).
 */
export class InMemoryFiscalProductImportRepository extends CatalogFiscalProductImportRepository<unknown> {
  readonly auditEvents: AuditEvent[] = [];

  constructor(readonly catalogRepository = new InMemoryCatalogRepository()) {
    const auditEvents: AuditEvent[] = [];
    super({
      backend: inMemoryCatalogBackend(catalogRepository),
      ledger: new InMemoryFiscalImportLedger(),
      audit: async (events) => { auditEvents.push(...events); },
    });
    this.auditEvents = auditEvents;
  }
}
