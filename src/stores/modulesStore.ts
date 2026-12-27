import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { LucideIcon } from "lucide-react";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import {
  KanbanSquare,
  Users,
  Package,
  ListChecks,
  MessageCircle,
  CreditCard,
  Workflow,
  Settings,
  CalendarDays,
  Boxes,
  ScanLine,
  ShoppingCart,
  FileText,
  FileSignature,
  BarChart3,
  Bot,
  BookOpen,
  Users2,
  Inbox,
  FileCheck2,
  Receipt,
  Code2,
} from "lucide-react";

export type ModuleCategory = "core" | "operational" | "ai";
export type ModuleStatus = "active" | "inactive" | "coming-soon" | "premium";
export type ModulePricing = "free" | "included" | "premium" | "coming-soon";
/** Perfil neutro do negócio: o DZ23 atende empresas de serviços e de comércio. */
export type BusinessSegment = "servicos" | "comercio" | "servicos_e_comercio" | "outro";

export interface BusinessModule {
  id: string;
  name: string;
  description: string;
  longDescription: string;
  category: ModuleCategory;
  pricing: ModulePricing;
  status: ModuleStatus; // baseline status (premium / coming-soon / inactive / active)
  icon: LucideIcon;
  route?: string;
  isCore?: boolean;
  features: string[];
  dependencies?: string[];
  /** Optional modules that enrich the workflow but never block activation. */
  complements?: string[];
  externalRequirements?: ExternalCapabilityRequirement[];
  /** Keeps legacy capability ids resolvable without exposing duplicate cards. */
  marketplaceVisible?: boolean;
}

export interface ExternalCapabilityRequirement {
  capability: string;
  label: string;
  description: string;
  providers: { id: string; name: string }[];
  mode: "one-of" | "all";
  requiredFor: string;
}

export interface ModuleSettings {
  displayName?: string;
  notifications?: boolean;
  showInSidebar?: boolean;
  allowTeam?: boolean;
  allowAutomations?: boolean;
  notes?: string;
  // module-specific (free-form)
  [key: string]: unknown;
}

export interface ModuleInterest {
  moduleId: string;
  name: string;
  email: string;
  company: string;
  notes?: string;
  createdAt: string;
}

/**
 * Catálogo comercial dos módulos: descrição, dependências e requisitos externos
 * (provedor fiscal, WhatsApp) mostrados em Configurações e no onboarding.
 *
 * F1-A1 (D18, DEC-63): este catálogo **não decide mais visibilidade**. O menu e as rotas
 * do app de empresa nascem do registro único (`src/app/modules/registry.ts`) e só a
 * permissão esconde uma tela; módulo "inativo" ou `pricing: "premium"` não escondem nada.
 * O `route` daqui é o destino do cartão do módulo; `src/app/enderecos-das-telas.test.ts` confere que a tela existe.
 */
export const MODULES: BusinessModule[] = [
  // CORE
  { id: "crm", name: "CRM", description: "Funil de vendas e oportunidades.", longDescription: "Pipeline visual de oportunidades com colunas customizáveis, automações e métricas de conversão.", category: "core", pricing: "included", status: "active", icon: KanbanSquare, route: "/crm", isCore: true, features: ["Kanban de oportunidades", "Histórico por cliente", "Conversão e perdas"] },
  { id: "contacts", name: "Contatos", description: "Base unificada de clientes e leads.", longDescription: "Centralize todos os clientes, leads e fornecedores em uma base única com tags e segmentação.", category: "core", pricing: "included", status: "active", icon: Users, route: "/dashboard/contatos", isCore: true, features: ["Cadastro completo", "Tags e segmentos", "Histórico unificado"] },
  { id: "products", name: "Produtos", description: "Catálogo de produtos e serviços.", longDescription: "Gerencie produtos, serviços, SKUs, preços e categorias.", category: "core", pricing: "included", status: "active", icon: Package, route: "/products", isCore: true, features: ["SKU", "Preço de venda e custo", "Categorias"] },
  { id: "tasks", name: "Tarefas", description: "Acompanhamento de atividades do time.", longDescription: "Crie tarefas com prioridade, responsáveis e prazos. Vincule a clientes e oportunidades.", category: "core", pricing: "included", status: "active", icon: ListChecks, route: "/dashboard/tarefas", isCore: true, features: ["Prioridade", "Prazo", "Vínculo com CRM"] },
  { id: "whatsapp", name: "WhatsApp", description: "Conexão e atendimento via WhatsApp.", longDescription: "Conecte um número, organize a fila e responda em equipe ou com a Sofia.", category: "core", pricing: "included", status: "active", icon: MessageCircle, route: "/whatsapp", isCore: true, features: ["QR Code", "Fila de atendimento", "Respostas rápidas"] },
  { id: "inbox", name: "Atendimento", description: "Conversas da equipe num só lugar.", longDescription: "Centralize conversas, responsáveis, contexto do cliente, notas internas e transferência entre Sofia e atendimento humano.", category: "core", pricing: "included", status: "active", icon: Inbox, route: "/dashboard/mensagens", isCore: true, features: ["Conversas unificadas", "Responsáveis e prazo de resposta", "Contexto do cliente"] },
  { id: "finance", name: "Financeiro", description: "Faturas, receitas e despesas.", longDescription: "Controle de faturas, recebíveis, despesas e fluxo de caixa.", category: "core", pricing: "included", status: "active", icon: CreditCard, route: "/finance", isCore: true, features: ["Faturas", "Recebíveis", "Fluxo de caixa"] },
  { id: "automations", name: "Automações", description: "Fluxos automáticos por gatilhos.", longDescription: "Crie regras simples que disparam ações ao acontecer eventos no sistema.", category: "core", pricing: "included", status: "active", icon: Workflow, isCore: true, marketplaceVisible: false, features: ["Gatilhos", "Ações", "Logs"] },
  { id: "settings", name: "Configurações", description: "Preferências da plataforma.", longDescription: "Empresa, equipe, papéis, segurança, faturamento e personalização.", category: "core", pricing: "included", status: "active", icon: Settings, route: "/settings", isCore: true, features: ["Empresa", "Equipe", "Segurança"] },

  // OPERATIONAL
  { id: "calendar", name: "Agenda", description: "Agendamentos por dia e semana.", longDescription: "Calendário de atendimentos com confirmação automática e lembretes via WhatsApp.", category: "operational", pricing: "free", status: "inactive", icon: CalendarDays, route: "/dashboard/agenda", features: ["Dia/semana", "Confirmação WhatsApp", "Lembretes"], dependencies: ["contacts"] },
  { id: "inventory", name: "Estoque", description: "Movimentações, custos e alertas.", longDescription: "Entrada e saída, ajustes, alerta de estoque mínimo e custo médio.", category: "operational", pricing: "free", status: "inactive", icon: Boxes, route: "/inventory", features: ["Entrada/saída", "Alerta mínimo", "Custo médio"], dependencies: ["products"] },
  { id: "pos", name: "PDV / Frente de Caixa", description: "Vendas presenciais e fechamento.", longDescription: "Abertura e fechamento de caixa, carrinho, formas de pagamento e cupom.", category: "operational", pricing: "premium", status: "premium", icon: ScanLine, route: "/pos", features: ["Carrinho", "PIX/Dinheiro/Cartão", "Fechamento"], dependencies: ["products", "finance"] },
  { id: "purchases", name: "Compras", description: "Pedidos a fornecedores.", longDescription: "Gestão de pedidos de compra, recebimento e contas a pagar.", category: "operational", pricing: "free", status: "inactive", icon: ShoppingCart, route: "/compras", features: ["Fornecedores", "Pedidos", "Recebimento"], dependencies: ["inventory", "finance"] },
  { id: "documents", name: "Arquivos e Documentos", description: "Repositório, versões e compartilhamento.", longDescription: "Centralize arquivos, propostas e documentos por cliente. Para criar contratos use Gestão de Contratos.", category: "operational", pricing: "free", status: "inactive", icon: FileText, route: "/documentos", features: ["Upload", "Versão", "Compartilhamento"] },
  { id: "contracts", name: "Gestão de Contratos", description: "Modelos, geração e ciclo contratual.", longDescription: "Crie modelos, gere contratos e acompanhe seu ciclo, sem duplicar o repositório de arquivos.", category: "operational", pricing: "premium", status: "premium", icon: FileSignature, route: "/contratos", features: ["Modelos", "Geração", "Ciclo contratual"], dependencies: ["contacts"] },
  { id: "reports", name: "Relatórios", description: "Indicadores e exportações.", longDescription: "Dashboards e exportações de vendas, CRM, financeiro e estoque.", category: "operational", pricing: "free", status: "inactive", icon: BarChart3, route: "/relatorios", features: ["Vendas", "CRM", "Financeiro"] },
  { id: "fiscal", name: "Fiscal / Notas Fiscais", description: "Emissão de NF-e, NFS-e e NFC-e pela Focus NFe.", longDescription: "Conecte a conta Focus NFe da empresa e emita documentos com confirmação real do provedor. O DZ23 valida os dados, mantém idempotência, consulta o processamento e nunca simula autorização.", category: "operational", pricing: "free", status: "inactive", icon: Receipt, route: "/fiscal", features: ["NF-e, NFS-e, NFC-e", "Emissão pela Focus NFe", "Emissão a partir de vendas e serviços", "Consulta, XML/DANFE e cancelamento", "Histórico auditado"], dependencies: ["products", "finance"], externalRequirements: [{ capability: "fiscal-issuance", label: "Emissão fiscal", description: "Conecte e valide a conta Focus NFe da empresa.", providers: [{ id: "focus_nfe", name: "Focus NFe" }], mode: "all", requiredFor: "emitir notas com valor fiscal" }] },
  { id: "financial-docs", name: "Documentos Financeiros", description: "Recibos, NPs, confissões de dívida e termos de quitação.", longDescription: "Crie recibos, notas promissórias, confissões de dívida, contratos de parcelamento e termos de quitação. Documentos operacionais — não substituem aconselhamento jurídico.", category: "operational", pricing: "free", status: "inactive", icon: FileCheck2, route: "/documentos-financeiros", features: ["Recibos", "Nota promissória", "Confissão de dívida", "Termo de quitação", "Parcelamento"], dependencies: ["contacts"] },
  { id: "api-dev", name: "API & Desenvolvedores", description: "API REST, webhooks, logs e documentação.", longDescription: "Plataforma de desenvolvedores: crie chaves de integração (de teste ou para dados reais), assine webhooks, consulte logs, leia a documentação dos endpoints e teste no playground.", category: "operational", pricing: "free", status: "inactive", icon: Code2, route: "/developers", features: ["Chaves de integração", "Webhooks", "Registros", "Documentação", "Testador", "SDKs"] },


  // AI
  { id: "sofia-ai", name: "Sofia IA", description: "Sugestões inteligentes contextuais.", longDescription: "Assistente que analisa dados e sugere ações para vendas, atendimento e operação.", category: "ai", pricing: "included", status: "active", icon: Bot, route: "/sofia", isCore: true, features: ["Sugestões", "Análise de dados", "Resumo de leads"] },
  { id: "knowledge-base", name: "Base de Conhecimento", description: "Treine a Sofia com seu conteúdo.", longDescription: "Suba documentos e textos para a Sofia responder com base no seu negócio.", category: "ai", pricing: "premium", status: "premium", icon: BookOpen, route: "/base-conhecimento", features: ["Documentos", "FAQs", "Treinamento"], dependencies: ["sofia-ai"] },
  { id: "agents", name: "Agentes", description: "Agentes especializados de IA.", longDescription: "Configure agentes com personalidade e escopo por área (vendas, suporte, financeiro).", category: "ai", pricing: "premium", status: "premium", icon: Users2, route: "/agentes", features: ["Vários agentes", "Escopo", "Tom de voz"], dependencies: ["sofia-ai"] },
];

export const SEGMENT_RECOMMENDATIONS: Record<BusinessSegment, string[]> = {
  servicos: ["calendar", "contacts", "whatsapp", "contracts", "finance", "fiscal"],
  comercio: ["products", "inventory", "pos", "purchases", "finance", "whatsapp", "fiscal"],
  servicos_e_comercio: ["products", "inventory", "pos", "calendar", "finance", "whatsapp", "fiscal"],
  outro: [],
};

const KNOWN_MODULE_IDS = new Set(MODULES.map((module) => module.id));

/** Verdadeiro só para ids do catálogo atual; ids de módulos que saíram do produto são desconhecidos. */
export function isKnownModuleId(id: string): boolean {
  return KNOWN_MODULE_IDS.has(id);
}

/** Estado salvo de um módulo, como vem do armazenamento local ou do backend. */
export interface StoredModuleState {
  moduleId: string;
  enabled: boolean;
}

/** Converte estados salvos num mapa de ativos, descartando módulos que não existem mais. */
export function hydrateModuleStates(records: readonly StoredModuleState[]): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const record of records) {
    if (!isKnownModuleId(record.moduleId)) continue;
    if (record.enabled) next[record.moduleId] = true;
  }
  return next;
}

function withoutUnknownModules<T>(map: Record<string, T> | undefined): Record<string, T> {
  return Object.fromEntries(Object.entries(map ?? {}).filter(([id]) => isKnownModuleId(id)));
}

interface State {
  active: Record<string, boolean>;
  settings: Record<string, ModuleSettings>;
  interests: ModuleInterest[];
  toggle: (id: string) => void;
  activate: (id: string) => void;
  deactivate: (id: string) => void;
  isActive: (id: string) => boolean;
  configureModule: (id: string, patch: ModuleSettings) => void;
  registerInterest: (interest: Omit<ModuleInterest, "createdAt">) => void;
  activateRecommended: (
    segment: BusinessSegment,
    canActivate?: (module: BusinessModule) => boolean,
  ) => string[];
  deactivateAllOptional: () => void;
  resetModules: () => void;
  missingDependencies: (id: string) => string[];
  activateWithDependencies: (id: string) => void;
  /** Aplica estados salvos sobre os módulos padrão; ids desconhecidos são ignorados. */
  hydrate: (records: readonly StoredModuleState[]) => void;
}

/**
 * DEC-34: todos os módulos da v1 nascem ativos; quem limita é o plano. Só um módulo "em breve"
 * fica de fora. A empresa ainda pode desligar um módulo opcional.
 */
export function defaultActiveModules(): Record<string, boolean> {
  return MODULES.reduce<Record<string, boolean>>((acc, m) => {
    if (m.isCore || m.status !== "coming-soon") acc[m.id] = true;
    return acc;
  }, {});
}

const initialActive = defaultActiveModules();

export const useModulesStore = create<State>()(
  persist(
    (set, get) => ({
      active: initialActive,
      settings: {},
      interests: [],

      toggle: (id) => {
        const m = MODULES.find((x) => x.id === id);
        if (!m) return;
        if (get().active[id]) get().deactivate(id);
        else get().activate(id);
      },

      activate: (id) => {
        const m = MODULES.find((x) => x.id === id);
        if (!m || m.status === "coming-soon") return;
        set((s) => ({ active: { ...s.active, [id]: true } }));
      },

      deactivate: (id) => {
        const m = MODULES.find((x) => x.id === id);
        if (!m || m.isCore) return;
        set((s) => {
          const next = { ...s.active };
          next[id] = false;
          return { active: next };
        });
      },

      isActive: (id) => !!get().active[id],

      configureModule: (id, patch) =>
        set((s) => ({
          settings: { ...s.settings, [id]: { ...(s.settings[id] ?? {}), ...patch } },
        })),

      registerInterest: (interest) =>
        set((s) => ({
          interests: [
            ...s.interests,
            { ...interest, createdAt: new Date().toISOString() },
          ],
        })),

      activateRecommended: (segment, canActivate) => {
        const ids = SEGMENT_RECOMMENDATIONS[segment] ?? [];
        const activated: string[] = [];
        const toActivate = new Set<string>();
        const visit = (id: string): boolean => {
          if (toActivate.has(id)) return true;
          const m = MODULES.find((x) => x.id === id);
          if (!m || m.status === "coming-soon") return false;
          if (canActivate && !canActivate(m)) return false;
          const dependenciesOk = (m.dependencies ?? []).every(visit);
          if (!dependenciesOk) return false;
          toActivate.add(id);
          return true;
        };
        ids.forEach(visit);
        set((s) => {
          const next = { ...s.active };
          toActivate.forEach((id) => {
            if (!next[id]) {
              next[id] = true;
              activated.push(id);
            }
          });
          return { active: next };
        });
        return activated;
      },

      deactivateAllOptional: () =>
        set((s) => {
          const next = { ...s.active };
          MODULES.forEach((m) => {
            if (!m.isCore) next[m.id] = false;
          });
          return { active: next };
        }),

      resetModules: () => set({ active: initialActive, settings: {} }),

      missingDependencies: (id) => {
        const m = MODULES.find((x) => x.id === id);
        if (!m?.dependencies) return [];
        return m.dependencies.filter((dep) => !get().active[dep]);
      },

      activateWithDependencies: (id) => {
        const m = MODULES.find((x) => x.id === id);
        if (!m) return;
        const deps = get().missingDependencies(id);
        set((s) => {
          const next = { ...s.active };
          deps.forEach((d) => {
            const dm = MODULES.find((x) => x.id === d);
            if (dm && dm.status !== "coming-soon") next[d] = true;
          });
          if (m.status !== "coming-soon") next[id] = true;
          return { active: next };
        });
      },

      hydrate: (records) =>
        set(() => {
          const next = { ...initialActive };
          for (const record of records) {
            const module = MODULES.find((x) => x.id === record.moduleId);
            if (!module || module.isCore) continue;
            next[module.id] = record.enabled;
          }
          return { active: next };
        }),
    }),
    {
      name: "sofia_os_modules",
      storage: tenantStorage,
      // Instalações antigas guardam ids de módulos removidos (segmentos, crédito, portais).
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<Pick<State, "active" | "settings" | "interests">>;
        return {
          ...current,
          active: { ...current.active, ...withoutUnknownModules(saved.active) },
          settings: withoutUnknownModules(saved.settings),
          interests: (saved.interests ?? []).filter((interest) => isKnownModuleId(interest.moduleId)),
        };
      },
    },
  ),
);

export function getModule(id: string): BusinessModule | undefined {
  return MODULES.find((m) => m.id === id);
}

registerTenantStore(useModulesStore);
