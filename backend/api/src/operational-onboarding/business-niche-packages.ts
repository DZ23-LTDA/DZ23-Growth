import { workspaceModuleDependencies } from '../workspace-records/workspace-module-catalog.js';

// Pacotes neutros do núcleo do ERP (PLANO-MESTRE.md, D3/D12): não existem pacotes por segmento.
export const businessTypeIds = ['servicos', 'comercio', 'servicos_e_comercio'] as const;

export type BusinessTypeId = (typeof businessTypeIds)[number];

export type BusinessNichePackage = {
  id: 'services' | 'commerce' | 'services-and-commerce';
  version: 2;
  familyName: string;
  variationName: string;
  primaryModuleId?: string;
  modules: readonly string[];
  intelligence: readonly string[];
};

const coreServiceModules = ['contacts', 'crm', 'products', 'finance', 'inbox', 'whatsapp', 'calendar', 'tasks', 'sofia-ai'] as const;
const coreCommerceModules = [...coreServiceModules, 'inventory', 'pos'] as const;
const intelligenceByPackage: Readonly<Record<BusinessNichePackage['id'], readonly string[]>> = {
  services: ['Recomendações operacionais baseadas exclusivamente nos módulos e dados disponíveis.', 'Lembretes de agenda e follow-up com base no histórico real do CRM.'],
  commerce: ['Recomendações operacionais baseadas exclusivamente nos módulos e dados disponíveis.', 'Reposição pelo estoque mínimo e giro, sempre dependente de aprovação.'],
  'services-and-commerce': ['Recomendações operacionais baseadas exclusivamente nos módulos e dados disponíveis.', 'Agenda, vendas e estoque analisados a partir dos registros reais da empresa.'],
};

type IndustryPackTerminology = {
  segment: string;
  skill: string;
  customer: string;
  primaryEntity: string;
  team: string;
};

type IndustryPackProfile = {
  terminology: IndustryPackTerminology;
  fields: readonly string[];
  workflows: readonly string[];
  dashboards: readonly string[];
  indicators: readonly string[];
  roles: readonly string[];
  automations: readonly string[];
  integrations: readonly string[];
};

type IndustryPackProfileOverride = {
  terminology?: Partial<IndustryPackTerminology>;
  fields?: readonly string[];
  workflows?: readonly string[];
  dashboards?: readonly string[];
  indicators?: readonly string[];
  roles?: readonly string[];
  automations?: readonly string[];
  integrations?: readonly string[];
};

export type IndustryPackManifest = {
  id: BusinessNichePackage['id'];
  version: '2.0.0';
  familyName: string;
  variationName: string;
  primaryModuleId: string;
  requiredModules: readonly string[];
  recommendedModules: readonly string[];
  optionalModules: readonly string[];
  terminology: IndustryPackTerminology;
  fields: readonly string[];
  workflows: readonly string[];
  dashboards: readonly string[];
  indicators: readonly string[];
  roles: readonly string[];
  automations: readonly string[];
  integrations: readonly string[];
  sofiaKnowledge: readonly string[];
  moduleIds: readonly string[];
};

export type IndustryPackOverlay = {
  familyName?: string;
  variationName?: string;
  primaryModuleId?: string;
  requiredModules?: readonly string[];
  recommendedModules?: readonly string[];
  optionalModules?: readonly string[];
  terminology?: Partial<IndustryPackTerminology>;
  fields?: readonly string[];
  workflows?: readonly string[];
  dashboards?: readonly string[];
  indicators?: readonly string[];
  roles?: readonly string[];
  automations?: readonly string[];
  integrations?: readonly string[];
  sofiaKnowledge?: readonly string[];
  moduleIds?: readonly string[];
};

const defaultIndustryPackProfile: IndustryPackProfile = {
  terminology: {
    segment: 'segmento',
    skill: 'skill',
    customer: 'cliente',
    primaryEntity: 'operação',
    team: 'equipe',
  },
  fields: ['businessUnitId', 'customerId'],
  workflows: ['qualificação', 'execução', 'pós-venda'],
  dashboards: ['visão geral', 'pendências', 'resultado'],
  indicators: ['receita', 'conversão', 'retenção'],
  roles: ['owner', 'manager', 'operator'],
  automations: ['alerta de pendência', 'follow-up'],
  integrations: ['whatsapp-provider', 'payment-provider'],
};

const industryPackProfiles: Readonly<Partial<Record<BusinessNichePackage['id'], IndustryPackProfileOverride>>> = {
  services: {
    terminology: { customer: 'cliente', primaryEntity: 'atendimento', team: 'equipe' },
    workflows: ['agendamento', 'atendimento'],
    dashboards: ['agenda', 'serviços em aberto'],
    indicators: ['ocupação da agenda', 'recorrência'],
    automations: ['lembrete de agenda'],
  },
  commerce: {
    terminology: { customer: 'cliente', primaryEntity: 'venda', team: 'loja' },
    workflows: ['venda no balcão', 'reposição'],
    dashboards: ['estoque e giro', 'vendas'],
    indicators: ['giro', 'ticket médio'],
    automations: ['reposição por mínimo'],
  },
  'services-and-commerce': {
    terminology: { customer: 'cliente', primaryEntity: 'operação', team: 'equipe' },
    workflows: ['agendamento', 'venda no balcão'],
    dashboards: ['agenda', 'estoque e giro'],
    indicators: ['ocupação da agenda', 'ticket médio'],
    automations: ['lembrete de agenda', 'reposição por mínimo'],
  },
};

function mergeUnique(base: readonly string[], extra?: readonly string[]): string[] {
  return [...new Set([...base, ...(extra ?? [])])];
}

function resolveIndustryPackProfile(id: BusinessNichePackage['id']): IndustryPackProfile {
  const override = industryPackProfiles[id] ?? {};
  return {
    terminology: {
      ...defaultIndustryPackProfile.terminology,
      ...(override.terminology ?? {}),
    },
    fields: mergeUnique(defaultIndustryPackProfile.fields, override.fields),
    workflows: mergeUnique(defaultIndustryPackProfile.workflows, override.workflows),
    dashboards: mergeUnique(defaultIndustryPackProfile.dashboards, override.dashboards),
    indicators: mergeUnique(defaultIndustryPackProfile.indicators, override.indicators),
    roles: mergeUnique(defaultIndustryPackProfile.roles, override.roles),
    automations: mergeUnique(defaultIndustryPackProfile.automations, override.automations),
    integrations: mergeUnique(defaultIndustryPackProfile.integrations, override.integrations),
  };
}

function buildIndustryPackManifest(pack: BusinessNichePackage, businessType: BusinessTypeId, overlay?: IndustryPackOverlay): IndustryPackManifest {
  const profile = resolveIndustryPackProfile(pack.id);
  const base: IndustryPackManifest = {
    id: pack.id,
    version: '2.0.0',
    familyName: pack.familyName,
    variationName: pack.variationName,
    primaryModuleId: pack.primaryModuleId ?? pack.modules[0] ?? 'contacts',
    requiredModules: [pack.primaryModuleId ?? pack.modules[0] ?? 'contacts'],
    recommendedModules: pack.modules.filter((moduleId) => moduleId !== (pack.primaryModuleId ?? pack.modules[0] ?? 'contacts')),
    optionalModules: [],
    terminology: profile.terminology,
    fields: profile.fields,
    workflows: profile.workflows,
    dashboards: profile.dashboards,
    indicators: profile.indicators,
    roles: profile.roles,
    automations: profile.automations,
    integrations: profile.integrations,
    sofiaKnowledge: [...pack.intelligence],
    moduleIds: resolveBusinessNicheModuleIds(businessType),
  };
  if (!overlay) return base;
  const primaryModuleId = overlay.primaryModuleId ?? base.primaryModuleId;
  return {
    ...base,
    ...overlay,
    version: '2.0.0',
    familyName: overlay.familyName ?? base.familyName,
    variationName: overlay.variationName ?? base.variationName,
    primaryModuleId,
    requiredModules: mergeUnique(base.requiredModules, overlay.requiredModules),
    recommendedModules: mergeUnique(base.recommendedModules, overlay.recommendedModules),
    optionalModules: mergeUnique(base.optionalModules, overlay.optionalModules),
    terminology: {
      ...base.terminology,
      ...(overlay.terminology ?? {}),
    },
    fields: mergeUnique(base.fields, overlay.fields),
    workflows: mergeUnique(base.workflows, overlay.workflows),
    dashboards: mergeUnique(base.dashboards, overlay.dashboards),
    indicators: mergeUnique(base.indicators, overlay.indicators),
    roles: mergeUnique(base.roles, overlay.roles),
    automations: mergeUnique(base.automations, overlay.automations),
    integrations: mergeUnique(base.integrations, overlay.integrations),
    sofiaKnowledge: mergeUnique(base.sofiaKnowledge, overlay.sofiaKnowledge),
    moduleIds: mergeUnique(base.moduleIds, overlay.moduleIds),
  };
}

export function resolveIndustryPackManifest(businessType: BusinessTypeId, overlay?: IndustryPackOverlay): IndustryPackManifest {
  return buildIndustryPackManifest(resolveBusinessNichePackage(businessType), businessType, overlay);
}
const packageOf = (input: Omit<BusinessNichePackage, 'version'>): BusinessNichePackage => ({ version: 2, ...input });

const manifests: Readonly<Record<BusinessTypeId, BusinessNichePackage>> = {
  servicos: packageOf({ id: 'services', familyName: 'Serviços', variationName: 'Serviços', primaryModuleId: 'crm', modules: coreServiceModules, intelligence: intelligenceByPackage.services }),
  comercio: packageOf({ id: 'commerce', familyName: 'Comércio', variationName: 'Comércio', primaryModuleId: 'products', modules: coreCommerceModules, intelligence: intelligenceByPackage.commerce }),
  servicos_e_comercio: packageOf({ id: 'services-and-commerce', familyName: 'Serviços e comércio', variationName: 'Serviços e comércio', primaryModuleId: 'crm', modules: coreCommerceModules, intelligence: intelligenceByPackage['services-and-commerce'] }),
};

export function resolveBusinessNichePackage(businessType: BusinessTypeId): BusinessNichePackage { return manifests[businessType]; }

export function resolveBusinessNicheModuleIds(businessType: BusinessTypeId): string[] {
  const resolved = new Set<string>();
  const activate = (moduleId: string) => {
    for (const dependency of workspaceModuleDependencies[moduleId] ?? []) activate(dependency);
    resolved.add(moduleId);
  };
  for (const moduleId of manifests[businessType].modules) activate(moduleId);
  return [...resolved];
}
