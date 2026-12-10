import type {
  FiscalAuditEvent,
  FiscalDocumentListFilter,
  FiscalDocumentRecord,
  FiscalDocumentRepository,
  FiscalDocumentType,
  FiscalScope,
} from './fiscal-focus.types.js';

export class InMemoryFiscalDocumentRepository implements FiscalDocumentRepository {
  readonly records: FiscalDocumentRecord[] = [];
  readonly auditEvents: FiscalAuditEvent[] = [];

  async findById(scope: FiscalScope, id: string): Promise<FiscalDocumentRecord | null> {
    return this.records.find((item) => matches(item, scope) && item.id === id) ?? null;
  }
  async findByReference(
    scope: FiscalScope,
    type: FiscalDocumentType,
    reference: string,
  ): Promise<FiscalDocumentRecord | null> {
    return this.records.find(
      (item) => matches(item, scope) && item.type === type && item.reference === reference,
    ) ?? null;
  }
  async findByIssueIdempotencyKey(
    scope: FiscalScope,
    keyHash: string,
  ): Promise<FiscalDocumentRecord | null> {
    return this.records.find(
      (item) => matches(item, scope) && item.issueIdempotencyKeyHash === keyHash,
    ) ?? null;
  }
  async list(scope: FiscalScope, limit: number, filter: FiscalDocumentListFilter = {}): Promise<FiscalDocumentRecord[]> {
    return this.records
      .filter((item) => matches(item, scope) && (filter.createdBy === undefined || item.createdBy === filter.createdBy))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
  }
  async insert(record: FiscalDocumentRecord): Promise<boolean> {
    const duplicate = this.records.some((item) => matches(item, record) && (
      item.issueIdempotencyKeyHash === record.issueIdempotencyKeyHash
      || (item.type === record.type && item.reference === record.reference)
    ));
    if (duplicate) return false;
    this.records.push(record);
    return true;
  }
  async deleteSubmittingReservation(record: FiscalDocumentRecord): Promise<void> {
    const index = this.records.findIndex((item) => matches(item, record) && item.id === record.id && item.providerStatus === 'submitting');
    if (index >= 0) this.records.splice(index, 1);
  }
  async claimCancellation(
    record: FiscalDocumentRecord,
    keyHash: string,
    requestHash: string,
  ): Promise<FiscalDocumentRecord | null> {
    const index = this.records.findIndex((item) => matches(item, record) && item.id === record.id);
    if (index < 0 || this.records[index]!.cancelIdempotencyKeyHash) return null;
    const claimed = {
      ...this.records[index]!,
      cancelIdempotencyKeyHash: keyHash,
      cancelRequestHash: requestHash,
      updatedAt: new Date(),
    };
    this.records[index] = claimed;
    return claimed;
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
