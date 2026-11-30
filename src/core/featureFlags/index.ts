import { useTenant } from "@/hooks/useTenant";

const DEFAULTS: Record<string, boolean> = {
  "crm.kanban.v2": true,
  "ai.streaming": false,
  "marketplace.skills": true,
};

const PER_PLAN: Record<string, string[]> = {
  enterprise: ["ai.streaming"],
};

export function useFlag(key: string): boolean {
  const { tenant } = useTenant();
  if (PER_PLAN[tenant.company.plan]?.includes(key)) return true;
  return DEFAULTS[key] ?? false;
}
