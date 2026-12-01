import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { billingOnboardingRequests } from '../billing/provisioning/provisioning.schema.js';
import { companySettings } from '../companies/settings/company-settings.schema.js';
import { companies } from '../membership/repositories/membership.schema.js';
import { workspaceRecords } from '../workspace-records/workspace-records.schema.js';
import { operationalOnboardingAuditEvents } from './operational-onboarding.schema.js';
import { OperationalOnboardingError, operationalNichePackageView, requestedOperationalModuleIds } from './operational-onboarding.types.js';
import { companySettingsAuditEvent } from '../companies/settings/company-settings.service.js';
import type { CompanySettings } from '../companies/settings/company-settings.types.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { OperationalOnboardingInput, OperationalOnboardingResult, OperationalOnboardingWriteInput } from './operational-onboarding.types.js';
import { resolveBusinessNichePackage } from './business-niche-packages.js';

export class OperationalOnboardingRepository {
  constructor(private readonly database: DatabaseService, private readonly now: () => Date = () => new Date()) {}
  async complete(input: OperationalOnboardingWriteInput): Promise<OperationalOnboardingResult> {
    return this.database.withTenantScope(input, async (tx) => {
      const onboardingRows = await tx.select().from(billingOnboardingRequests).where(and(eq(billingOnboardingRequests.tenantId, input.tenantId), eq(billingOnboardingRequests.companyId, input.companyId))).orderBy(desc(billingOnboardingRequests.createdAt)).limit(1).for('update');
      const onboarding = onboardingRows[0]; if (!onboarding) throw new OperationalOnboardingError('OPERATIONAL_ONBOARDING_NOT_FOUND', 'Operational onboarding is not available for this company.', 404);
      const auditRows = await tx.select().from(operationalOnboardingAuditEvents).where(and(eq(operationalOnboardingAuditEvents.onboardingRequestId, onboarding.id), eq(operationalOnboardingAuditEvents.action, 'onboarding.completed'))).limit(1);
      const priorAudit = auditRows[0];
      if (priorAudit && onboarding.profileOnboardingCompletedAt) {
        if (priorAudit.activatedModules && priorAudit.nichePackage) {
          return storedReceipt(priorAudit.occurredAt, priorAudit.activationStatus, priorAudit.activatedModules, priorAudit.unavailableModules ?? [], priorAudit.nichePackage);
        }
        throw new OperationalOnboardingError(
          'OPERATIONAL_ONBOARDING_AUDIT_INCOMPLETE',
          'The stored onboarding receipt is incomplete and must be reconciled before it can be replayed.',
          409,
        );
      }
      const companyRows = await tx.select().from(companies).where(and(eq(companies.id, input.companyId), eq(companies.tenantId, input.tenantId))).limit(1).for('update');
      if (!companyRows[0]) throw new OperationalOnboardingError('OPERATIONAL_ONBOARDING_COMPANY_NOT_FOUND', 'Company was not found.', 404);
      const now = this.now(); await tx.update(companies).set({ name: input.companyName, updatedAt: now }).where(and(eq(companies.id, input.companyId), eq(companies.tenantId, input.tenantId)));
      const currentSettings = await tx.select().from(companySettings).where(and(eq(companySettings.tenantId, input.tenantId), eq(companySettings.companyId, input.companyId), isNull(companySettings.deletedAt))).limit(1);
      const settingsValues = { ...input.settings, updatedBy: input.actorId, updatedAt: now };
      // F1-FIX5 item 2.7: evento das configurações da empresa na mesma transação (padrão da D3).
      const settingsEvent = companySettingsAuditEvent(input, currentSettings[0] as unknown as CompanySettings | undefined, { ...(currentSettings[0] ?? {}), ...settingsValues } as unknown as CompanySettings);
      if (currentSettings[0]) await tx.update(companySettings).set(settingsValues).where(and(eq(companySettings.id, currentSettings[0].id), eq(companySettings.tenantId, input.tenantId), eq(companySettings.companyId, input.companyId))); else await tx.insert(companySettings).values({ id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, ...settingsValues, createdBy: input.actorId, createdAt: now });
      const layoutRows = await tx.select().from(workspaceRecords).where(and(eq(workspaceRecords.tenantId, input.tenantId), eq(workspaceRecords.companyId, input.companyId), eq(workspaceRecords.resource, 'modules'), isNull(workspaceRecords.deletedAt))).orderBy(desc(workspaceRecords.updatedAt));
      const activatedModules = input.entitledModuleIds ?? requestedOperationalModuleIds(input.requestedModules, input.businessType);
      const unavailableModules = input.unavailableModules ?? [];
      const manifest = resolveBusinessNichePackage(input.businessType);
      for (const moduleId of activatedModules) {
        const existing = layoutRows.find((row) => { const data = asObject(row.data); return data.recordType === 'module_state' && data.moduleId === moduleId; });
        const settings = { ...asObject(asObject(existing?.data).settings), configuredBy: 'onboarding', segment: input.skill ?? input.settings.segment ?? '', ...(moduleId === 'sofia-ai' ? { nicheIntelligence: manifest.intelligence } : {}), attendance: input.attendance, teamSize: input.teamSize, channels: input.channels, billingMethods: input.billingMethods };
        const previous = asObject(existing?.data);
        const data = {
          ...previous,
          recordType: 'module_state',
          moduleId,
          enabled: true,
          status: 'INSTALLED',
          installedAt: typeof previous.installedAt === 'string' ? previous.installedAt : now.toISOString(),
          settings,
        };
        if (existing) await tx.update(workspaceRecords).set({ data, updatedBy: input.actorId, updatedAt: now }).where(and(eq(workspaceRecords.id, existing.id), eq(workspaceRecords.tenantId, input.tenantId), eq(workspaceRecords.companyId, input.companyId)));
        else await tx.insert(workspaceRecords).values({ id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: 'modules', data, createdBy: input.actorId, updatedBy: input.actorId, createdAt: now, updatedAt: now });
      }
      const layoutRecord = layoutRows.find((row) => (row.data as { recordType?: unknown }).recordType === 'workspace_layout'); const currentData = asObject(layoutRecord?.data); const currentLayout = asObject(currentData.layout); const preferences = asObject(currentLayout.preferences);
      const nichePackage = operationalNichePackageView(input.businessType);
      const activationStatus = activationStatusFor(input, unavailableModules);
      const initialOnboarding = { profileSavedAt: now.toISOString(), activationStatus, ...(activationStatus === 'profile_complete' ? { completedAt: now.toISOString() } : {}), company: { name: input.companyName, ...input.settings, segment: nichePackage.familyName }, businessType: input.businessType, nichePackage, requestedModules: input.requestedModules, wantsSofia: input.wantsSofia, skill: nichePackage.variationName, offeringDescription: input.offeringDescription, teamSize: input.teamSize, channels: input.channels, billingMethods: input.billingMethods, attendance: input.attendance, hours: input.hours };
      const currentFavorites = Array.isArray(currentLayout.favorites) ? currentLayout.favorites.filter((value): value is string => typeof value === 'string') : [];
      const layoutData = { recordType: 'workspace_layout', layout: { favorites: [...new Set([...currentFavorites, ...activatedModules])], recents: Array.isArray(currentLayout.recents) ? currentLayout.recents : [], preferences: { ...preferences, initialOnboarding } } };
      if (layoutRecord) await tx.update(workspaceRecords).set({ data: layoutData, updatedBy: input.actorId, updatedAt: now }).where(and(eq(workspaceRecords.id, layoutRecord.id), eq(workspaceRecords.tenantId, input.tenantId), eq(workspaceRecords.companyId, input.companyId))); else await tx.insert(workspaceRecords).values({ id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: 'modules', data: layoutData, createdBy: input.actorId, updatedBy: input.actorId, createdAt: now, updatedAt: now });
      await tx.update(billingOnboardingRequests).set({ profileOnboardingCompletedAt: now, profileOnboardingCompletedBy: input.actorId, updatedAt: now }).where(and(eq(billingOnboardingRequests.id, onboarding.id), eq(billingOnboardingRequests.tenantId, input.tenantId), eq(billingOnboardingRequests.companyId, input.companyId), isNull(billingOnboardingRequests.profileOnboardingCompletedAt)));
      if (settingsEvent && input.audit) await input.audit([{ ...settingsEvent, summary: `Concluiu o cadastro inicial da empresa: ${settingsEvent.summary}` }], tx as unknown as DatabaseTransaction);
      await tx.insert(operationalOnboardingAuditEvents).values({ id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, onboardingRequestId: onboarding.id, actorId: input.actorId, action: 'onboarding.completed', activationStatus, businessType: input.businessType, activatedModules, unavailableModules, nichePackage, requestId: input.requestId, occurredAt: now });
      return result(input, now, activatedModules, unavailableModules);
    });
  }
}
function asObject(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function activationStatusFor(input: OperationalOnboardingInput, unavailableModules: OperationalOnboardingResult['unavailableModules']): OperationalOnboardingResult['activationStatus'] { return unavailableModules.length > 0 ? 'plan_upgrade_required' : input.channels.includes('WhatsApp') ? 'channel_pending' : 'profile_complete'; }
function result(input: OperationalOnboardingInput, completedAt: Date, activatedModules: string[], unavailableModules: OperationalOnboardingResult['unavailableModules']): OperationalOnboardingResult { return storedResult(completedAt, activationStatusFor(input, unavailableModules), activatedModules, unavailableModules, input.businessType); }
function storedResult(completedAt: Date, activationStatus: string, activatedModules: string[], unavailableModules: OperationalOnboardingResult['unavailableModules'], businessType: OperationalOnboardingInput['businessType']): OperationalOnboardingResult {
  return storedReceipt(completedAt, activationStatus, activatedModules, unavailableModules, operationalNichePackageView(businessType));
}
function storedReceipt(completedAt: Date, activationStatus: string, activatedModules: string[], unavailableModules: OperationalOnboardingResult['unavailableModules'], nichePackage: OperationalOnboardingResult['nichePackage']): OperationalOnboardingResult {
  if (activationStatus !== 'channel_pending' && activationStatus !== 'profile_complete' && activationStatus !== 'plan_upgrade_required') throw new OperationalOnboardingError('OPERATIONAL_ONBOARDING_AUDIT_INVALID', 'Operational onboarding audit result is invalid.', 500);
  return { completed: true, completedAt: completedAt.toISOString(), onboardingRequired: false, nextRoute: null, activationStatus, activatedModules, unavailableModules, nichePackage };
}
