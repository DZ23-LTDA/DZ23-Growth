import { describe, expect, it } from 'vitest';

import { Argon2PasswordVerifier, CredentialsService } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import {
  BillingProvisioningService,
  InMemoryBillingProvisioningRepository,
  InMemoryBillingRepository,
  NullProvisioningEmailSender,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { validEnv } from './helpers/env.js';
import { buildTestApp } from './helpers/app.js';

/**
 * Auditoria Qwen (D6c, J): a versão aceita fica escrita aqui, literal. Comparar a
 * constante com ela mesma não prova nada; trocar o texto legal publicado exige
 * atualizar este contrato de propósito.
 */
const EXPECTED_LEGAL_VERSION = '2026-07-28';

describe('Profile onboarding contract', () => {
  it('a versão legal em vigor é a que o contrato espera', () => {
    expect(LEGAL_DOCUMENT_VERSIONS).toEqual({ terms: EXPECTED_LEGAL_VERSION, privacy: EXPECTED_LEGAL_VERSION });
  });

  it('authenticates before validating a malicious completion body', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/onboarding/profile/complete',
      payload: {
        companyId: 'other-company',
        tenantId: 'other-tenant',
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    await context.close();
  });

  it('requires onboarding after self-service provisioning and completes it idempotently', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const repository = new InMemoryBillingProvisioningRepository();
    const service = new BillingProvisioningService({
      repository,
      billingRepository: new InMemoryBillingRepository({
        plans: createBillingPlansFromEnv(config.env),
      }),
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });

    const acceptedAt = new Date().toISOString();
    const provisioned = await service.provisionFromCheckout({
      checkoutSessionId: 'cs_onboarding_contract',
      planCode: 'starter',
      interval: 'monthly',
      termsAcceptedAt: acceptedAt,
      termsVersion: EXPECTED_LEGAL_VERSION,
      privacyAcceptedAt: acceptedAt,
      privacyVersion: EXPECTED_LEGAL_VERSION,
      ownerEmail: 'owner-onboarding@example.com',
      ownerName: 'Owner Onboarding',
      companyName: 'Onboarding Company',
      tenantSlug: 'onboarding-company',
      companySlug: 'onboarding-company',
    });

    await expect(service.getProfileOnboardingStatus({
      tenantId: provisioned.tenantId,
      companyId: provisioned.companyId,
    })).resolves.toEqual({
      onboardingRequired: true,
      nextRoute: '/onboarding',
      completedAt: null,
    });

    const first = await service.completeProfileOnboarding({
      tenantId: provisioned.tenantId,
      companyId: provisioned.companyId,
      actorId: provisioned.userId,
    });
    const repeated = await service.completeProfileOnboarding({
      tenantId: provisioned.tenantId,
      companyId: provisioned.companyId,
      actorId: provisioned.userId,
    });

    expect(first).toMatchObject({
      completed: true,
      onboardingRequired: false,
      nextRoute: null,
    });
    expect(repeated).toEqual(first);
    await expect(service.getProfileOnboardingStatus({
      tenantId: provisioned.tenantId,
      companyId: provisioned.companyId,
    })).resolves.toEqual({
      onboardingRequired: false,
      nextRoute: null,
      completedAt: first.completedAt,
    });
  });
});
