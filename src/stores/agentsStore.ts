import { createCrudStore, uid } from "@/lib/createCrudStore";
import { runtime } from "@/config/runtime";

export type AgentType = "Atendimento" | "Vendas" | "Financeiro" | "Agenda" | "Suporte" | "Marketing";

export interface Agent {
  id: string;
  createdAt: string;
  name: string;
  type: AgentType;
  tone: string;
  instructions: string;
  channels: string[];
  autonomy: "Baixa" | "Média" | "Alta";
  active: boolean;
  logs: { ts: string; msg: string }[];
}

const devSeed: Agent[] = [
  { id: uid(), createdAt: new Date().toISOString(), name: "Sofia Vendas", type: "Vendas", tone: "Profissional e cordial", instructions: "Qualificar leads e enviar proposta.", channels: ["whatsapp"], autonomy: "Média", active: true, logs: [] },
];

const seed: Agent[] = runtime.LOAD_DEV_FIXTURES ? devSeed : [];

export const useAgentsStore = createCrudStore<Agent>("agents", seed);
