import { describe, expect, it } from 'vitest';
import { createDeploymentPlan } from '../api/src/operational-onboarding/deployment-plan.js';
import { InMemoryDeploymentPlanStore } from '../api/src/operational-onboarding/deployment-plan.js';
import { OperationalOnboardingService } from '../api/src/operational-onboarding/operational-onboarding.service.js';
import type { OperationalOnboardingWriteInput } from '../api/src/operational-onboarding/operational-onboarding.types.js';

const input = {
  businessType: 'servicos' as const,
  requestedModules: ['CRM', 'Agenda'],
  wantsSofia: true,
  teamSize: '2-5' as const,
  channels: ['WhatsApp'] as const,
  billingMethods: ['PIX'] as const,
  attendance: 'hibrido' as const,
};

describe('deployment plan recommendation engine', () => {
  it('is deterministic, versioned and exposes an industry pack as composition', () => {
    const first = createDeploymentPlan(input);
    const second = createDeploymentPlan({ ...input, requestedModules: ['Agenda', 'CRM'] });
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      id: expect.stringMatching(/^dp_[a-f0-9]{24}$/),
      rulesVersion: '2026-09-05.1',
      status: 'DRAFT',
      industryPack: { id: 'services', version: '2.0.0', variationName: 'Serviços' },
    });
    expect(first.industryPack.primaryModuleId).toBe('crm');
    expect(first.industryPack.requiredModules).toEqual(['crm']);
    expect(first.industryPack.recommendedModules).toEqual(expect.arrayContaining(['contacts', 'products', 'tasks']));
    expect(first.industryPack.moduleIds).toEqual(expect.arrayContaining(['crm', 'contacts', 'calendar']));
    expect(first.recommendedModules).toContain('calendar');
    expect(first.recommendedModules).toContain('crm');
    expect(first.recommendedIntegrations).toEqual(['whatsapp-provider', 'payment-provider']);
  });

  it('changes identity when a business answer changes', () => {
    expect(createDeploymentPlan({ ...input, teamSize: 'solo' }).id).not.toBe(createDeploymentPlan(input).id);
  });

  it('keeps an interrupted apply reconcilable and completes it idempotently on retry', async () => {
    const plans = new InMemoryDeploymentPlanStore();
    let attempts = 0;
    const writer = {
      complete: async (write: OperationalOnboardingWriteInput) => {
        attempts += 1;
        if (attempts === 1) throw new Error('simulated interruption');
        return {
          completed: true as const,
          completedAt: '2026-09-05T00:00:00.000Z',
          onboardingRequired: false as const,
          nextRoute: null,
          activationStatus: 'profile_complete' as const,
          activatedModules: write.entitledModuleIds ?? [],
          unavailableModules: write.unavailableModules ?? [],
          nichePackage: { id: 'services', version: 2 as const, familyName: 'Serviços', variationName: 'Serviços' },
        };
      },
    };
    const service = new OperationalOnboardingService(writer, undefined, undefined, plans);
    const scope = {
      tenantId: 'tenant-a', companyId: 'company-a', actorId: 'owner-a', companyName: 'Consultoria A',
      settings: { segment: 'Serviços' }, skill: 'Serviços', offeringDescription: 'Consultoria', hours: '09h-18h',
      ...input,
    };
    const plan = await service.recommend(scope);
    await service.review({ ...scope, deploymentPlanId: plan.id });
    await expect(service.complete({ ...scope, deploymentPlanId: plan.id })).rejects.toThrow('simulated interruption');
    expect([...plans.plans.values()][0]?.status).toBe('APPLYING');
    await expect(service.complete({ ...scope, deploymentPlanId: plan.id })).resolves.toMatchObject({ completed: true });
    expect([...plans.plans.values()][0]?.status).toBe('APPLIED');
  });
});
