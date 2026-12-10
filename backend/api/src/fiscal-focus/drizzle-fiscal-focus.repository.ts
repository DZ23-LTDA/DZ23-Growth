import { and, desc, eq, isNull } from 'drizzle-orm';

import { fiscalAuditEvents, fiscalDocuments } from './fiscal-focus.schema.js';

import type { DatabaseService } from '../database/index.js';
import type {
  FiscalAuditEvent,
  FiscalDocumentListFilter,
  FiscalDocumentRecord,
  FiscalDocumentRepository,
  FiscalDocumentType,
  FiscalScope,
} from './fiscal-focus.types.js';

export class DrizzleFiscalDocumentRepository implements FiscalDocumentRepository {
  constructor(private readonly database: DatabaseService) {}

  async findById(scope: FiscalScope, id: string): Promise<FiscalDocumentRecord | null> {
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => tx.select().from(fiscalDocuments).where(and(
      eq(fiscalDocuments.tenantId, scope.tenantId),
      eq(fiscalDocuments.companyId, scope.companyId),
      eq(fiscalDocuments.id, id),
    )).limit(1));
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async findByReference(
    scope: FiscalScope,
    type: FiscalDocumentType,
    reference: string,
  ): Promise<FiscalDocumentRecord | null> {
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => tx.select().from(fiscalDocuments).where(and(
      eq(fiscalDocuments.tenantId, scope.tenantId),
      eq(fiscalDocuments.companyId, scope.companyId),
      eq(fiscalDocuments.type, type),
      eq(fiscalDocuments.reference, reference),
    )).limit(1));
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async findByIssueIdempotencyKey(
    scope: FiscalScope,
    keyHash: string,
  ): Promise<FiscalDocumentRecord | null> {
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => tx.select().from(fiscalDocuments).where(and(
      eq(fiscalDocuments.tenantId, scope.tenantId),
      eq(fiscalDocuments.companyId, scope.companyId),
      eq(fiscalDocuments.issueIdempotencyKeyHash, keyHash),
    )).limit(1));
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async list(scope: FiscalScope, limit: number, filter: FiscalDocumentListFilter = {}): Promise<FiscalDocumentRecord[]> {
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => tx.select().from(fiscalDocuments).where(and(
      eq(fiscalDocuments.tenantId, scope.tenantId),
      eq(fiscalDocuments.companyId, scope.companyId),
      filter.createdBy === undefined ? undefined : eq(fiscalDocuments.createdBy, filter.createdBy),
    )).orderBy(desc(fiscalDocuments.createdAt)).limit(limit));
    return rows.map(fromRow);
  }

  async insert(record: FiscalDocumentRecord): Promise<boolean> {
    const rows = await this.database.withTenantScope(scopeOf(record), (tx) => tx.insert(fiscalDocuments).values(toValues(record))
      .onConflictDoNothing().returning({ id: fiscalDocuments.id }));
    return rows.length === 1;
  }

  async deleteSubmittingReservation(record: FiscalDocumentRecord): Promise<void> {
    await this.database.withTenantScope(scopeOf(record), (tx) => tx.delete(fiscalDocuments).where(and(
      eq(fiscalDocuments.id, record.id),
      eq(fiscalDocuments.tenantId, record.tenantId),
      eq(fiscalDocuments.companyId, record.companyId),
      eq(fiscalDocuments.providerStatus, 'submitting'),
    )));
  }

  async claimCancellation(
    record: FiscalDocumentRecord,
    keyHash: string,
    requestHash: string,
  ): Promise<FiscalDocumentRecord | null> {
    const rows = await this.database.withTenantScope(scopeOf(record), (tx) => tx.update(fiscalDocuments).set({
      cancelIdempotencyKeyHash: keyHash,
      cancelRequestHash: requestHash,
      updatedAt: new Date(),
    }).where(and(
      eq(fiscalDocuments.tenantId, record.tenantId),
      eq(fiscalDocuments.companyId, record.companyId),
      eq(fiscalDocuments.id, record.id),
      isNull(fiscalDocuments.cancelIdempotencyKeyHash),
    )).returning());
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async update(record: FiscalDocumentRecord): Promise<FiscalDocumentRecord> {
    const rows = await this.database.withTenantScope(scopeOf(record), (tx) => tx.update(fiscalDocuments).set({
      providerStatus: record.providerStatus,
      providerHttpStatus: record.providerHttpStatus,
      providerResponse: record.providerResponse,
      updatedAt: record.updatedAt,
      cancelIdempotencyKeyHash: record.cancelIdempotencyKeyHash ?? null,
      cancelRequestHash: record.cancelRequestHash ?? null,
      cancelledAt: record.cancelledAt ?? null,
    }).where(and(
      eq(fiscalDocuments.tenantId, record.tenantId),
      eq(fiscalDocuments.companyId, record.companyId),
      eq(fiscalDocuments.id, record.id),
    )).returning());
    if (!rows[0]) throw new Error('FISCAL_DOCUMENT_WRITE_FAILED');
    return fromRow(rows[0]);
  }

  async recordAudit(event: FiscalAuditEvent): Promise<void> {
    await this.database.withTenantScope(scopeOf(event), (tx) => tx.insert(fiscalAuditEvents).values({
      tenantId: event.tenantId,
      companyId: event.companyId,
      actorId: event.actorId,
      requestId: event.requestId ?? null,
      documentId: event.documentId ?? null,
      providerId: event.providerId,
      type: event.type,
      reference: event.reference,
      operation: event.operation,
      outcome: event.outcome,
      providerHttpStatus: event.providerHttpStatus ?? null,
      errorCode: event.errorCode ?? null,
      occurredAt: event.occurredAt,
    }));
  }
}

function scopeOf(scope: FiscalScope): { tenantId: string; companyId: string } {
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

function toValues(record: FiscalDocumentRecord): typeof fiscalDocuments.$inferInsert {
  return {
    id: record.id,
    tenantId: record.tenantId,
    companyId: record.companyId,
    providerId: record.providerId,
    type: record.type,
    reference: record.reference,
    issueIdempotencyKeyHash: record.issueIdempotencyKeyHash,
    issueRequestHash: record.issueRequestHash,
    providerStatus: record.providerStatus,
    providerHttpStatus: record.providerHttpStatus,
    providerResponse: record.providerResponse,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    cancelIdempotencyKeyHash: record.cancelIdempotencyKeyHash ?? null,
    cancelRequestHash: record.cancelRequestHash ?? null,
    cancelledAt: record.cancelledAt ?? null,
  };
}

function fromRow(row: typeof fiscalDocuments.$inferSelect): FiscalDocumentRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    providerId: row.providerId as FiscalDocumentRecord['providerId'],
    type: row.type as FiscalDocumentType,
    reference: row.reference,
    issueIdempotencyKeyHash: row.issueIdempotencyKeyHash,
    issueRequestHash: row.issueRequestHash,
    providerStatus: row.providerStatus,
    providerHttpStatus: row.providerHttpStatus,
    providerResponse: row.providerResponse,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.cancelIdempotencyKeyHash ? { cancelIdempotencyKeyHash: row.cancelIdempotencyKeyHash } : {}),
    ...(row.cancelRequestHash ? { cancelRequestHash: row.cancelRequestHash } : {}),
    ...(row.cancelledAt ? { cancelledAt: row.cancelledAt } : {}),
  };
}
