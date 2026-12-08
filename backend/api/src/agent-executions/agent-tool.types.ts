import type { z } from 'zod';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { EncryptedCredentialEnvelope } from '../integration-connections/integration-connection.types.js';

export type AgentToolScope = { tenantId: string; companyId: string };
export type AgentToolApprovalClass = 'direct' | 'human_required';
export type AgentToolRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type AgentToolOperationStatus =
  | 'pending_approval' | 'approved' | 'running' | 'completed'
  | 'failed' | 'denied' | 'expired' | 'cancelled';

export type AgentToolContext = AgentToolScope & {
  agentId: string;
  actorId: string;
  requestId: string;
  executionId: string;
  idempotencyKey: string;
  signal: AbortSignal;
  /**
   * F3-FIX7a: perfil de acesso de quem executa (quem pediu, na execução direta; quem aprovou ou retomou). A
   * ferramenta que grava no financeiro decide com ele (sem ele: falha fechada).
   */
  access?: EffectiveAccess;
};

export type AgentToolDefinition<TInput = unknown, TOutput = unknown> = {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodType<TInput>;
  outputSchema: z.ZodType<TOutput>;
  reversible: boolean;
  externalEffect: boolean;
  riskLevel?: AgentToolRiskLevel;
  impact?: string;
  requiredPermission: string;
  /**
   * F1-FIX14: recurso e ação do perfil de acesso que a ferramenta toca. Executar, aprovar, cancelar
   * e retomar exigem esta ação; ver a operação exige `view` neste recurso. Sem declarar, vale
   * `settings.edit` (só dono e administrador): falha fechada.
   */
  accessTarget?: { resource: AccessResource; action: AccessAction };
  /**
   * F1-FIX17 item 2: ferramenta que toca um registro EXISTENTE devolve o alvo de acesso com o
   * registro (dono, conta, centro de custo). O serviço decide com ele, pelo perfil de quem pede e de
   * quem aprova/retoma, antes do efeito ("só os seus" vale aqui como nas telas). Registro não
   * encontrado: `undefined` (a própria ferramenta responde 404 ao executar).
   */
  recordAccessTarget?(scope: AgentToolScope, input: TInput): Promise<AccessTarget | undefined>;
  /**
   * F1-FIX19 item 1: a mesma decisão de `recordAccessTarget` para várias operações de uma vez (a
   * lista lê os registros em UMA consulta por tipo de registro, não uma por operação). Devolve os
   * alvos na ordem das entradas (`undefined` para registro não encontrado). Quem declara
   * `recordAccessTarget` deve declarar este também; sem ele, a lista cai no caminho um a um.
   */
  recordAccessTargets?(scope: AgentToolScope, inputs: TInput[]): Promise<Array<AccessTarget | undefined>>;
  explain(input: TInput): string;
  execute(context: AgentToolContext, input: TInput): Promise<TOutput>;
};

export type AgentToolGrant = AgentToolScope & {
  id: string;
  agentId: string;
  toolName: string;
  enabled: boolean;
  grantedBy: string;
  grantedAt: Date;
  revokedBy?: string;
  revokedAt?: Date;
};

export type AgentToolLimits = AgentToolScope & {
  agentId?: string;
  executionsPerHour: number;
  costUnitsPerHour: number;
  concurrentTools: number;
};

export type AgentToolOperation = AgentToolScope & {
  id: string;
  agentId: string;
  toolName: string;
  requestedBy: string;
  requestId: string;
  idempotencyKey: string;
  approvalClass: AgentToolApprovalClass;
  status: AgentToolOperationStatus;
  explanation: string;
  payloadHash: string;
  payloadEnvelope: EncryptedCredentialEnvelope | Record<string, never>;
  outputHash?: string;
  outputEnvelope?: EncryptedCredentialEnvelope | Record<string, never>;
  approvedBy?: string;
  approvedAt?: Date;
  expiresAt?: Date;
  errorCode?: string;
  costUnits: number;
  toolTitle?: string;
  riskLevel?: AgentToolRiskLevel;
  impact?: string;
  reversible?: boolean;
  externalEffect?: boolean;
  createdAt: Date;
  startedAt?: Date;
  completedAt?: Date;
};

export type AgentToolKillSwitch = AgentToolScope & {
  disabled: boolean;
  changedBy: string;
  changedAt: Date;
  reason: string;
};

export type AgentToolAuditEvent = AgentToolScope & {
  id: string;
  operationId?: string;
  agentId?: string;
  actorId: string;
  requestId: string;
  action: string;
  outcome: 'success' | 'rejected' | 'failed';
  contentHash?: string;
  errorCode?: string;
  occurredAt: Date;
};

/** F1-FIX19 item 1: posição na lista (exclusiva): criação desc, id desc. */
export type AgentToolOperationCursor = { createdAt: Date; id: string };

/** F1-FIX19 item 1: filtros e página da lista de operações, aplicados na consulta. */
export type AgentToolOperationListQuery = {
  status?: AgentToolOperationStatus;
  /** Só as operações pedidas por esta pessoa ("só os seus" na Sofia). */
  requestedBy?: string;
  after?: AgentToolOperationCursor;
  limit: number;
  /**
   * F2-H2: relógio do serviço. Com ele, o estado considera o prazo de aprovação ainda não gravado:
   * `expired` inclui as pendentes com `expiresAt <= now` (a lista as normaliza e grava) e
   * `pending_approval` deixa essas de fora (não gastam a página nem o cursor). Sem ele, só o
   * estado gravado.
   */
  now?: Date;
};

export interface AgentToolRepository {
  recordAudit(event: AgentToolAuditEvent): Promise<void>;
  findGrant(scope: AgentToolScope, agentId: string, toolName: string): Promise<AgentToolGrant | undefined>;
  saveGrant(grant: AgentToolGrant, audit: AgentToolAuditEvent): Promise<void>;
  getLimits(scope: AgentToolScope, agentId: string): Promise<{ tenant: AgentToolLimits; agent: AgentToolLimits }>;
  saveLimits(limits: AgentToolLimits, audit: AgentToolAuditEvent): Promise<void>;
  getKillSwitch(scope: AgentToolScope): Promise<AgentToolKillSwitch | undefined>;
  saveKillSwitch(state: AgentToolKillSwitch, audit: AgentToolAuditEvent): Promise<void>;
  findByIdempotencyKey(scope: AgentToolScope, key: string): Promise<AgentToolOperation | undefined>;
  findOperation(scope: AgentToolScope, id: string): Promise<AgentToolOperation | undefined>;
  createOperation(operation: AgentToolOperation, audit: AgentToolAuditEvent): Promise<AgentToolOperation>;
  /**
   * F0-D8d: com `expectedStatus` a troca é condicional (só se a linha ainda estiver nesse estado);
   * devolve false sem gravar nada quando outra chamada já mudou o estado.
   */
  /** F0-D8e: toda transição é condicional ao estado esperado (várias instâncias da API). */
  updateOperation(operation: AgentToolOperation, audit: AgentToolAuditEvent, expectedStatus: AgentToolOperationStatus): Promise<boolean>;
  /** F1-FIX19 item 1: até `limit` operações, na ordem criação desc, id desc, depois de `after`. */
  listOperations(scope: AgentToolScope, query: AgentToolOperationListQuery): Promise<AgentToolOperation[]>;
  usageSince(scope: AgentToolScope, agentId: string, since: Date): Promise<{ tenantExecutions: number; tenantCost: number; agentExecutions: number; agentCost: number; runningTenant: number; runningAgent: number }>;
}

export function approvalClassFor(definition: Pick<AgentToolDefinition, 'reversible' | 'externalEffect'>): AgentToolApprovalClass {
  return !definition.reversible || definition.externalEffect ? 'human_required' : 'direct';
}
