import { and, eq } from 'drizzle-orm';

import { integrationConnectionAuditEvents, integrationConnections } from './integration-connection.schema.js';
import { claimWhatsAppNumber, hasWhatsAppNumber, releaseWhatsAppNumber } from '../whatsapp/whatsapp-number-claims.js';

import type { DatabaseService } from '../database/index.js';
import type { IntegrationConnectionRepository } from './integration-connection.repository.js';
import type {
  IntegrationAuditEvent,
  IntegrationAuditRecorder,
  IntegrationConnectionRecord,
  IntegrationProviderId,
  IntegrationScope,
} from './integration-connection.types.js';

export class DrizzleIntegrationConnectionRepository implements IntegrationConnectionRepository {
  constructor(private readonly database: DatabaseService) {}

  // Webhook do provedor chega pelo id da conexão, antes de haver inquilino: a política só
  // mostra a conexão deste id (F0-C4).
  async findById(id: string): Promise<IntegrationConnectionRecord | null> {
    const rows = await this.database.withRlsContext({ keys: { 'dz23.integration_connection_id': id } }, (tx) => tx.select().from(integrationConnections).where(
      eq(integrationConnections.id, id),
    ));
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async find(scope: IntegrationScope, providerId: IntegrationProviderId): Promise<IntegrationConnectionRecord | null> {
    const rows = await this.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, (tx) => tx.select().from(integrationConnections).where(and(
      eq(integrationConnections.tenantId, scope.tenantId),
      eq(integrationConnections.companyId, scope.companyId),
      eq(integrationConnections.providerId, providerId),
    )));
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async list(scope: IntegrationScope): Promise<IntegrationConnectionRecord[]> {
    const rows = await this.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, (tx) => tx.select().from(integrationConnections).where(and(
      eq(integrationConnections.tenantId, scope.tenantId),
      eq(integrationConnections.companyId, scope.companyId),
    )));
    return rows.map(fromRow);
  }

  async upsert(record: IntegrationConnectionRecord, claim?: { whatsappNumber: string }): Promise<IntegrationConnectionRecord> {
    const rows = await this.database.withTenantScope({ tenantId: record.tenantId, companyId: record.companyId }, async (tx) => {
      if (claim) await claimWhatsAppNumber(tx, record, 'meta_whatsapp', claim.whatsappNumber);
      return tx.insert(integrationConnections).values({
        id: record.id,
        tenantId: record.tenantId,
        companyId: record.companyId,
        providerId: record.providerId,
        credentialEnvelope: record.credential,
        baseUrl: record.baseUrl ?? null,
        status: record.status,
        lastTestedAt: record.lastTestedAt,
        lastErrorCode: record.lastErrorCode ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }).onConflictDoUpdate({
        target: [integrationConnections.tenantId, integrationConnections.companyId, integrationConnections.providerId],
        set: {
          credentialEnvelope: record.credential,
          baseUrl: record.baseUrl ?? null,
          status: record.status,
          lastTestedAt: record.lastTestedAt,
          lastErrorCode: record.lastErrorCode ?? null,
          updatedAt: record.updatedAt,
        },
      }).returning();
    });
    if (!rows[0]) throw new Error('INTEGRATION_CONNECTION_WRITE_FAILED');
    return fromRow(rows[0]);
  }

  async hasWhatsAppNumber(scope: IntegrationScope): Promise<boolean> {
    return this.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, (tx) => hasWhatsAppNumber(tx, scope, 'meta_whatsapp'));
  }

  async delete(scope: IntegrationScope, providerId: IntegrationProviderId): Promise<boolean> {
    const rows = await this.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, async (tx) => {
      if (providerId === 'meta_whatsapp') await releaseWhatsAppNumber(tx, scope, 'meta_whatsapp');
      return tx.delete(integrationConnections).where(and(
        eq(integrationConnections.tenantId, scope.tenantId),
        eq(integrationConnections.companyId, scope.companyId),
        eq(integrationConnections.providerId, providerId),
      )).returning({ id: integrationConnections.id });
    });
    return rows.length > 0;
  }
}

export class DrizzleIntegrationAuditRecorder implements IntegrationAuditRecorder {
  constructor(private readonly database: DatabaseService) {}

  async record(event: IntegrationAuditEvent): Promise<void> {
    await this.database.withTenantScope({ tenantId: event.tenantId, companyId: event.companyId }, (tx) => tx.insert(integrationConnectionAuditEvents).values({
      tenantId: event.tenantId,
      companyId: event.companyId,
      actorId: event.actorId,
      providerId: event.providerId,
      operation: event.operation,
      outcome: event.outcome,
      connectionId: event.connectionId ?? null,
      errorCode: event.errorCode ?? null,
      occurredAt: event.occurredAt,
    }));
  }
}

function fromRow(row: typeof integrationConnections.$inferSelect): IntegrationConnectionRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    providerId: row.providerId as IntegrationProviderId,
    credential: row.credentialEnvelope,
    ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
    status: row.status as IntegrationConnectionRecord['status'],
    lastTestedAt: row.lastTestedAt,
    ...(row.lastErrorCode ? { lastErrorCode: row.lastErrorCode } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
