import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { currentAuditOrigin } from './audit-origin.js';

import type { AuditOrigin } from './audit-origin.js';

/**
 * F1-D1: trilha de auditoria única (migração 20261201120000_audit_trail.sql). Só inserção:
 * o papel da aplicação tem SELECT e INSERT; UPDATE, DELETE e TRUNCATE são recusados no banco.
 */
export const AUDIT_ACTOR_KINDS = ['user', 'contador', 'system', 'agent'] as const;
export type AuditActorKind = (typeof AUDIT_ACTOR_KINDS)[number];

/** `{ campo: [antes, depois] }`, já mascarado. */
export type AuditChanges = Record<string, [unknown, unknown]>;

export const auditTrail = pgTable('audit_trail', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  actorId: text('actor_id').notNull(),
  actorKind: text('actor_kind').$type<AuditActorKind>().notNull(),
  action: text('action').notNull(),
  resource: text('resource').notNull(),
  recordId: text('record_id'),
  summary: text('summary').notNull(),
  changes: jsonb('changes').$type<AuditChanges>(),
  requestId: text('request_id'),
  ipHash: text('ip_hash'),
  // F7-FIX-SEG-K3 (SEG-K3-4): de qual conexão veio. O valor padrão lê a origem na hora de gravar, então vale também para quem insere direto
  // nesta tabela. Vazias = a própria pessoa, na tela, ou uma rotina do sistema.
  viaConnectionId: uuid('via_connection_id').$defaultFn(() => currentAuditOrigin()?.connectionId ?? null as never),
  viaClientName: text('via_client_name').$defaultFn(() => currentAuditOrigin()?.clientName ?? null as never),
  viaFunctionKey: text('via_function_key').$defaultFn(() => currentAuditOrigin()?.functionKey ?? null as never),
  viaOperationId: uuid('via_operation_id').$defaultFn(() => currentAuditOrigin()?.operationId ?? null as never),
}, (table) => [
  index('idx_audit_trail_company_occurred').on(table.tenantId, table.companyId, table.occurredAt.desc()),
  index('idx_audit_trail_company_record').on(table.tenantId, table.companyId, table.resource, table.recordId),
]);

export type AuditTrailRow = typeof auditTrail.$inferSelect;

/** `via` só existe quando a mudança veio por uma conexão: o evento comum continua com os mesmos campos de antes. */
export function auditViaOf(row: Pick<AuditTrailRow, 'viaConnectionId' | 'viaClientName' | 'viaFunctionKey' | 'viaOperationId'>): { via?: AuditOrigin } {
  const { viaConnectionId, viaClientName, viaFunctionKey, viaOperationId } = row;
  if (!viaConnectionId || !viaClientName || !viaFunctionKey) return {};
  return { via: { connectionId: viaConnectionId, clientName: viaClientName, functionKey: viaFunctionKey, operationId: viaOperationId ?? null } };
}
