/**
 * A matriz comercial oficial do DZ23. Fonte única.
 *
 * Antes existiam cinco cópias parciais e divergentes da mesma ideia:
 *   - billing-plan.catalog.ts        (quais direitos cada plano liga)
 *   - in-memory-billing.repository.ts (as mesmas quinze regras, à mão)
 *   - workspace-module-catalog.ts     (módulo → direito, no backend)
 *   - licenseFeatures.ts              (módulo → direito, no frontend)
 *   - features/billing/catalog.ts     (o que a página de preços promete)
 *
 * Elas discordavam. O Starter era anunciado com WhatsApp e entregue sem;
 * Relatórios era vendido no Professional e liberado só no Business; Financeiro,
 * Marketplace, PDV e API eram vendidos como Business e liberados para todos.
 *
 * Este arquivo é a única declaração. Todo o resto deriva dele.
 * Só depende de billing-cycle.ts (também sem dependências): é importado pelo backend (build inclui `shared/`) e pelo
 * frontend (alias `@matrix`).
 */

// O ciclo de cobrança vem de um arquivo próprio e sai daqui também, porque o
// frontend só enxerga `backend/shared` por este arquivo (alias `@matrix`).
export { BILLING_CYCLES, normalizeBillingCycle } from './billing-cycle.js';
export type { BillingCycle } from './billing-cycle.js';
export { LEGAL_DOCUMENT_VERSIONS } from './legal-versions.js';

export const PLAN_CODES = ['starter', 'professional', 'business', 'enterprise'] as const;
export type PlanCode = (typeof PLAN_CODES)[number];

/**
 * Preço de cada plano, em centavos, por ciclo (D7). Fonte única: a API publica
 * estes valores em GET /api/billing/plans, a landing e o checkout mostram o que
 * a API devolveu, e `billing:matrix:proof` confere o catálogo contra eles.
 * Os valores precisam bater com os preços cadastrados no Stripe.
 */
export type PlanPriceCents = { readonly monthly: number; readonly sixMonth: number; readonly yearly: number };

/**
 * DEC-67 (dona, 2026-11-30): semestral ~15% e anual 30% mais baratos que as
 * mensalidades somadas. Os valores são redondos no equivalente mensal
 * (semestral 127,90/212,40/339,90/509,90; anual 104,90/174,90/279,90/419,90).
 */
export const PLAN_PRICES_CENTS: Readonly<Record<PlanCode, PlanPriceCents>> = {
  starter: { monthly: 14990, sixMonth: 76740, yearly: 125880 },
  professional: { monthly: 24990, sixMonth: 127440, yearly: 209880 },
  business: { monthly: 39990, sixMonth: 203940, yearly: 335880 },
  enterprise: { monthly: 59990, sixMonth: 305940, yearly: 503880 },
};

const CYCLE_MONTHS: Readonly<Record<keyof PlanPriceCents, number>> = { monthly: 1, sixMonth: 6, yearly: 12 };

/** Quanto o ciclo sai por mês, em centavos (o total do ciclo dividido pelos meses). */
export function planMonthlyEquivalentCents(code: PlanCode, cycle: keyof PlanPriceCents): number {
  return Math.round(PLAN_PRICES_CENTS[code][cycle] / CYCLE_MONTHS[cycle]);
}

/** Economia do anual sobre 12 mensalidades, em centavos. */
export function planAnnualSavingsCents(code: PlanCode): number {
  const prices = PLAN_PRICES_CENTS[code];
  return prices.monthly * 12 - prices.yearly;
}

/**
 * Nome que o cliente vê (DEC-67). As chaves internas (`starter`…`enterprise`)
 * continuam em banco, Stripe, variáveis de ambiente e código; só o texto muda.
 */
export const PLAN_DISPLAY_NAMES: Readonly<Record<PlanCode, string>> = {
  starter: 'Essencial',
  professional: 'Controle',
  business: 'Avançado',
  enterprise: 'Performance',
};

export function planDisplayName(code: PlanCode): string {
  return PLAN_DISPLAY_NAMES[code];
}

/**
 * Faixa de faturamento anual de cada plano (DEC-67), em reais. É METADADO para
 * mostrar ao cliente e recomendar o plano: o dono declara o faturamento e
 * escolhe o plano que quiser. Nada no servidor bloqueia uso por faturamento.
 * O teto é inclusivo (R$ 81 mil exatos ainda é Essencial).
 */
export type PlanRevenueBand = {
  readonly minAnnualRevenueBrl: number;
  readonly maxAnnualRevenueBrl: number | null;
  readonly label: string;
};

export const PLAN_REVENUE_BANDS: Readonly<Record<PlanCode, PlanRevenueBand>> = {
  starter: { minAnnualRevenueBrl: 0, maxAnnualRevenueBrl: 81_000, label: 'até R$ 81 mil/ano' },
  professional: { minAnnualRevenueBrl: 81_000, maxAnnualRevenueBrl: 360_000, label: 'R$ 81 mil a R$ 360 mil/ano' },
  business: { minAnnualRevenueBrl: 360_000, maxAnnualRevenueBrl: 1_500_000, label: 'R$ 360 mil a R$ 1,5 mi/ano' },
  enterprise: { minAnnualRevenueBrl: 1_500_000, maxAnnualRevenueBrl: null, label: 'acima de R$ 1,5 mi/ano' },
};

/** Plano recomendado para o faturamento anual declarado (reais). Só recomenda; `null` se o valor é inválido. */
export function recommendPlanByAnnualRevenue(annualRevenueBrl: number): PlanCode | null {
  if (!Number.isFinite(annualRevenueBrl) || annualRevenueBrl < 0) return null;
  return PLAN_CODES.find((code) => {
    const max = PLAN_REVENUE_BANDS[code].maxAnnualRevenueBrl;
    return max === null || annualRevenueBrl <= max;
  }) ?? null;
}

/** Atalhos de faixa, para a matriz se ler como a tabela de preços. */
const TODOS: readonly PlanCode[] = PLAN_CODES;
const SO_ENTERPRISE: readonly PlanCode[] = ['enterprise'];

export type PlanLimitKey =
  | 'users' | 'companies' | 'whatsappNumbers'
  | 'fiscalDocumentsPerMonth' | 'sofiaMessagesPerMonth' | 'storageGb';

/** Valor de limite que significa "sem limite" (uso justo). */
export const UNLIMITED = -1;

/**
 * Os limites de cada plano (D18). Fonte única.
 *
 * Todas as funções estão em todos os planos; o que muda é a quantidade:
 * usuários, empresas, números de WhatsApp, notas fiscais por mês, mensagens da
 * Sofia por mês e armazenamento. `-1` (UNLIMITED) = sem limite, uso justo.
 * O contador da empresa não conta em `users` (ver SEAT_EXEMPT_ROLES).
 * Usuários 1/2/5/15 desde a DEC-67; os outros limites seguem os de D18.
 */
export const PLAN_LIMITS: Readonly<Record<PlanCode, Readonly<Record<PlanLimitKey, number>>>> = {
  starter: {
    users: 1, companies: 1, whatsappNumbers: 1,
    fiscalDocumentsPerMonth: 50, sofiaMessagesPerMonth: 100, storageGb: 5,
  },
  professional: {
    users: 2, companies: 1, whatsappNumbers: 1,
    fiscalDocumentsPerMonth: 200, sofiaMessagesPerMonth: 500, storageGb: 20,
  },
  business: {
    users: 5, companies: 3, whatsappNumbers: 3,
    fiscalDocumentsPerMonth: 1_000, sofiaMessagesPerMonth: 2_000, storageGb: 100,
  },
  enterprise: {
    users: 15, companies: 10, whatsappNumbers: 10,
    fiscalDocumentsPerMonth: UNLIMITED, sofiaMessagesPerMonth: 5_000, storageGb: 500,
  },
};

/** Papéis que não ocupam vaga de usuário no plano (D18: o contador não conta). */
export const SEAT_EXEMPT_ROLES: readonly string[] = ['accountant'];

export function countsTowardUserLimit(role: string): boolean {
  return !SEAT_EXEMPT_ROLES.includes(role);
}

/** Teste grátis (D19): 14 dias, sem exigir cartão. */
export const TRIAL_DAYS = 14;

export type FeatureDefinition = {
  /** Chave do direito, como gravada em plan_features e lida pelas guardas. */
  readonly key: string;
  /** Nome comercial, o mesmo que aparece na página de preços. */
  readonly label: string;
  /** Os planos que comercializam este recurso. */
  readonly plans: readonly PlanCode[];
  /** Módulos do produto cujo acesso este direito governa. */
  readonly modules: readonly string[];
  /** Limite numérico associado, quando a diferenciação é por volume. */
  readonly limitKey?: PlanLimitKey;
  /**
   * Limite fixo para recursos que são uma unidade, não um volume: vale este
   * número quando o plano vende o recurso, e zero quando não vende.
   */
  readonly unitLimit?: number;
};

export const FEATURE_MATRIX: readonly FeatureDefinition[] = [
  // D18: todas as funções em todos os planos. A diferenciação é só por limite
  // explícito (PLAN_LIMITS); nada do financeiro ou do fiscal fica atrás de plano.
  { key: 'workspace.core', label: 'Espaço de trabalho', plans: TODOS,
    modules: ['dashboard', 'contacts', 'crm', 'products', 'inbox', 'calendar', 'tasks', 'projects', 'settings', 'plans'] },
  { key: 'companies.context', label: 'Multiempresa', plans: TODOS, modules: [], limitKey: 'companies' },
  { key: 'users.seats', label: 'Usuários', plans: TODOS, modules: [], limitKey: 'users' },
  { key: 'storage.core', label: 'Armazenamento', plans: TODOS, modules: [], limitKey: 'storageGb' },
  { key: 'whatsapp.evolution', label: 'WhatsApp Multiatendimento', plans: TODOS,
    modules: ['whatsapp', 'whatsapp-providers'], limitKey: 'whatsappNumbers' },
  { key: 'fiscal.documents', label: 'Notas fiscais', plans: TODOS, modules: [], limitKey: 'fiscalDocumentsPerMonth' },
  { key: 'integrations.core', label: 'Integrações', plans: TODOS, modules: ['integrations'] },
  { key: 'automations.core', label: 'Automações prontas (cobrança, lembretes)', plans: TODOS, modules: ['automations'] },
  { key: 'sofia.ai', label: 'Sofia IA', plans: TODOS,
    modules: ['sofia', 'sofia-ai', 'agents', 'auto-service'], limitKey: 'sofiaMessagesPerMonth' },
  { key: 'sofia.memory', label: 'Memória da Sofia', plans: TODOS, modules: ['knowledge-base'] },
  { key: 'analytics.advanced', label: 'Relatórios', plans: TODOS, modules: ['reports'] },
  { key: 'modules.premium', label: 'Contratos', plans: TODOS, modules: ['contracts'] },
  { key: 'modules.business', label: 'Financeiro e Frente de caixa', plans: TODOS, modules: ['finance', 'pos'] },
  { key: 'api.public', label: 'API pública', plans: TODOS, modules: ['api-dev', 'developers'] },

  // Enterprise: suporte prioritário (D18) — atendimento, não função do sistema.
  { key: 'support.priority', label: 'Suporte prioritário', plans: SO_ENTERPRISE, modules: [] },
];

export type FeatureKey = string;

/** Qual direito governa este módulo. */
const MODULE_TO_FEATURE: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    FEATURE_MATRIX.flatMap((feature) => feature.modules.map((moduleId) => [moduleId, feature.key])),
  ),
);

export function featureForModule(moduleId: string | undefined): string | undefined {
  return moduleId ? MODULE_TO_FEATURE[moduleId] : undefined;
}

export function moduleFeatureMap(): Readonly<Record<string, string>> {
  return MODULE_TO_FEATURE;
}

/** O plano comercializa este recurso? Base de toda decisão de acesso. */
export function planSellsFeature(plan: string, featureKey: string): boolean {
  const feature = FEATURE_MATRIX.find((item) => item.key === featureKey);
  return feature ? feature.plans.includes(plan as PlanCode) : false;
}

export function featureDefinition(featureKey: string): FeatureDefinition | undefined {
  return FEATURE_MATRIX.find((item) => item.key === featureKey);
}

/** Os planos que vendem o módulo — usado pela página de preços e pelos testes. */
export function plansForModule(moduleId: string): readonly PlanCode[] {
  const key = featureForModule(moduleId);
  const feature = key ? featureDefinition(key) : undefined;
  return feature?.plans ?? [];
}
