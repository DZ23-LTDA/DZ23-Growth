import { api } from '@/lib/api';

export type OperationalOnboardingPayload = {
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
  offeringDescription: string;
  teamSize: 'solo' | '2-5' | '6-20' | '21-50' | '51+';
  channels: Array<'WhatsApp' | 'Chat'>;
  billingMethods: Array<'PIX' | 'Boleto' | 'Cartão' | 'Dinheiro' | 'Transferência' | 'Assinatura'>;
  attendance: 'sofia' | 'humano' | 'hibrido';
  hours: string;
  deploymentPlanId?: string;
};

/** Perfil neutro do negócio, com os mesmos ids do backend. */
export type NicheId = 'servicos' | 'comercio' | 'servicos_e_comercio';

/** Valores de `businessType` aceitos pela API (`businessTypeIds` do backend). */
export const BUSINESS_TYPE_IDS = ['servicos', 'comercio', 'servicos_e_comercio'] as const;

/** Valor de `businessType` enviado à API para cada perfil. */
export type BusinessTypeId = (typeof BUSINESS_TYPE_IDS)[number];

export type OperationalOnboardingResult = {
  completed: true;
  completedAt: string;
  onboardingRequired: false;
  nextRoute: null;
  activationStatus: 'channel_pending' | 'profile_complete' | 'plan_upgrade_required';
  activatedModules: string[];
  unavailableModules: Array<{ moduleId: string; featureKey: string; reasonCode: string }>;
  nichePackage: { id: string; version: number; familyName: string; variationName: string };
};

export type DeploymentPlan = {
  id: string;
  rulesVersion: string;
  status: 'DRAFT';
  inputHash: string;
  industryPack: { id: string; version: string; familyName: string; variationName: string };
  recommendedModules: string[];
  requiredModules: string[];
  optionalModules: string[];
  dependencies: Record<string, string[]>;
  defaultRoles: string[];
  menuComposition: string[];
  dashboardComposition: string[];
  automations: string[];
  recommendedIntegrations: string[];
  configurationSteps: string[];
  sofiaKnowledge: string[];
  sofiaTools: string[];
};

export const OperationalOnboardingApiClient = {
  async plan(payload: OperationalOnboardingPayload): Promise<DeploymentPlan> {
    const response = await api.post<{ data: DeploymentPlan }>('/api/onboarding/operational/plan', payload, {
      retry: false,
      skipGlobalErrorHandler: true,
    });
    return response.data;
  },
  async review(payload: OperationalOnboardingPayload & { deploymentPlanId: string }): Promise<DeploymentPlan> {
    const response = await api.post<{ data: DeploymentPlan }>('/api/onboarding/operational/plan/review', payload, {
      retry: false,
      idempotencyKey: `operational-onboarding-review:${payload.deploymentPlanId}`,
      skipGlobalErrorHandler: true,
    });
    return response.data;
  },
  async complete(payload: OperationalOnboardingPayload): Promise<OperationalOnboardingResult> {
    const response = await api.post<{ data: OperationalOnboardingResult }>(
      '/api/onboarding/operational/complete',
      payload,
      {
        retry: false,
        idempotencyKey: `operational-onboarding:${payload.deploymentPlanId ?? 'legacy'}`,
        skipGlobalErrorHandler: true,
      },
    );
    return response.data;
  },
};
