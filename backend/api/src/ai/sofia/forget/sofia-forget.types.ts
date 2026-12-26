import type { AiMemorySensitivity } from '../../memory/index.js';
import type { SofiaForgetAuthorizationContext } from './authorization/index.js';
import type { SofiaForgetDryRunResult } from './dry-run/index.js';
import type { SofiaForgetIdempotencyKey } from './idempotency/index.js';
import type { ActorRole, AuditRequestContext, Permission } from '../../../security/index.js';
import type { TenantContext } from '../../../tenant/index.js';

export type SofiaForgetScope =
  | 'memory_document'
  | 'customer'
  | 'conversation'
  | 'company'
  | 'tenant'
  | 'module';

export type SofiaForgetStatus =
  | 'requested'
  | 'validated'
  | 'denied'
  | 'scheduled'
  | 'completed'
  | 'failed';

export type SofiaForgetAuditAction =
  | 'forget_requested'
  | 'forget_validated'
  | 'forget_denied'
  | 'forget_scheduled'
  | 'forget_completed'
  | 'forget_failed';

export type SofiaForgetRequest = {
  tenantId: string;
  scope: SofiaForgetScope;
  documentId?: string;
  companyId?: string;
  customerId?: string;
  conversationId?: string;
  module?: string;
  metadataKeys?: string[];
  sensitivity?: AiMemorySensitivity;
  explicitAllowTenantWide?: boolean;
  physicalDeleteRequested?: boolean;
  requestedBy?: string;
  requestId?: string;
  reason?: string;
  authorization?: SofiaForgetAuthorizationContext;
  dryRun?: SofiaForgetDryRunResult;
  idempotencyKey?: SofiaForgetIdempotencyKey;
  auditContext?: AuditRequestContext;
  tenantContext?: TenantContext;
};

export type SofiaForgetResult = {
  success: boolean;
  status: Extract<SofiaForgetStatus, 'scheduled' | 'completed' | 'denied'>;
  scope: SofiaForgetScope;
  tenantId: string;
  retentionDays: number;
  physicalDeleteExecuted: boolean;
  /** Só no pedido executado: itens da memória e mensagens apagados. */
  erasedItems?: number;
  /** Conversas e registros que podem ser do cliente, mas ficaram como estão: para decidir um a um, registre o pedido do titular. */
  doubtfulItems?: number;
  code?: string;
  documentId?: string;
  companyId?: string;
  customerId?: string;
  conversationId?: string;
  module?: string;
  dryRun?: SofiaForgetDryRunResult;
};

/**
 * SEG-13: apaga de verdade o que o pedido (já autorizado) alcança e devolve quantos itens saíram. Lança se algum lugar não
 * confirmar: o pedido fica como `failed` na trilha e pode ser repetido com a mesma chave.
 */
export type SofiaForgetExecutor = (input: SofiaForgetRequest) => Promise<{ erasedItems: number; doubtfulItems?: number }>;

export type SofiaForgetAuditPayload = {
  tenantId: string;
  scope: SofiaForgetScope;
  retentionDays: number;
  physicalDeleteExecuted: boolean;
  metadataKeys: string[];
  documentId?: string;
  companyId?: string;
  customerId?: string;
  conversationId?: string;
  module?: string;
  sensitivity?: AiMemorySensitivity;
  explicitAllowTenantWide?: boolean;
  physicalDeleteRequested?: boolean;
  requestedBy?: string;
  actorRole?: ActorRole;
  permission?: Permission;
  requestId?: string;
  ip?: string;
  userAgent?: string;
  code?: string;
  reason?: string;
};

export type SofiaForgetAuditEvent = {
  id: string;
  action: SofiaForgetAuditAction;
  status: SofiaForgetStatus;
  payload: SofiaForgetAuditPayload;
  occurredAt: string;
};

export interface SofiaForgetAuditRepository {
  record(tenantContext: TenantContext | undefined, event?: SofiaForgetAuditEvent): Promise<void>;
  listByTenant(tenantContext: TenantContext | undefined, tenantId?: string): Promise<SofiaForgetAuditEvent[]>;
  listByTarget(tenantContext: TenantContext | undefined, targetType?: SofiaForgetScope, targetId?: string): Promise<SofiaForgetAuditEvent[]>;
  listByStatus(tenantContext: TenantContext | undefined, status?: SofiaForgetStatus): Promise<SofiaForgetAuditEvent[]>;
}
