import type {
  FiscalAuditEvent,
  FiscalDocumentListFilter,
  FiscalDocumentRecord,
  FiscalDocumentRepository,
  FiscalScope,
} from './fiscal-focus.types.js';

export class InMemoryFiscalDocumentRepository implements FiscalDocumentRepository {
  readonly records: FiscalDocumentRecord[] = [];
  readonly auditEvents: FiscalAuditEvent[] = [];

  /**
   * F4-L1: nota antiga já existente (de antes do corte). O caminho antigo não grava nota nova; só os testes põem aqui as
   * notas que a leitura antiga precisa achar.
   */
  seed(record: FiscalDocumentRecord): void {
    this.records.push(record);
  }

  // FIX-O16 (I-2): como no banco, só as notas do sistema anterior (`model_version` 1) existem para o caminho antigo.
  async findById(scope: FiscalScope, id: string): Promise<FiscalDocumentRecord | null> {
    return this.records.find((item) => matches(item, scope) && isLegacy(item) && item.id === id) ?? null;
  }
  async list(scope: FiscalScope, limit: number, filter: FiscalDocumentListFilter = {}): Promise<FiscalDocumentRecord[]> {
    const before = filter.before;
    return this.records
      .filter((item) => matches(item, scope) && isLegacy(item) && (filter.createdBy === undefined || item.createdBy === filter.createdBy)
        // FIX-O9 (item 9): página por (criação, id), na ordem da lista.
        && (before === undefined || item.createdAt.getTime() < before.createdAt.getTime()
          || (item.createdAt.getTime() === before.createdAt.getTime() && item.id < before.id)))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id)).slice(0, limit);
  }
  async recordAudit(event: FiscalAuditEvent): Promise<void> {
    this.auditEvents.push(event);
  }
}

function isLegacy(record: FiscalDocumentRecord): boolean {
  return (record.modelVersion ?? 1) === 1;
}

function matches(left: FiscalScope, right: FiscalScope): boolean {
  return left.tenantId === right.tenantId && left.companyId === right.companyId;
}
