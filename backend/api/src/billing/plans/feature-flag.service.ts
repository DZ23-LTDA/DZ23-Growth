import { randomUUID } from 'node:crypto';

import type {
  FeatureCheckInput,
  FeatureCheckResult,
  FeatureFlag,
  LicenseValidationResult,
  PlanFeature,
  PlanLimitsResult,
} from '../billing.types.js';
import type { BillingRepository } from '../repositories/index.js';
import { LicenseService } from '../licenses/license.service.js';

export class FeatureFlagService {
  private readonly licenses: LicenseService;

  constructor(private readonly repository: BillingRepository) {
    this.licenses = new LicenseService(repository);
  }

  async enableFeature(input: {
    tenantId: string;
    companyId?: string;
    featureKey: string;
    source?: FeatureFlag['source'];
  }): Promise<FeatureFlag> {
    const now = new Date().toISOString();
    return this.repository.enableFeature({
      id: randomUUID(),
      tenantId: input.tenantId,
      ...(input.companyId ? { companyId: input.companyId } : {}),
      featureKey: sanitizeFeatureKey(input.featureKey),
      enabled: true,
      source: input.source ?? 'override',
      createdAt: now,
      updatedAt: now,
    });
  }

  async disableFeature(input: {
    tenantId: string;
    companyId?: string;
    featureKey: string;
  }): Promise<FeatureFlag | undefined> {
    return this.repository.disableFeature(
      input.tenantId,
      input.companyId,
      sanitizeFeatureKey(input.featureKey),
    );
  }

  async hasFeature(input: {
    tenantId: string;
    companyId: string;
    featureKey: string;
  }): Promise<boolean> {
    return (await this.checkFeature(input)).allowed;
  }

  async listFeatures(input: {
    tenantId: string;
    companyId: string;
    actorId?: string;
    actorRole?: string;
    requestId?: string;
  }): Promise<FeatureCheckResult[]> {
    const license = await this.licenses.validateLicense(input);
    const planFeatures = await this.planFeaturesForLicense(license);
    const overrides = await this.repository.listFeatures(input.tenantId, input.companyId);
    const keys = new Set<string>([
      ...planFeatures.map((feature) => feature.featureKey),
      ...overrides.map((feature) => feature.featureKey),
    ]);

    return Promise.all([...keys].sort().map((featureKey) =>
      this.evaluateLoadedFeature(input, featureKey, license, overrides, planFeatures)));
  }

  async checkFeature(input: FeatureCheckInput): Promise<FeatureCheckResult> {
    const featureKey = sanitizeFeatureKey(input.featureKey);
    const license = await this.licenses.validateLicense(input);

    if (!license.allowed) {
      if (input.actorRole === 'platform_owner') {
        await this.record(input, 'license_admin_bypass', 'processed', 'BILLING_PLATFORM_OWNER_BYPASS', {
          featureKey,
          licenseStatus: license.status,
        });
        return {
          allowed: true,
          featureKey,
          enabled: true,
          source: 'admin_bypass',
          license,
          reasonCode: 'BILLING_PLATFORM_OWNER_BYPASS',
        };
      }

      await this.record(input, 'feature_denied', 'failed', license.reasonCode, {
        featureKey,
        licenseStatus: license.status,
      });
      return {
        allowed: false,
        featureKey,
        enabled: false,
        source: 'none',
        license,
        reasonCode: license.reasonCode,
      };
    }

    return this.checkLicensedFeature(input, featureKey, license);
  }

  private async checkLicensedFeature(
    input: FeatureCheckInput,
    featureKey: string,
    license: LicenseValidationResult,
  ): Promise<FeatureCheckResult> {
    const override = await this.findOverride(input.tenantId, input.companyId, featureKey);
    if (override) {
      const result = {
        allowed: override.enabled,
        featureKey,
        enabled: override.enabled,
        source: 'override' as const,
        license,
        reasonCode: override.enabled ? 'BILLING_FEATURE_OVERRIDE_ENABLED' : 'BILLING_FEATURE_OVERRIDE_DISABLED',
      };
      await this.recordFeatureCheck(input, result);
      return result;
    }

    const planFeature = await this.findPlanFeature(license, featureKey);
    const result = planFeature
      ? {
        allowed: planFeature.enabled,
        featureKey,
        enabled: planFeature.enabled,
        source: 'plan' as const,
        license,
        reasonCode: planFeature.enabled ? 'BILLING_FEATURE_ENABLED' : 'BILLING_FEATURE_DISABLED',
        ...(typeof planFeature.limitValue === 'number' ? { limitValue: planFeature.limitValue } : {}),
      }
      : {
        allowed: false,
        featureKey,
        enabled: false,
        source: 'none' as const,
        license,
        reasonCode: 'BILLING_FEATURE_NOT_CONFIGURED',
      };

    await this.recordFeatureCheck({ ...input, featureKey }, result);
    return result;
  }

  async requireFeature(input: FeatureCheckInput): Promise<FeatureCheckResult> {
    const result = await this.checkFeature(input);
    if (!result.allowed) {
      throw new BillingFeatureError(result.reasonCode, 'Este recurso não está liberado no seu plano.', 403);
    }
    return result;
  }

  /**
   * Módulo usado por uma rota HTTP. Ali a licença já foi conferida: gravação sem ela para em plugins/license-gate.ts, e a
   * leitura e as exceções daquela lista continuam sem ela (DEC-65). Aqui só se decide se o recurso está desligado para a
   * empresa. Empresa adicional usa o plano do grupo (DEC-67). Fora de rota HTTP (robô, agenda), use requireFeature.
   */
  async requireModuleFeature(input: FeatureCheckInput): Promise<void> {
    await this.moduleFeatures(input)(input.featureKey);
  }

  /**
   * A mesma conferência para vários recursos de UM pedido: licença, liberações e plano lidos uma vez, e cada recurso com uma linha só na
   * trilha. Nunca guardar entre pedidos: o estorno e a troca de plano valem no pedido seguinte.
   */
  moduleFeatures(input: Omit<FeatureCheckInput, 'featureKey'>): (featureKey: string) => Promise<void> {
    const load = async () => {
      const license = await this.licenses.evaluateWriteAccess(input);
      const overrides = await this.repository.listFeatures(input.tenantId, input.companyId);
      return { license, overrides, planFeatures: license.allowed ? await this.planFeaturesForLicense(license) : [] };
    };
    let loaded: ReturnType<typeof load> | undefined;
    const check = async (featureKey: string): Promise<string | undefined> => {
      loaded ??= load();
      const { license, overrides, planFeatures } = await loaded;
      if (!license.allowed) return overrideOf(overrides, input.companyId, featureKey)?.enabled === false ? 'BILLING_FEATURE_OVERRIDE_DISABLED' : undefined;
      const result = await this.evaluateLoadedFeature(input, featureKey, license, overrides, planFeatures);
      return result.allowed ? undefined : result.reasonCode;
    };
    const decided = new Map<string, Promise<string | undefined>>();
    return async (key) => {
      const featureKey = sanitizeFeatureKey(key);
      const decision = decided.get(featureKey) ?? check(featureKey);
      decided.set(featureKey, decision);
      const denied = await decision;
      if (denied) throw new BillingFeatureError(denied, 'Este recurso não está liberado no seu plano.', 403);
    };
  }

  async getPlanLimits(input: {
    tenantId: string;
    companyId: string;
    actorId?: string;
    actorRole?: string;
    requestId?: string;
  }): Promise<PlanLimitsResult> {
    const license = await this.licenses.validateLicense(input);
    if (!license.allowed && input.actorRole !== 'platform_owner') {
      return {
        allowed: false,
        limits: {},
        license,
        reasonCode: license.reasonCode,
      };
    }

    const plan = license.planCode ? await this.repository.getPlanByCode(license.planCode) : undefined;
    if (!plan && input.actorRole === 'platform_owner') {
      await this.record(input, 'license_admin_bypass', 'processed', 'BILLING_PLATFORM_OWNER_BYPASS', {
        resource: 'limits',
        licenseStatus: license.status,
      });
    }

    return {
      allowed: license.allowed || input.actorRole === 'platform_owner',
      limits: plan?.limits ?? {},
      license,
      reasonCode: license.allowed ? 'BILLING_LIMITS_RESOLVED' : 'BILLING_PLATFORM_OWNER_BYPASS',
    };
  }

  private async findOverride(
    tenantId: string,
    companyId: string,
    featureKey: string,
  ): Promise<FeatureFlag | undefined> {
    return overrideOf(await this.repository.listFeatures(tenantId, companyId), companyId, featureKey);
  }

  private async evaluateLoadedFeature(
    input: {
      tenantId: string;
      companyId: string;
      actorId?: string;
      actorRole?: string;
      requestId?: string;
    },
    featureKey: string,
    license: LicenseValidationResult,
    overrides: FeatureFlag[],
    planFeatures: PlanFeature[],
  ): Promise<FeatureCheckResult> {
    if (!license.allowed) {
      if (input.actorRole === 'platform_owner') {
        await this.record(input, 'license_admin_bypass', 'processed', 'BILLING_PLATFORM_OWNER_BYPASS', {
          featureKey,
          licenseStatus: license.status,
        });
        return {
          allowed: true,
          featureKey,
          enabled: true,
          source: 'admin_bypass',
          license,
          reasonCode: 'BILLING_PLATFORM_OWNER_BYPASS',
        };
      }

      await this.record(input, 'feature_denied', 'failed', license.reasonCode, {
        featureKey,
        licenseStatus: license.status,
      });
      return {
        allowed: false,
        featureKey,
        enabled: false,
        source: 'none',
        license,
        reasonCode: license.reasonCode,
      };
    }

    const override = overrideOf(overrides, input.companyId, featureKey);
    const planFeature = planFeatures.find((feature) => feature.featureKey === featureKey);
    const result: FeatureCheckResult = override
      ? {
        allowed: override.enabled,
        featureKey,
        enabled: override.enabled,
        source: 'override',
        license,
        reasonCode: override.enabled ? 'BILLING_FEATURE_OVERRIDE_ENABLED' : 'BILLING_FEATURE_OVERRIDE_DISABLED',
      }
      : planFeature
        ? {
          allowed: planFeature.enabled,
          featureKey,
          enabled: planFeature.enabled,
          source: 'plan',
          license,
          reasonCode: planFeature.enabled ? 'BILLING_FEATURE_ENABLED' : 'BILLING_FEATURE_DISABLED',
          ...(typeof planFeature.limitValue === 'number' ? { limitValue: planFeature.limitValue } : {}),
        }
        : {
          allowed: false,
          featureKey,
          enabled: false,
          source: 'none',
          license,
          reasonCode: 'BILLING_FEATURE_NOT_CONFIGURED',
        };
    await this.recordFeatureCheck({ ...input, featureKey }, result);
    return result;
  }

  private async findPlanFeature(
    license: LicenseValidationResult,
    featureKey: string,
  ): Promise<PlanFeature | undefined> {
    if (!license.planCode) {
      return undefined;
    }

    const plan = await this.repository.getPlanByCode(license.planCode);
    if (!plan) {
      return undefined;
    }

    return (await this.repository.listPlanFeatures(plan.id)).find((feature) => feature.featureKey === featureKey);
  }

  private async planFeaturesForLicense(license: LicenseValidationResult): Promise<PlanFeature[]> {
    if (!license.planCode) {
      return [];
    }

    const plan = await this.repository.getPlanByCode(license.planCode);
    return plan ? this.repository.listPlanFeatures(plan.id) : [];
  }

  private async recordFeatureCheck(input: FeatureCheckInput, result: FeatureCheckResult): Promise<void> {
    await this.record(
      input,
      result.allowed ? 'feature_checked' : 'feature_denied',
      result.allowed ? 'processed' : 'failed',
      result.reasonCode,
      {
        featureKey: result.featureKey,
        source: result.source,
        licenseStatus: result.license.status,
      },
    );
  }

  private async record(
    input: { tenantId: string; companyId?: string; actorId?: string; actorRole?: string; requestId?: string },
    eventType: 'license_admin_bypass' | 'feature_checked' | 'feature_denied',
    status: 'processed' | 'failed',
    reasonCode: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.repository.recordBillingEvent({
      id: randomUUID(),
      tenantId: input.tenantId,
      ...(input.companyId ? { companyId: input.companyId } : {}),
      eventType,
      status,
      reasonCode,
      metadata: {
        ...metadata,
        ...(input.actorId ? { actorId: input.actorId } : {}),
        ...(input.actorRole ? { actorRole: input.actorRole } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
      },
      createdAt: new Date().toISOString(),
    });
  }
}

/** A liberação da própria empresa vence a do grupo inteiro. */
function overrideOf(overrides: readonly FeatureFlag[], companyId: string, featureKey: string): FeatureFlag | undefined {
  return overrides.find((flag) => flag.featureKey === featureKey && flag.companyId === companyId)
    ?? overrides.find((flag) => flag.featureKey === featureKey && !flag.companyId);
}

function sanitizeFeatureKey(value: string): string {
  const sanitized = value.trim().toLowerCase().replace(/[^a-z0-9:._-]/gu, '');
  if (!sanitized) {
    throw new BillingFeatureError('BILLING_FEATURE_INVALID', 'Recurso inválido.');
  }
  return sanitized;
}

export class BillingFeatureError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'BillingFeatureError';
  }
}
