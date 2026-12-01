import { workspaceModuleFeatureKeys } from '../workspace-records/workspace-module-catalog.js';
import type { AnalyticsService } from '../analytics/index.js';
import { operationalNichePackageView, requestedOperationalModuleIds } from './operational-onboarding.types.js';
import { OperationalOnboardingError } from './operational-onboarding.types.js';
import type { OperationalOnboardingInput, OperationalOnboardingResult, OperationalOnboardingWriteInput } from './operational-onboarding.types.js';
import { createDeploymentPlan, InMemoryDeploymentPlanStore } from './deployment-plan.js';
import type { DeploymentPlan, DeploymentPlanStore } from './deployment-plan.js';

export interface OperationalOnboardingWriter {
  complete(input: OperationalOnboardingWriteInput): Promise<OperationalOnboardingResult>;
}

type OperationalOnboardingFeaturePolicy = {
  checkFeature(input: {
    tenantId: string;
    companyId: string;
    actorId?: string;
    actorRole?: string;
    requestId?: string;
    featureKey: string;
  }): Promise<{ allowed: boolean; reasonCode: string }>;
};

export class OperationalOnboardingService {
  constructor(
    private readonly writer: OperationalOnboardingWriter,
    private features?: OperationalOnboardingFeaturePolicy,
    private analytics?: AnalyticsService,
    private readonly plans: DeploymentPlanStore = new InMemoryDeploymentPlanStore(),
  ) {}

  setAnalytics(analytics: AnalyticsService): void { this.analytics = analytics; }

  /**
   * O recibo de onboarding é idempotente: reenviar o formulário devolve o
   * recibo já gravado. Por isso a chave de deduplicação é a empresa, não a
   * requisição — reenvio não conta uma segunda ativação.
   */
  private captureCompletion(input: OperationalOnboardingInput, result: OperationalOnboardingResult): void {
    this.analytics?.capture({
      name: 'onboarding_completed',
      identity: { tenantId: input.tenantId, companyId: input.companyId, userId: input.actorId },
      properties: {
        activation_status: result.activationStatus,
        business_type: input.businessType,
        activated_modules_count: result.activatedModules.length,
        unavailable_modules_count: result.unavailableModules.length,
      },
      dedupeKey: `onboarding:${input.tenantId}:${input.companyId}`,
    });
  }

  setFeaturePolicy(features: OperationalOnboardingFeaturePolicy): void { this.features = features; }

  async recommend(input: OperationalOnboardingInput): Promise<DeploymentPlan> {
    return this.plans.saveDraft(input, createDeploymentPlan(input));
  }

  async review(input: OperationalOnboardingInput): Promise<DeploymentPlan> {
    const plan = createDeploymentPlan(input);
    if (!input.deploymentPlanId || plan.id !== input.deploymentPlanId) throw new OperationalOnboardingError('DEPLOYMENT_PLAN_STALE', 'O plano de implantação não corresponde mais às respostas atuais. Revise a nova recomendação antes de continuar.', 409);
    return this.plans.review(input, plan);
  }

  async complete(input: OperationalOnboardingInput): Promise<OperationalOnboardingResult> {
    const deploymentPlan = createDeploymentPlan(input);
    if (input.deploymentPlanId && deploymentPlan.id !== input.deploymentPlanId) {
      throw new OperationalOnboardingError(
        'DEPLOYMENT_PLAN_STALE',
        'O plano de implantação não corresponde mais às respostas atuais. Revise a nova recomendação antes de continuar.',
        409,
      );
    }
    if (input.deploymentPlanId) {
      await this.plans.requireReviewed(input, deploymentPlan);
      await this.plans.beginApply(input, deploymentPlan);
    }
    const requested = requestedOperationalModuleIds(input.requestedModules, input.businessType);
    if (!this.features) {
      const semPolitica = await this.writer.complete({ ...input, entitledModuleIds: requested, unavailableModules: [] });
      this.captureCompletion(input, semPolitica);
      if (input.deploymentPlanId) await this.plans.markApplied(input, input.deploymentPlanId);
      return semPolitica;
    }
    const decisions = await Promise.all(requested.map(async (moduleId) => {
      const featureKey = workspaceModuleFeatureKeys[moduleId];
      if (!featureKey) return { moduleId, allowed: true } as const;
      const result = await this.features!.checkFeature({
        tenantId: input.tenantId, companyId: input.companyId, actorId: input.actorId,
        ...(input.actorRole ? { actorRole: input.actorRole } : {}), requestId: input.requestId, featureKey,
      });
      return { moduleId, featureKey, allowed: result.allowed, reasonCode: result.reasonCode } as const;
    }));
    const unavailableModules = decisions
      .filter((item): item is Extract<(typeof decisions)[number], { featureKey: string }> & { allowed: false } => 'featureKey' in item && !item.allowed)
      .map(({ moduleId, featureKey, reasonCode }) => ({ moduleId, featureKey, reasonCode }));
    const result = await this.writer.complete({
      ...input,
      entitledModuleIds: decisions.filter((item) => item.allowed).map((item) => item.moduleId),
      unavailableModules,
    });
    this.captureCompletion(input, result);
    if (input.deploymentPlanId) await this.plans.markApplied(input, input.deploymentPlanId);
    return result;
  }
}

export class InMemoryOperationalOnboardingWriter implements OperationalOnboardingWriter {
  readonly completed = new Map<string, OperationalOnboardingResult>();
  readonly audit: Array<{ tenantId: string; companyId: string; actorId: string }> = [];

  async complete(input: OperationalOnboardingWriteInput): Promise<OperationalOnboardingResult> {
    const key = `${input.tenantId}:${input.companyId}`;
    const existing = this.completed.get(key);
    if (existing) return existing;
    // F1-FIX5 item 2.7: como no banco, o evento das configurações vem antes de gravar (tudo ou nada).
    await input.audit?.([{
      action: 'company.settings.update',
      resource: 'company',
      recordId: input.companyId,
      scope: { tenantId: input.tenantId, companyId: input.companyId },
      summary: 'Concluiu o cadastro inicial da empresa',
      after: { ...input.settings },
    }]);

    const value: OperationalOnboardingResult = {
      completed: true,
      completedAt: new Date().toISOString(),
      onboardingRequired: false,
      nextRoute: null,
      activationStatus: (input.unavailableModules?.length ?? 0) > 0
        ? 'plan_upgrade_required'
        : input.channels.includes('WhatsApp')
        ? 'channel_pending'
        : 'profile_complete',
      activatedModules: input.entitledModuleIds ?? requestedOperationalModuleIds(input.requestedModules, input.businessType),
      unavailableModules: input.unavailableModules ?? [],
      nichePackage: operationalNichePackageView(input.businessType),
    };
    this.completed.set(key, value);
    this.audit.push({
      tenantId: input.tenantId,
      companyId: input.companyId,
      actorId: input.actorId,
    });
    return value;
  }
}
