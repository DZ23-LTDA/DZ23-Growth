import type { AuditHook } from '../audit-trail/audit-writer.js';
export type OperationalOnboardingScope = {
  tenantId: string;
  companyId: string;
};

export type OperationalOnboardingInput = OperationalOnboardingScope & {
  actorId: string;
  actorRole?: string;
  requestId: string;
  /**
   * F1-FIX5 item 2.7: grava na trilha a mudança das configurações da empresa, DENTRO da transação
   * do onboarding (se lançar, nada do onboarding fica gravado).
   */
  audit?: AuditHook;
  companyName: string;
  businessType: BusinessTypeId;
  settings: {
    cnpj?: string;
    segment?: string;
    phone?: string;
    website?: string;
    address?: string;
    businessHours?: string;
  };
  requestedModules: string[];
  wantsSofia: boolean;
  skill?: string;
  offeringDescription: string;
  teamSize: 'solo' | '2-5' | '6-20' | '21-50' | '51+';
  channels: Array<'WhatsApp' | 'Chat'>;
  billingMethods: Array<'PIX' | 'Boleto' | 'Cartão' | 'Dinheiro' | 'Transferência' | 'Assinatura'>;
  attendance: 'sofia' | 'humano' | 'hibrido';
  hours: string;
  deploymentPlanId?: string;
};

export type OperationalOnboardingResult = {
  completed: true;
  completedAt: string;
  onboardingRequired: false;
  nextRoute: null;
  activationStatus: 'channel_pending' | 'profile_complete' | 'plan_upgrade_required';
  activatedModules: string[];
  unavailableModules: Array<{ moduleId: string; featureKey: string; reasonCode: string }>;
  nichePackage: {
    id: string;
    version: number;
    familyName: string;
    variationName: string;
  };
};

export type OperationalOnboardingWriteInput = OperationalOnboardingInput & {
  entitledModuleIds?: string[];
  unavailableModules?: OperationalOnboardingResult['unavailableModules'];
};

export class OperationalOnboardingError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'OperationalOnboardingError';
  }
}

const onboardingModuleIds: Readonly<Record<string, string>> = {
  CRM: 'crm', WhatsApp: 'whatsapp', Agenda: 'calendar', Financeiro: 'finance', Produtos: 'products', Estoque: 'inventory', PDV: 'pos', Automações: 'automations', 'Sofia IA': 'agents',
};
const onboardingModuleDependencies: Readonly<Record<string, readonly string[]>> = {
  inventory: ['products'],
  pos: ['products', 'inventory'],
};

export function requestedOperationalModuleIds(labels: readonly string[], businessType: BusinessTypeId): string[] {
  const resolved = new Set<string>();
  const activate = (moduleId: string) => {
    for (const dependency of onboardingModuleDependencies[moduleId] ?? []) activate(dependency);
    resolved.add(moduleId);
  };
  labels.map((label) => onboardingModuleIds[label]).filter((value): value is string => Boolean(value)).forEach(activate);
  resolveBusinessNicheModuleIds(businessType).forEach(activate);
  return [...resolved];
}

export function operationalNichePackageView(businessType: BusinessTypeId): OperationalOnboardingResult['nichePackage'] {
  const niche = resolveBusinessNichePackage(businessType);
  return { id: niche.id, version: niche.version, familyName: niche.familyName, variationName: niche.variationName };
}
import { resolveBusinessNicheModuleIds, resolveBusinessNichePackage } from './business-niche-packages.js';
import type { BusinessTypeId } from './business-niche-packages.js';
