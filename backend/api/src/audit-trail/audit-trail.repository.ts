import { and, desc, eq } from 'drizzle-orm';

import { auditTrail, auditViaOf } from './audit-trail.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { AuditOrigin } from './audit-origin.js';
import type { AuditActorKind, AuditChanges, AuditTrailRow } from './audit-trail.schema.js';

export type AuditTrailScope = { tenantId: string; companyId: string };

/** Linha pronta para gravar: já validada, mascarada e com o IP só em hash. */
export type AuditTrailInsertRow = AuditTrailScope & {
  actorId: string;
  actorKind: AuditActorKind;
  action: string;
  resource: string;
  recordId: string | null;
  summary: string;
  changes: AuditChanges | null;
  requestId: string | null;
  ipHash: string | null;
  /** F7-FIX-SEG-K3: veio por uma conexão (IA ou chave). `actorId` continua sendo a pessoa que autorizou. */
  via?: AuditOrigin;
};

export type AuditTrailEvent = AuditTrailInsertRow & { id: string; occurredAt: Date };

export interface AuditTrailRepository {
  insert(row: AuditTrailInsertRow): Promise<void>;
  /**
   * F1-FIX3 item 6: grava na transação de quem chama (já com o escopo de inquilino e empresa da
   * mudança), para o evento e a mudança confirmarem ou desfazerem juntos.
   */
  insertInTransaction?(transaction: DatabaseTransaction, row: AuditTrailInsertRow): Promise<void>;
  /** Histórico de um registro, mais novo primeiro (aba "Histórico"). */
  listByRecord(scope: AuditTrailScope, resource: string, recordId: string, limit?: number): Promise<AuditTrailEvent[]>;
}

const maxRecordHistory = 100;

type DrizzleAuditTrailClient = {
  insert(table: typeof auditTrail): { values(value: Record<string, unknown>): { execute(): Promise<unknown> } };
  select(): {
    from(table: typeof auditTrail): {
      where(condition: unknown): { orderBy(...columns: unknown[]): { limit(count: number): { execute(): Promise<AuditTrailRow[]> } } };
    };
  };
};

/**
 * Grava e lê sempre dentro de withTenantScope: o RLS da tabela (audit_trail_app_*) recebe o
 * inquilino e a empresa da transação; fora dele nada é lido nem gravado.
 */
export class DrizzleAuditTrailRepository implements AuditTrailRepository {
  constructor(private readonly database: DatabaseService) {}

  async insert(row: AuditTrailInsertRow): Promise<void> {
    await this.database.withTenantScope({ tenantId: row.tenantId, companyId: row.companyId }, async (transaction) => {
      await this.insertInTransaction(transaction, row);
    });
  }

  async insertInTransaction(transaction: DatabaseTransaction, row: AuditTrailInsertRow): Promise<void> {
    // Sem RETURNING: o app só tem INSERT e SELECT, e não precisa ler o que acabou de gravar.
    await (transaction as unknown as DrizzleAuditTrailClient).insert(auditTrail).values({
      tenantId: row.tenantId,
      companyId: row.companyId,
      actorId: row.actorId,
      actorKind: row.actorKind,
      action: row.action,
      resource: row.resource,
      recordId: row.recordId,
      summary: row.summary,
      changes: row.changes,
      requestId: row.requestId,
      ipHash: row.ipHash,
      ...(row.via ? { viaConnectionId: row.via.connectionId, viaClientName: row.via.clientName, viaFunctionKey: row.via.functionKey, viaOperationId: row.via.operationId } : {}),
    }).execute();
  }

  async listByRecord(scope: AuditTrailScope, resource: string, recordId: string, limit = maxRecordHistory): Promise<AuditTrailEvent[]> {
    const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), maxRecordHistory);
    const rows = await this.database.withTenantScope(scope, async (transaction) => (transaction as unknown as DrizzleAuditTrailClient)
      .select()
      .from(auditTrail)
      .where(and(
        eq(auditTrail.tenantId, scope.tenantId),
        eq(auditTrail.companyId, scope.companyId),
        eq(auditTrail.resource, resource),
        eq(auditTrail.recordId, recordId),
      ))
      .orderBy(desc(auditTrail.occurredAt), desc(auditTrail.id))
      .limit(boundedLimit)
      .execute());
    return rows.map(eventFromRow);
  }
}

function eventFromRow(row: AuditTrailRow): AuditTrailEvent {
  return {
    id: row.id,
    occurredAt: row.occurredAt,
    tenantId: row.tenantId,
    companyId: row.companyId,
    actorId: row.actorId,
    actorKind: row.actorKind,
    action: row.action,
    resource: row.resource,
    recordId: row.recordId,
    summary: row.summary,
    changes: row.changes ?? null,
    requestId: row.requestId,
    ipHash: row.ipHash,
    ...auditViaOf(row),
  };
}
