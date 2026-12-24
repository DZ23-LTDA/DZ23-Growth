import type {
  AgentExecutionAudit,
  AgentExecutionRepository,
  AgentExecutionScope,
  ExecutableAgent,
} from './agent-execution.types.js';
import type {
  AgentToolAuditEvent,
  AgentToolGrant,
  AgentToolKillSwitch,
  AgentToolLimits,
  AgentToolOperation,
  AgentToolOperationListQuery,
  AgentToolOperationStatus,
  AgentToolRepository,
  AgentToolUnit,
} from './agent-tool.types.js';

export class InMemoryAgentExecutionRepository implements AgentExecutionRepository {
  readonly executions: AgentExecutionAudit[] = [];

  constructor(private readonly agents: ExecutableAgent[] = []) {}

  async findAgent(scope: AgentExecutionScope, agentId: string): Promise<ExecutableAgent | undefined> {
    return this.agents.find((agent) =>
      agent.id === agentId
      && agent.tenantId === scope.tenantId
      && agent.companyId === scope.companyId);
  }

  async recordExecution(record: AgentExecutionAudit): Promise<void> {
    this.executions.push({ ...record });
  }
}

export class InMemoryAgentToolRepository implements AgentToolRepository {
  readonly grants: AgentToolGrant[] = [];
  readonly operations: AgentToolOperation[] = [];
  readonly audits: AgentToolAuditEvent[] = [];
  readonly limits: AgentToolLimits[] = [];
  readonly killSwitches: AgentToolKillSwitch[] = [];
  private readonly locks = new Map<string, Promise<unknown>>();

  async recordAudit(event: AgentToolAuditEvent): Promise<void> { this.audits.push({ ...event }); }

  async findGrant(scope: AgentExecutionScope, agentId: string, toolName: string): Promise<AgentToolGrant | undefined> {
    return [...this.grants].reverse().find((item) => sameScope(item, scope) && item.agentId === agentId && item.toolName === toolName);
  }

  async saveGrant(grant: AgentToolGrant, audit: AgentToolAuditEvent): Promise<void> {
    this.grants.push({ ...grant }); this.audits.push({ ...audit });
  }

  async getLimits(scope: AgentExecutionScope, agentId: string): Promise<{ tenant: AgentToolLimits; agent: AgentToolLimits }> {
    return {
      tenant: [...this.limits].reverse().find((item) => sameScope(item, scope) && !item.agentId) ?? { ...scope, executionsPerHour: 100, costUnitsPerHour: 100, concurrentTools: 5 },
      agent: [...this.limits].reverse().find((item) => sameScope(item, scope) && item.agentId === agentId) ?? { ...scope, agentId, executionsPerHour: 30, costUnitsPerHour: 30, concurrentTools: 2 },
    };
  }

  async saveLimits(limits: AgentToolLimits, audit: AgentToolAuditEvent): Promise<void> { this.limits.push({ ...limits }); this.audits.push({ ...audit }); }
  async getKillSwitch(scope: AgentExecutionScope): Promise<AgentToolKillSwitch | undefined> { return [...this.killSwitches].reverse().find((item) => sameScope(item, scope)); }
  async saveKillSwitch(state: AgentToolKillSwitch, audit: AgentToolAuditEvent): Promise<void> { this.killSwitches.push({ ...state }); this.audits.push({ ...audit }); }
  async findByIdempotencyKey(scope: AgentExecutionScope, key: string): Promise<AgentToolOperation | undefined> { return this.operations.find((item) => sameScope(item, scope) && item.idempotencyKey === key); }
  async findOperation(scope: AgentExecutionScope, id: string): Promise<AgentToolOperation | undefined> { return this.operations.find((item) => sameScope(item, scope) && item.id === id); }
  async createOperation(operation: AgentToolOperation, audit: AgentToolAuditEvent): Promise<AgentToolOperation> {
    const existing = await this.findByIdempotencyKey(operation, operation.idempotencyKey);
    if (existing) return existing;
    this.operations.push({ ...operation }); this.audits.push({ ...audit }); return operation;
  }
  async updateOperation(operation: AgentToolOperation, audit: AgentToolAuditEvent, expectedStatus?: AgentToolOperationStatus): Promise<boolean> {
    const index = this.operations.findIndex((item) => sameScope(item, operation) && item.id === operation.id);
    if (index < 0) {
      if (expectedStatus) return false;
      throw new Error('AGENT_TOOL_OPERATION_NOT_FOUND');
    }
    if (expectedStatus && this.operations[index]!.status !== expectedStatus) return false;
    this.operations[index] = { ...operation }; this.audits.push({ ...audit });
    return true;
  }
  async listOperations(scope: AgentExecutionScope, query: AgentToolOperationListQuery): Promise<AgentToolOperation[]> {
    const { status, requestedBy, after, limit, now } = query;
    return this.operations
      .filter((item) => sameScope(item, scope) && (!status || matchesStatus(item, status, now)) && (!requestedBy || item.requestedBy === requestedBy))
      .filter((item) => !after || item.createdAt.getTime() < after.createdAt.getTime() || (item.createdAt.getTime() === after.createdAt.getTime() && item.id < after.id))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, limit);
  }
  /** F7-C5: uma por vez por operação. A memória não desfaz: a prova da transação é a do Postgres. */
  async withLockedOperation<T>(scope: AgentExecutionScope, id: string, work: (unit: AgentToolUnit) => Promise<T>): Promise<T> {
    const turn = (this.locks.get(id) ?? Promise.resolve()).then(async () => work({ operation: await this.findOperation(scope, id), repository: this }));
    this.locks.set(id, turn.then(() => undefined, () => undefined));
    return turn;
  }
  async usageSince(scope: AgentExecutionScope, agentId: string, since: Date) {
    const tenant = this.operations.filter((item) => sameScope(item, scope) && item.createdAt >= since);
    const agent = tenant.filter((item) => item.agentId === agentId);
    return {
      tenantExecutions: tenant.length, tenantCost: tenant.reduce((sum, item) => sum + item.costUnits, 0),
      agentExecutions: agent.length, agentCost: agent.reduce((sum, item) => sum + item.costUnits, 0),
      runningTenant: tenant.filter((item) => item.status === 'running').length,
      runningAgent: agent.filter((item) => item.status === 'running').length,
    };
  }
}

/** F2-H2: o mesmo critério do repositório Drizzle (`statusCondition`). */
function matchesStatus(item: AgentToolOperation, status: AgentToolOperationStatus, now: Date | undefined): boolean {
  if (!now) return item.status === status;
  const overdue = item.status === 'pending_approval' && item.expiresAt !== undefined && item.expiresAt.getTime() <= now.getTime();
  if (status === 'expired') return item.status === 'expired' || overdue;
  if (status === 'pending_approval') return item.status === 'pending_approval' && !overdue;
  return item.status === status;
}

function sameScope(left: AgentExecutionScope, right: AgentExecutionScope): boolean {
  return left.tenantId === right.tenantId && left.companyId === right.companyId;
}
