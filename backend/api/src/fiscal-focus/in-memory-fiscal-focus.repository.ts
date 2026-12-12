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

  async findById(scope: FiscalScope, id: string): Promise<FiscalDocumentRecord | null> {
    return this.records.find((item) => matches(item, scope) && item.id === id) ?? null;
  }
  async list(scope: FiscalScope, limit: number, filter: FiscalDocumentListFilter = {}): Promise<FiscalDocumentRecord[]> {
    const before = filter.before;
    return this.records
      .filter((item) => matches(item, scope) && (filter.createdBy === undefined || item.createdBy === filter.createdBy)
        // FIX-O9 (item 9): notas do sistema anterior e página por (criação, id), na ordem da lista.
        && (!filter.legacyOnly || (item.modelVersion ?? 1) === 1)
        && (before === undefined || item.createdAt.getTime() < before.createdAt.getTime()
          || (item.createdAt.getTime() === before.createdAt.getTime() && item.id < before.id)))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (filter.legacyOnly ? b.id.localeCompare(a.id) : 0)).slice(0, limit);
  }
  async update(record: FiscalDocumentRecord): Promise<FiscalDocumentRecord> {
    const index = this.records.findIndex((item) => matches(item, record) && item.id === record.id);
    if (index < 0) throw new Error('FISCAL_DOCUMENT_WRITE_FAILED');
    this.records[index] = record;
    return record;
  }
  async recordAudit(event: FiscalAuditEvent): Promise<void> {
    this.auditEvents.push(event);
  }
}

function matches(left: FiscalScope, right: FiscalScope): boolean {
  return left.tenantId === right.tenantId && left.companyId === right.companyId;
}
