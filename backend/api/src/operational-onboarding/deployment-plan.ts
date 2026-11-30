import { createHash } from 'node:crypto';
import { workspaceModuleDependencies } from '../workspace-records/workspace-module-catalog.js';
import { requestedOperationalModuleIds } from './operational-onboarding.types.js';
import { resolveBusinessNichePackage } from './business-niche-packages.js';
import { resolveIndustryPackManifest } from './business-niche-packages.js';
import type { OperationalOnboardingInput } from './operational-onboarding.types.js';

export const deploymentPlanRulesVersion = '2026-09-05.1';

export type DeploymentPlan = {
  id: string;
  rulesVersion: typeof deploymentPlanRulesVersion;
  status: 'DRAFT';
  inputHash: string;
  industryPack: {
    id: string;
    version: string;
    familyName: string;
    variationName: string;
    primaryModuleId: string;
    requiredModules: string[];
    recommendedModules: string[];
    optionalModules: string[];
    terminology: { segment: string; skill: string; customer: string; primaryEntity: string; team: string };
    fields: string[];
    workflows: string[];
    dashboards: string[];
    indicators: string[];
    roles: string[];
    automations: string[];
    integrations: string[];
    sofiaKnowledge: string[];
    moduleIds: string[];
  };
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

export type DeploymentPlanScope = Pick<OperationalOnboardingInput, 'tenantId' | 'companyId' | 'actorId'>;

export interface DeploymentPlanStore {
  saveDraft(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<DeploymentPlan>;
  review(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<DeploymentPlan>;
  requireReviewed(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<void>;
  beginApply(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<void>;
  markApplied(scope: DeploymentPlanScope, planId: string): Promise<void>;
}

export class InMemoryDeploymentPlanStore implements DeploymentPlanStore {
  readonly plans = new Map<string, { plan: DeploymentPlan; status: 'DRAFT' | 'REVIEWED' | 'APPLYING' | 'APPLIED'; reviewedBy?: string }>();
  private key(scope: DeploymentPlanScope, planId: string) { return `${scope.tenantId}:${scope.companyId}:${planId}`; }
  async saveDraft(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<DeploymentPlan> {
    const key = this.key(scope, plan.id);
    if (!this.plans.has(key)) this.plans.set(key, { plan, status: 'DRAFT' });
    return this.plans.get(key)!.plan;
  }
  async review(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<DeploymentPlan> {
    const key = this.key(scope, plan.id);
    const current = this.plans.get(key);
    if (!current || current.plan.inputHash !== plan.inputHash) throw new DeploymentPlanError('DEPLOYMENT_PLAN_NOT_FOUND', 'Prepare novamente o plano antes de revisá-lo.', 404);
    this.plans.set(key, { ...current, status: 'REVIEWED', reviewedBy: scope.actorId });
    return current.plan;
  }
  async requireReviewed(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<void> {
    const current = this.plans.get(this.key(scope, plan.id));
    if (!current || current.plan.inputHash !== plan.inputHash || !['REVIEWED', 'APPLYING', 'APPLIED'].includes(current.status)) throw new DeploymentPlanError('DEPLOYMENT_PLAN_REVIEW_REQUIRED', 'Revise o plano de implantação antes de continuar.', 409);
  }
  async beginApply(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<void> {
    const key = this.key(scope, plan.id);
    const current = this.plans.get(key);
    if (!current || current.plan.inputHash !== plan.inputHash || !['REVIEWED', 'APPLYING', 'APPLIED'].includes(current.status)) throw new DeploymentPlanError('DEPLOYMENT_PLAN_REVIEW_REQUIRED', 'Revise o plano de implantação antes de continuar.', 409);
    if (current.status !== 'APPLIED') this.plans.set(key, { ...current, status: 'APPLYING' });
  }
  async markApplied(scope: DeploymentPlanScope, planId: string): Promise<void> {
    const key = this.key(scope, planId);
    const current = this.plans.get(key);
    if (current) this.plans.set(key, { ...current, status: 'APPLIED' });
  }
}

export class DeploymentPlanError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) { super(message); this.name = 'DeploymentPlanError'; }
}

type PlanInput = {
  businessType: OperationalOnboardingInput['businessType'];
  requestedModules: readonly string[];
  wantsSofia: boolean;
  teamSize: OperationalOnboardingInput['teamSize'];
  channels: readonly OperationalOnboardingInput['channels'][number][];
  billingMethods: readonly OperationalOnboardingInput['billingMethods'][number][];
  attendance: OperationalOnboardingInput['attendance'];
};

export function createDeploymentPlan(input: PlanInput): DeploymentPlan {
  const niche = resolveBusinessNichePackage(input.businessType);
  const pack = resolveIndustryPackManifest(input.businessType);
  const recommendedModules = requestedOperationalModuleIds(input.requestedModules, input.businessType).sort();
  const recommendedSet = new Set(recommendedModules);
  const dependencies = Object.fromEntries(recommendedModules
    .map((moduleId) => [moduleId, [...(workspaceModuleDependencies[moduleId] ?? [])].sort()] as const)
    .filter(([, items]) => items.length > 0));
  const requiredModules = [...new Set(Object.values(dependencies).flat())]
    .filter((moduleId) => recommendedSet.has(moduleId))
    .sort();
  const recommendedIntegrations = [
    ...(input.channels.includes('WhatsApp') ? ['whatsapp-provider'] : []),
    ...(input.billingMethods.some((method) => method === 'PIX' || method === 'Boleto' || method === 'Cartão') ? ['payment-provider'] : []),
  ];
  const configurationSteps = [
    'company-profile',
    ...(input.teamSize === 'solo' ? [] : ['team-and-roles']),
    ...recommendedIntegrations.map((integration) => `connect:${integration}`),
    ...recommendedModules.map((moduleId) => `configure:${moduleId}`),
  ];
  const canonicalInput = JSON.stringify({
    rulesVersion: deploymentPlanRulesVersion,
    businessType: input.businessType,
    requestedModules: [...input.requestedModules].sort(),
    wantsSofia: input.wantsSofia,
    teamSize: input.teamSize,
    channels: [...input.channels].sort(),
    billingMethods: [...input.billingMethods].sort(),
    attendance: input.attendance,
  });
  const inputHash = createHash('sha256').update(canonicalInput).digest('hex');
  return {
    id: `dp_${inputHash.slice(0, 24)}`,
    rulesVersion: deploymentPlanRulesVersion,
    status: 'DRAFT',
    inputHash,
    industryPack: {
      id: pack.id,
      version: pack.version,
      familyName: pack.familyName,
      variationName: pack.variationName,
      primaryModuleId: pack.primaryModuleId,
      requiredModules: [...pack.requiredModules],
      recommendedModules: [...pack.recommendedModules],
      optionalModules: [...pack.optionalModules],
      terminology: { ...pack.terminology },
      fields: [...pack.fields],
      workflows: [...pack.workflows],
      dashboards: [...pack.dashboards],
      indicators: [...pack.indicators],
      roles: [...pack.roles],
      automations: [...pack.automations],
      integrations: [...pack.integrations],
      sofiaKnowledge: [...pack.sofiaKnowledge],
      moduleIds: [...pack.moduleIds],
    },
    recommendedModules,
    requiredModules,
    optionalModules: [],
    dependencies,
    defaultRoles: input.teamSize === 'solo' ? ['owner'] : ['owner', 'manager', 'operator'],
    menuComposition: recommendedModules,
    dashboardComposition: recommendedModules.filter((moduleId) => ['crm', 'finance', 'inventory', 'calendar', 'tasks'].includes(moduleId)),
    automations: input.channels.includes('WhatsApp') ? ['customer-follow-up'] : [],
    recommendedIntegrations,
    configurationSteps,
    sofiaKnowledge: input.wantsSofia ? [...niche.intelligence] : [],
    sofiaTools: input.wantsSofia ? recommendedModules : [],
  };
}
