import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import { runtime } from "@/config/runtime";

export interface AutomationRun {
  id: string;
  at: string;
  status: "success" | "error";
  message: string;
}

export interface Automation {
  id: string;
  name: string;
  trigger: string;
  description: string;
  active: boolean;
  lastRunAt?: string;
  runs: AutomationRun[];
}

const uid = () => Math.random().toString(36).slice(2, 10);

const devSeed: Automation[] = [
  {
    id: uid(),
    name: "Boas-vindas WhatsApp",
    trigger: "Novo contato criado",
    description: "Envia mensagem de boas-vindas e marca tag inicial.",
    active: true,
    lastRunAt: new Date(Date.now() - 1000 * 60 * 90).toISOString(),
    runs: [],
  },
  {
    id: uid(),
    name: "Lembrete de proposta",
    trigger: "Lead 48h sem resposta",
    description: "Cria tarefa para o vendedor responsavel.",
    active: true,
    runs: [],
  },
  {
    id: uid(),
    name: "Pos-venda NPS",
    trigger: "Oportunidade marcada como ganho",
    description: "Dispara pesquisa NPS 7 dias apos fechamento.",
    active: false,
    runs: [],
  },
];

interface State {
  automations: Automation[];
  create: (data: Omit<Automation, "id" | "runs" | "lastRunAt">) => Automation;
  update: (id: string, patch: Partial<Automation>) => void;
  remove: (id: string) => void;
  toggle: (id: string) => void;
  recordLocalTest: (id: string) => void;
}

export const useAutomationsStore = create<State>()(
  persist(
    (set) => ({
      automations: runtime.LOAD_DEV_FIXTURES ? devSeed : [],
      create: (data) => {
        const automation: Automation = { ...data, id: uid(), runs: [] };
        set((state) => ({ automations: [automation, ...state.automations] }));
        return automation;
      },
      update: (id, patch) =>
        set((state) => ({
          automations: state.automations.map((automation) =>
            automation.id === id ? { ...automation, ...patch } : automation,
          ),
        })),
      remove: (id) =>
        set((state) => ({
          automations: state.automations.filter((automation) => automation.id !== id),
        })),
      toggle: (id) =>
        set((state) => ({
          automations: state.automations.map((automation) =>
            automation.id === id ? { ...automation, active: !automation.active } : automation,
          ),
        })),
      recordLocalTest: (id) =>
        set((state) => ({
          automations: state.automations.map((automation) => {
            if (automation.id !== id) return automation;
            const run: AutomationRun = {
              id: uid(),
              at: new Date().toISOString(),
              status: "success",
              message: "Registro local de teste.",
            };
            return {
              ...automation,
              lastRunAt: run.at,
              runs: [run, ...automation.runs].slice(0, 20),
            };
          }),
        })),
    }),
    { name: "sofia_os_automations", storage: tenantStorage },
  ),
);

registerTenantStore(useAutomationsStore);
