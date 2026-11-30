import { beforeEach, describe, expect, it, vi } from 'vitest';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('@/lib/api', () => ({ api: { post } }));

import { OperationalOnboardingApiClient } from './operational-onboarding.service';

describe('OperationalOnboardingApiClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('submits the complete operational profile through the atomic backend contract', async () => {
    const result = {
      completed: true as const,
      completedAt: '2026-07-25T19:00:00.000Z',
      onboardingRequired: false as const,
      nextRoute: null,
      activationStatus: 'channel_pending' as const,
      activatedModules: ['contacts', 'crm', 'calendar', 'contracts'],
      unavailableModules: [],
      nichePackage: { id: 'servicos', version: 1, familyName: 'Serviços', variationName: 'Serviços' },
    };
    post.mockResolvedValue({ data: result });
    const payload = {
      companyName: 'Empresa A',
      businessType: 'servicos' as const,
      settings: { phone: '11999999999', segment: 'Serviços' },
      requestedModules: ['CRM', 'WhatsApp'],
      wantsSofia: true,
      offeringDescription: 'Manutenção de equipamentos',
      teamSize: '2-5' as const,
      channels: ['WhatsApp', 'Chat'] as Array<'WhatsApp' | 'Chat'>,
      billingMethods: ['PIX', 'Cartão'] as Array<'PIX' | 'Cartão'>,
      attendance: 'hibrido' as const,
      hours: 'Seg-Sex 09h-18h',
      deploymentPlanId: 'dp_1234567890abcdef12345678',
    };

    await expect(OperationalOnboardingApiClient.complete(payload)).resolves.toEqual(result);
    expect(post).toHaveBeenCalledWith(
      '/api/onboarding/operational/complete',
      payload,
      expect.objectContaining({
        retry: false,
        idempotencyKey: 'operational-onboarding:dp_1234567890abcdef12345678',
        skipGlobalErrorHandler: true,
      }),
    );
  });
});
