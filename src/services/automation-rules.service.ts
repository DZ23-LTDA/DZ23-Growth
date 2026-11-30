import { api } from "@/lib/api";

type Envelope<T> = { data: T };

export type AutomationRule = {
  id: string;
  templateKey: string;
  name: string;
  description?: string;
  status: "draft" | "active" | "paused";
  trigger: { type: string; event: string; source: string };
  actions: Array<{ type: string; target: string; label: string }>;
  lastRunAt?: string;
  createdAt: string;
  updatedAt: string;
};

const companyQuery = (companyId: string) => `?companyId=${encodeURIComponent(companyId)}`;

/** Regras do motor nativo de automações (backend), usadas pela ferramenta de agente `automations.set_enabled`. */
export const automationRulesService = {
  async rules(companyId: string): Promise<AutomationRule[]> {
    return (await api.get<Envelope<AutomationRule[]>>(`/api/automation/rules${companyQuery(companyId)}`, { retry: false })).data;
  },
};
