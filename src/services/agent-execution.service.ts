import { api } from "@/lib/api";

type ApiEnvelope<T> = { data: T };

export type AgentTestResult = {
  executionId: string;
  status: "completed";
  response: string;
  provider: string;
  model?: string;
};

export type AgentToolRiskLevel = "low" | "medium" | "high" | "critical";
export type AgentToolDefinition = { name: string; title: string; description: string; reversible: boolean; externalEffect: boolean; riskLevel?: AgentToolRiskLevel; impact?: string; requiredPermission: string; requiresApproval?: boolean; enabled?: boolean };
/** F7-C5: o que a ação vai fazer, calculado pelo servidor. Aprovar devolve o `previewHash` da prévia que a pessoa viu. */
export type AgentActionPreview = { resumo: string; valorCents: number | null; destinatario: string | null; efeitos: string[]; reversivel: boolean };
export type AgentToolOperation = {
  id: string; agentId: string; toolName: string; requestedBy: string; approvalClass: "direct" | "human_required";
  status: "pending_approval" | "approved" | "running" | "completed" | "failed" | "denied" | "expired" | "cancelled";
  explanation: string; costUnits: number; toolTitle?: string; riskLevel?: AgentToolRiskLevel; impact?: string; reversible?: boolean; externalEffect?: boolean; approvedBy?: string; approvedAt?: string; expiresAt?: string; errorCode?: string; createdAt: string; startedAt?: string; completedAt?: string;
  preview?: AgentActionPreview; previewHash?: string; delivery?: { estado: string; rotulo: string };
};
export type AgentToolLimit = { agentId?: string; executionsPerHour: number; costUnitsPerHour: number; concurrentTools: number };
export type AgentToolLimitSet = { tenant: AgentToolLimit; agent: AgentToolLimit };

export const agentExecutionService = {
  async test(agentId: string, message: string): Promise<AgentTestResult> {
    return (await api.post<ApiEnvelope<AgentTestResult>>(
      `/api/agents/${encodeURIComponent(agentId)}/test`,
      { message },
      { retry: false, skipGlobalErrorHandler: true },
    )).data;
  },
  async tools(): Promise<AgentToolDefinition[]> {
    return (await api.get<ApiEnvelope<{ tools: AgentToolDefinition[] }>>("/api/agent-tools/registry", { retry: false })).data.tools;
  },
  async toolsForAgent(agentId: string): Promise<AgentToolDefinition[]> {
    return (await api.get<ApiEnvelope<AgentToolDefinition[]>>(`/api/agents/${encodeURIComponent(agentId)}/tools`, { retry: false })).data;
  },
  async setTool(agentId: string, toolName: string, enabled: boolean): Promise<void> {
    await api.put(`/api/agents/${encodeURIComponent(agentId)}/tools/${encodeURIComponent(toolName)}`, { enabled }, { retry: false });
  },
  async executeTool(agentId: string, toolName: string, payload: unknown, idempotencyKey: string): Promise<AgentToolOperation> {
    return (await api.post<ApiEnvelope<AgentToolOperation>>(`/api/agents/${encodeURIComponent(agentId)}/tools/${encodeURIComponent(toolName)}/execute`, { payload, idempotencyKey }, { retry: false, skipGlobalErrorHandler: true })).data;
  },
  async operations(): Promise<AgentToolOperation[]> {
    return (await api.get<ApiEnvelope<AgentToolOperation[]>>("/api/agent-tool-operations", { retry: false })).data;
  },
  async operationAction(operationId: string, action: "approve" | "cancel" | "resume", previewHash?: string): Promise<AgentToolOperation> {
    return (await api.post<ApiEnvelope<AgentToolOperation>>(`/api/agent-tool-operations/${encodeURIComponent(operationId)}/${action}`, action === "approve" && previewHash ? { previewHash } : {}, { retry: false, skipGlobalErrorHandler: true })).data;
  },
  async limits(agentId: string): Promise<AgentToolLimitSet> {
    return (await api.get<ApiEnvelope<AgentToolLimitSet>>(`/api/agent-tool-limits?agentId=${encodeURIComponent(agentId)}`, { retry: false })).data;
  },
  async setLimits(input: AgentToolLimit): Promise<void> {
    await api.put("/api/agent-tool-limits", input, { retry: false, skipGlobalErrorHandler: true });
  },
  async setKillSwitch(disabled: boolean, reason: string): Promise<void> {
    await api.put("/api/agent-tool-kill-switch", { disabled, reason }, { retry: false });
  },
};
