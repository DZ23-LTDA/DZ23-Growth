import type { SofiaTool } from "@/ai/agents/sofia.agent";

export const crmTools: SofiaTool[] = [
  {
    name: "crm.create_deal",
    description: "Cria um novo deal no pipeline.",
    parameters: { company: "string", value: "number", stage: "string" },
  },
  {
    name: "crm.move_deal",
    description: "Move um deal entre colunas do kanban.",
    parameters: { dealId: "string", toStage: "string" },
  },
];
