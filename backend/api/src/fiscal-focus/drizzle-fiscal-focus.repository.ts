import { and, desc, eq, lt, or, sql } from 'drizzle-orm';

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

  async list(scope: FiscalScope, limit: number, filter: FiscalDocumentListFilter = {}): Promise<FiscalDocumentRecord[]> {
    const before = filter.before;
    const rows = await this.database.withTenantScope(scopeOf(scope), (tx) => tx.select().from(fiscalDocuments).where(and(
      eq(fiscalDocuments.tenantId, scope.tenantId),
      eq(fiscalDocuments.companyId, scope.companyId),
      filter.createdBy === undefined ? undefined : eq(fiscalDocuments.createdBy, filter.createdBy),
      // FIX-O9 (item 9): notas do sistema anterior (a coluna é da F4; o esquema antigo não a mapeia) e página por (criação, id).
      filter.legacyOnly ? sql`${fiscalDocuments}.model_version = 1` : undefined,
      before === undefined ? undefined : or(lt(fiscalDocuments.createdAt, before.createdAt),
        and(eq(fiscalDocuments.createdAt, before.createdAt), lt(fiscalDocuments.id, before.id))),
    )).orderBy(...(filter.legacyOnly ? [desc(fiscalDocuments.createdAt), desc(fiscalDocuments.id)] : [desc(fiscalDocuments.createdAt)])).limit(limit));
    return rows.map(fromRow);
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
