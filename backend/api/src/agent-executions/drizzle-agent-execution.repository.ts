import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';

import { workspaceRecords } from '../workspace-records/index.js';
import { agentExecutionAudit } from './agent-execution.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type {
  AgentExecutionAudit,
  AgentExecutionRepository,
  AgentExecutionScope,
  ExecutableAgent,
} from './agent-execution.types.js';

const agentDataSchema = z.object({
  name: z.string().trim().min(1).max(120),
  type: z.string().trim().min(1).max(80),
  tone: z.string().max(200).default(''),
  autonomy: z.string().trim().min(1).max(40),
  channels: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  active: z.boolean(),
  instructions: z.string().max(4_000).default(''),
});

type DrizzleClient = {
  select(): { from(table: unknown): { where(condition: unknown): { limit(value: number): { execute(): Promise<Array<Record<string, unknown>>> } } } };
  insert(table: unknown): { values(value: Record<string, unknown>): { execute(): Promise<unknown> } };
};

export class DrizzleAgentExecutionRepository implements AgentExecutionRepository {
  constructor(private readonly database: DatabaseService) {}

  async findAgent(scope: AgentExecutionScope, agentId: string): Promise<ExecutableAgent | undefined> {
    const rows = await this.database.withTenantScope(scope, async (transaction) => this.client(transaction).select().from(workspaceRecords).where(and(
      eq(workspaceRecords.id, agentId),
      eq(workspaceRecords.tenantId, scope.tenantId),
      eq(workspaceRecords.companyId, scope.companyId),
      eq(workspaceRecords.resource, 'agents'),
      isNull(workspaceRecords.deletedAt),
    )).limit(1).execute());
    const row = rows[0];
    if (!row) return undefined;
    const parsed = agentDataSchema.safeParse(row.data);
    if (!parsed.success) return undefined;
    return {
      id: String(row.id),
      ...scope,
      ...parsed.data,
    };
  }

  async recordExecution(record: AgentExecutionAudit): Promise<void> {
    await this.database.withTenantScope(record, async (transaction) => {
      await this.client(transaction).insert(agentExecutionAudit).values(record).execute();
    });
  }

  private client(transaction: DatabaseTransaction): DrizzleClient {
    return transaction as unknown as DrizzleClient;
  }
}
