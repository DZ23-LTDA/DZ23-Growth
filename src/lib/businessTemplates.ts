import type { BusinessSegment } from "@/stores/modulesStore";
import type { LucideIcon } from "lucide-react";
import { Briefcase, Sparkles, Store, Wrench } from "lucide-react";

export interface BusinessTemplate {
  id: BusinessSegment | "starter";
  name: string;
  description: string;
  icon: LucideIcon;
  segment: BusinessSegment;
  modules: string[];
  seed: {
    products?: { name: string; price: number; cost?: number; sku?: string }[];
    contacts?: { name: string; phone: string; tags?: string[] }[];
    pipelineStages?: string[];
    tasks?: { title: string; priority: "low" | "medium" | "high" }[];
    contracts?: { title: string; value: number; clientName?: string }[];
    documents?: { name: string; type?: string; tags?: string[] }[];
  };
}

// Modelos neutros do ERP: o DZ23 atende empresas de serviços e de comércio,
// sem pacotes por nicho. Os ids seguem os perfis do onboarding.
export const BUSINESS_TEMPLATES: BusinessTemplate[] = [
  {
    id: "servicos",
    name: "Serviços",
    description: "Agenda, clientes, contratos, cobrança e nota de serviço.",
    icon: Wrench,
    segment: "servicos",
    modules: ["calendar", "contacts", "contracts", "finance", "fiscal", "whatsapp"],
    seed: {
      products: [
        { name: "Serviço exemplo", price: 150, sku: "SVC-001" },
      ],
      tasks: [
        { title: "Cadastrar os serviços oferecidos", priority: "high" },
        { title: "Configurar horários de atendimento", priority: "medium" },
      ],
    },
  },
  {
    id: "comercio",
    name: "Comércio",
    description: "Catálogo, estoque, compras, PDV e emissão fiscal.",
    icon: Store,
    segment: "comercio",
    modules: ["products", "inventory", "pos", "purchases", "finance", "fiscal"],
    seed: {
      products: [
        { name: "Produto exemplo A", price: 99, cost: 45, sku: "PRD-A" },
        { name: "Produto exemplo B", price: 149, cost: 70, sku: "PRD-B" },
      ],
    },
  },
  {
    id: "servicos_e_comercio",
    name: "Serviços e comércio",
    description: "Vende produtos e presta serviços: catálogo, estoque, PDV, agenda e fiscal.",
    icon: Briefcase,
    segment: "servicos_e_comercio",
    modules: ["products", "inventory", "pos", "calendar", "finance", "fiscal"],
    seed: {
      products: [
        { name: "Produto exemplo", price: 99, cost: 45, sku: "PRD-A" },
        { name: "Serviço exemplo", price: 150, sku: "SVC-001" },
      ],
    },
  },
  {
    id: "starter",
    name: "Starter genérico",
    description: "Base mínima para qualquer negócio: CRM, contatos, tarefas e WhatsApp.",
    icon: Sparkles,
    segment: "outro",
    modules: ["crm", "contacts", "tasks", "whatsapp", "finance"],
    seed: {
      tasks: [
        { title: "Personalizar funil de vendas", priority: "high" },
        { title: "Convidar equipe", priority: "medium" },
      ],
    },
  },
];

export function getTemplate(id: string): BusinessTemplate | undefined {
  return BUSINESS_TEMPLATES.find((t) => t.id === id);
}
