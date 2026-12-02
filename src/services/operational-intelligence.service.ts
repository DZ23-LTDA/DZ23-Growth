import { api } from "@/lib/api";

type ApiEnvelope<T> = { data: T };

export type TimelineEvent = {
  id: string;
  source: "workspace" | "sofia";
  resource: string;
  recordId: string;
  action: string;
  title: string;
  status?: string;
  actorId?: string;
  /** F2-H6: dono do registro de origem (o que decide "só os seus"). */
  ownerId?: string;
  /** F2-H6: direção do título quando o evento é do financeiro. */
  direction?: "receber" | "pagar";
  occurredAt: string;
};

export type NextBestAction = {
  id: string;
  /** F2-I2: `contract` = contrato recorrente em rascunho aguardando ativação. */
  kind: "approval" | "task" | "collection" | "follow_up" | "contract" | "signature" | "inventory";
  priority: "critical" | "high" | "medium";
  title: string;
  explanation: string;
  count: number;
  href: string;
  requiresApproval: boolean;
};

export const operationalIntelligenceService = {
  async timeline(limit = 100, filter?: { resource?: string; recordId?: string }): Promise<TimelineEvent[]> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (filter?.resource) params.set("resource", filter.resource);
    if (filter?.recordId) params.set("recordId", filter.recordId);
    return (await api.get<ApiEnvelope<TimelineEvent[]>>(`/api/operational-intelligence/timeline?${params}`, { retry: false })).data;
  },
  async nextBestActions(): Promise<NextBestAction[]> {
    return (await api.get<ApiEnvelope<NextBestAction[]>>("/api/operational-intelligence/next-best-actions", { retry: false })).data;
  },
};
