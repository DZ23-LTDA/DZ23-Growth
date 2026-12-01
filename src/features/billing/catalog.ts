/**
 * Catálogo oficial de planos DZ23.
 *
 * Fonte única lida pelo `SubscriptionProvider`, tabela de comparação,
 * feature flags e configurador. Nada de valores hardcoded fora daqui.
 */

import {
  PLAN_DISPLAY_NAMES,
  PLAN_LIMITS,
  PLAN_PRICES_CENTS,
  PLAN_REVENUE_BANDS,
  TRIAL_DAYS,
  UNLIMITED,
  plansForModule,
  type PlanCode,
} from "@matrix";

/** Recomendação por faturamento anual declarado (DEC-67). Só sugere; não bloqueia. */
export { recommendPlanByAnnualRevenue } from "@matrix";

import type {
  FeatureFlag,
  PlanFeature,
  SubscriptionPlan,
  SubscriptionPlanId,
} from "@/types/subscription";

export const SIX_MONTH_DISCOUNT = 0.15; // 15%
export const YEARLY_DISCOUNT = 0.3; // 30%

function priceWithCycles(monthly: number | null, sixMonthTotal: number | null, yearlyTotal: number | null) {
  if (monthly === null || monthly === 0) {
    return {
      monthly,
      yearlyMonthly: monthly === 0 ? 0 : null,
      yearlyTotal: monthly === 0 ? 0 : yearlyTotal,
      sixMonthTotal: monthly === 0 ? 0 : sixMonthTotal,
      sixMonthMonthly: monthly === 0 ? 0 : null,
      sixMonthDiscount: monthly ? SIX_MONTH_DISCOUNT : 0,
      yearlyDiscount: monthly ? YEARLY_DISCOUNT : 0,
    };
  }
  const resolvedSixMonthTotal = sixMonthTotal ?? Math.round(monthly * 6 * (1 - SIX_MONTH_DISCOUNT) * 100) / 100;
  const resolvedYearlyTotal = yearlyTotal ?? Math.round(monthly * 12 * (1 - YEARLY_DISCOUNT) * 100) / 100;
  return {
    monthly,
    yearlyMonthly: resolvedYearlyTotal / 12,
    yearlyTotal: resolvedYearlyTotal,
    sixMonthTotal: resolvedSixMonthTotal,
    sixMonthMonthly: resolvedSixMonthTotal / 6,
    sixMonthDiscount: SIX_MONTH_DISCOUNT,
    yearlyDiscount: YEARLY_DISCOUNT,
  };
}

/** Preço lido da matriz comercial (centavos → reais). Nada de literal aqui. */
function priceFromMatrix(code: PlanCode) {
  const cents = PLAN_PRICES_CENTS[code];
  return priceWithCycles(cents.monthly / 100, cents.sixMonth / 100, cents.yearly / 100);
}

/**
 * D18: todas as funções em todos os planos; muda só a quantidade. Os módulos
 * e as bandeiras são os mesmos para os quatro — o que diferencia é PLAN_LIMITS.
 */
const ALL_MODULES = [
  "crm",
  "agenda",
  "contacts",
  "whatsapp",
  "sofia",
  "automations",
  "contracts",
  "integrations",
  "dashboards",
  "reports",
  "documents",
  "pdv",
  "inventory",
  "finance",
  "financial-docs",
  "api",
  "multi-company",
  "team",
  "audit",
];

const ALL_FLAGS: Partial<Record<FeatureFlag, boolean>> = {
  "pwa.enabled": true,
  "push.enabled": true,
  "offline.enabled": true,
  "backup.enabled": true,
  "lgpd.enabled": true,
  "audit.enabled": true,
  "crm.enabled": true,
  "agenda.enabled": true,
  "whatsapp.enabled": true,
  "sofia.enabled": true,
  "automation.enabled": true,
  "contracts.enabled": true,
  "integrations.enabled": true,
  "dashboards.enabled": true,
  "reports.enabled": true,
  "documents.enabled": true,
  "pdv.enabled": true,
  "inventory.enabled": true,
  "finance.enabled": true,
  "api.enabled": true,
  "multi_company.enabled": true,
  "team.enabled": true,
};

const pt = (value: number) => value.toLocaleString("pt-BR");
const plural = (value: number, um: string, varios: string) => `${pt(value)} ${value === 1 ? um : varios}`;

/** Destaques do card lidos da matriz — nunca um número escrito à mão. */
function highlightsFromLimits(code: PlanCode): string[] {
  const l = PLAN_LIMITS[code];
  return [
    plural(l.users, "usuário", "usuários"),
    plural(l.companies, "empresa", "empresas"),
    plural(l.whatsappNumbers, "número de WhatsApp", "números de WhatsApp"),
    l.fiscalDocumentsPerMonth === UNLIMITED
      ? "Notas fiscais sem limite (uso justo)"
      : `${pt(l.fiscalDocumentsPerMonth)} notas fiscais/mês`,
    `${pt(l.sofiaMessagesPerMonth)} mensagens da Sofia/mês`,
  ];
}

function limitsFromMatrix(code: PlanCode): SubscriptionPlan["limits"] {
  const l = PLAN_LIMITS[code];
  // Contatos, automações e chamadas de API não têm limite no servidor (D18):
  // ficam nulos porque são de fato irrestritos.
  return { seats: l.users, companies: l.companies, contacts: null, automations: null, apiCallsPerMonth: null, storageGb: l.storageGb };
}

const TRIAL_TAGLINE = `Use tudo por ${TRIAL_DAYS} dias grátis, sem cartão.`;

export const PLANS_CATALOG: SubscriptionPlan[] = [
  {
    id: "starter",
    name: PLAN_DISPLAY_NAMES.starter,
    revenueBand: PLAN_REVENUE_BANDS.starter.label,
    emoji: "⭐",
    tagline: `${TRIAL_TAGLINE} Para quem está começando.`,
    price: priceFromMatrix("starter"),
    highlights: highlightsFromLimits("starter"),
    modules: ALL_MODULES,
    limits: limitsFromMatrix("starter"),
    flags: { ...ALL_FLAGS },
    recommendedSeats: { min: 1, max: PLAN_LIMITS.starter.users },
    cta: `Testar grátis por ${TRIAL_DAYS} dias`,
  },
  {
    id: "professional",
    name: PLAN_DISPLAY_NAMES.professional,
    revenueBand: PLAN_REVENUE_BANDS.professional.label,
    emoji: "🚀",
    tagline: `${TRIAL_TAGLINE} Para times em crescimento.`,
    price: priceFromMatrix("professional"),
    highlights: highlightsFromLimits("professional"),
    modules: ALL_MODULES,
    limits: limitsFromMatrix("professional"),
    flags: { ...ALL_FLAGS },
    recommendedSeats: { min: PLAN_LIMITS.starter.users + 1, max: PLAN_LIMITS.professional.users },
    cta: `Assinar ${PLAN_DISPLAY_NAMES.professional}`,
    popular: true,
  },
  {
    id: "business",
    name: PLAN_DISPLAY_NAMES.business,
    revenueBand: PLAN_REVENUE_BANDS.business.label,
    emoji: "🏢",
    tagline: `${TRIAL_TAGLINE} Para mais de uma empresa e mais volume.`,
    price: priceFromMatrix("business"),
    highlights: highlightsFromLimits("business"),
    modules: ALL_MODULES,
    limits: limitsFromMatrix("business"),
    flags: { ...ALL_FLAGS },
    recommendedSeats: { min: PLAN_LIMITS.professional.users + 1, max: PLAN_LIMITS.business.users },
    cta: `Assinar ${PLAN_DISPLAY_NAMES.business}`,
  },
  {
    id: "enterprise",
    name: PLAN_DISPLAY_NAMES.enterprise,
    revenueBand: PLAN_REVENUE_BANDS.enterprise.label,
    emoji: "🏛",
    tagline: `${TRIAL_TAGLINE} Volume alto e suporte prioritário.`,
    price: priceFromMatrix("enterprise"),
    highlights: [...highlightsFromLimits("enterprise"), "Suporte prioritário"],
    modules: ALL_MODULES,
    limits: limitsFromMatrix("enterprise"),
    flags: { ...ALL_FLAGS, "sofia.corporate": true },
    recommendedSeats: { min: PLAN_LIMITS.business.users + 1, max: PLAN_LIMITS.enterprise.users },
    cta: `Assinar ${PLAN_DISPLAY_NAMES.enterprise}`,
  },
];

export const PLAN_BY_ID: Record<SubscriptionPlanId, SubscriptionPlan> = PLANS_CATALOG.reduce(
  (acc, p) => {
    acc[p.id] = p;
    return acc;
  },
  {} as Record<SubscriptionPlanId, SubscriptionPlan>,
);

/* -------------------------------------------------------------------------- */
/* Matriz de comparação                                                        */
/* -------------------------------------------------------------------------- */

type A = "included" | "premium" | "enterprise" | "not_included";
const row = (
  id: string,
  label: string,
  group: string,
  s: A,
  p: A,
  b: A,
  e: A,
  hint?: string,
): PlanFeature => ({
  id,
  label,
  group,
  hint,
  availability: { starter: s, professional: p, business: b, enterprise: e },
});

/**
 * Linha derivada da matriz comercial: a disponibilidade vem de quais planos
 * vendem o módulo, não de quatro literais escritos à mão.
 *
 * Toda linha que corresponde a um módulo do produto usa esta forma. Foi assim
 * que o Starter passou a ser anunciado com WhatsApp enquanto o backend o
 * entregava desligado — a tabela e o catálogo de direitos eram declarações
 * independentes uma da outra.
 */
const rowFromMatrix = (
  id: string,
  label: string,
  group: string,
  moduleId: string,
  overrides: Partial<Record<PlanCode, A>> = {},
  hint?: string,
): PlanFeature => {
  const sold = new Set(plansForModule(moduleId));
  const cell = (plan: PlanCode): A => overrides[plan] ?? (sold.has(plan) ? "included" : "not_included");
  return {
    id,
    label,
    group,
    hint,
    availability: {
      starter: cell("starter"),
      professional: cell("professional"),
      business: cell("business"),
      enterprise: cell("enterprise"),
    },
  };
};

export const COMPARISON_FEATURES: PlanFeature[] = [
  // D18: toda função em todo plano. As linhas de módulo continuam derivadas da
  // matriz, para a tabela não voltar a divergir do que o servidor libera.
  // CRM & Atendimento
  rowFromMatrix("crm", "CRM & Funil", "CRM & Atendimento", "crm"),
  rowFromMatrix("agenda", "Agenda", "CRM & Atendimento", "calendar"),
  rowFromMatrix("whatsapp", "WhatsApp Multiatendimento", "CRM & Atendimento", "whatsapp", {}, "Quantidade de números conforme o plano"),
  rowFromMatrix("sofia", "Sofia IA", "CRM & Atendimento", "sofia", {}, "Mensagens por mês conforme o plano"),

  // Vendas & Operação
  rowFromMatrix("pdv", "Frente de caixa (PDV)", "Vendas & Operação", "pos"),
  row("inventory", "Estoque", "Vendas & Operação", "included", "included", "included", "included"),
  rowFromMatrix("contracts", "Contratos", "Vendas & Operação", "contracts"),

  // Financeiro & Fiscal
  rowFromMatrix("finance", "Financeiro", "Financeiro & Fiscal", "finance"),
  row("fiscal", "Notas fiscais", "Financeiro & Fiscal", "included", "included", "included", "included", "Quantidade por mês conforme o plano"),

  // Automação & Integrações
  // O motor nativo roda sem tela própria: cobrança de vencidos, lembrete de
  // compromisso, retorno de lead e renovação de contrato (automation.scheduler).
  // Por isso a linha descreve o que ele faz, sem prometer um construtor.
  rowFromMatrix("automations", "Automações prontas (cobrança, lembretes)", "Automação & Integrações", "automations"),
  rowFromMatrix("integrations", "Integrações (Google, WhatsApp, Focus NFe)", "Automação & Integrações", "integrations"),

  // Dados & API
  rowFromMatrix("reports", "Relatórios", "Dados & API", "reports"),
  rowFromMatrix("api", "API pública", "Dados & API", "api-dev"),

  // Plataforma
  row("multi_company", "Multiempresa", "Plataforma", "included", "included", "included", "included", "Quantidade de empresas conforme o plano"),
  row("team", "Gestão de Equipe", "Plataforma", "included", "included", "included", "included"),

  // Confiança
  row("lgpd", "LGPD", "Confiança", "included", "included", "included", "included"),
  row("audit", "Auditoria", "Confiança", "included", "included", "included", "included"),
  row("backup", "Backup automático", "Confiança", "included", "included", "included", "included"),
  row("sla", "Suporte prioritário", "Confiança", "not_included", "not_included", "not_included", "enterprise"),

  // Acesso
  row("pwa", "Instalável no celular (PWA)", "Acesso", "included", "included", "included", "included"),
];

export const COMPARISON_GROUPS = Array.from(
  new Set(COMPARISON_FEATURES.map((f) => f.group)),
);

/** Recursos garantidos em todos os planos — bloco "Todos incluem". */
export const ALL_PLANS_INCLUDE = [
  `${TRIAL_DAYS} dias grátis, sem cartão`,
  "SSL",
  "Backup",
  "PWA",
  "Dark Mode",
  "Atualizações contínuas",
  "Segurança & LGPD",
  "Auditoria",
];

/** Configurador — recomendação por número de colaboradores. */
export function recommendPlanBySeats(seats: number): SubscriptionPlanId {
  // Faixas lidas da matriz (D18), não números soltos.
  if (seats <= PLAN_LIMITS.starter.users) return "starter";
  if (seats <= PLAN_LIMITS.professional.users) return "professional";
  if (seats <= PLAN_LIMITS.business.users) return "business";
  return "enterprise";
}
