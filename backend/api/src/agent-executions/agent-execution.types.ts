import type { SofiaLlmProvider } from '../ai/sofia/index.js';

export type AgentExecutionScope = { tenantId: string; companyId: string };

export type ExecutableAgent = AgentExecutionScope & {
  id: string;
  name: string;
  type: string;
  tone: string;
  autonomy: string;
  channels: string[];
  active: boolean;
  instructions: string;
};

export type AgentExecutionStatus = 'completed' | 'failed' | 'denied';

export type AgentExecutionAudit = AgentExecutionScope & {
  id: string;
  agentId?: string;
  attemptedAgentIdHash: string;
  actorId: string;
  requestId: string;
  status: AgentExecutionStatus;
  inputHash: string;
  outputHash?: string;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reportedCostUsdMicros?: number;
  errorCode?: string;
  durationMs: number;
  occurredAt: Date;
};

export interface AgentExecutionRepository {
  findAgent(scope: AgentExecutionScope, agentId: string): Promise<ExecutableAgent | undefined>;
  recordExecution(record: AgentExecutionAudit): Promise<void>;
}

export type AgentExecutionInput = AgentExecutionScope & {
  actorId: string;
  requestId: string;
  agentId: string;
  message: string;
};

export type AgentExecutionResult = {
  executionId: string;
  status: 'completed';
  response: string;
  provider: string;
  model?: string;
};

export type AgentExecutionLlm = Pick<SofiaLlmProvider, 'generate'>;
