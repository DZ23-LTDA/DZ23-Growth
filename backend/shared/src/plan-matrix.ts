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

export const PLAN_PRICES_CENTS: Readonly<Record<PlanCode, PlanPriceCents>> = {
  starter: { monthly: 7990, sixMonth: 40749, yearly: 67116 },
  professional: { monthly: 10990, sixMonth: 56049, yearly: 92316 },
  business: { monthly: 16450, sixMonth: 83895, yearly: 138180 },
  enterprise: { monthly: 21990, sixMonth: 112149, yearly: 184716 },
};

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
 */
export const PLAN_LIMITS: Readonly<Record<PlanCode, Readonly<Record<PlanLimitKey, number>>>> = {
  starter: {
    users: 2, companies: 1, whatsappNumbers: 1,
    fiscalDocumentsPerMonth: 50, sofiaMessagesPerMonth: 100, storageGb: 5,
  },
  professional: {
    users: 5, companies: 1, whatsappNumbers: 1,
    fiscalDocumentsPerMonth: 200, sofiaMessagesPerMonth: 500, storageGb: 20,
  },
  business: {
    users: 15, companies: 3, whatsappNumbers: 3,
    fiscalDocumentsPerMonth: 1_000, sofiaMessagesPerMonth: 2_000, storageGb: 100,
  },
  enterprise: {
    users: 50, companies: 10, whatsappNumbers: 10,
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
