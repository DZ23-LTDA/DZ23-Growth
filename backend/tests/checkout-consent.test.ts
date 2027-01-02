import { describe, expect, it, vi } from 'vitest';

import {
  BillingProvisioningService,
  InMemoryBillingProvisioningRepository,
  InMemoryBillingRepository,
  NullProvisioningEmailSender,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { Argon2PasswordVerifier, CredentialsService } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import { handleCreatePublicCheckoutSession } from '../api/src/routes/billing/billing.handlers.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { buildTestApp } from './helpers/app.js';

import type { AppEnv } from '../api/src/config/env.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * Consentimento do checkout (A03). O servidor fabricava o aceite: gravava
 * "aceito agora, versão X" para qualquer pedido com `termsAccepted: true`, sem
 * saber que versão o cliente leu nem quando. Agora o corpo traz o aceite
 * explícito e o servidor recusa sem ele.
 */
const consents = {
  termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
  privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
  // D6b: o aceite precisa estar nas últimas 24 h — data relativa, não fixa.
  acceptedAt: new Date(Date.now() - 60_000).toISOString(),
};

const corpo = {
  ownerEmail: 'dona@example.com',
  ownerName: 'Dona Teste',
  companyName: 'Empresa Teste',
  planCode: 'business',
  interval: 'yearly',
  successUrl: 'https://app.dz23.com.br/checkout/success',
  cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
};

describe('checkout público exige o aceite explícito', () => {
  it.each([
    ['sem consents', {}],
    ['consents vazio', { consents: {} }],
    ['sem versão dos termos', { consents: { ...consents, termsVersion: '' } }],
    ['sem data do aceite', { consents: { termsVersion: consents.termsVersion, privacyVersion: consents.privacyVersion } }],
    ['data inválida', { consents: { ...consents, acceptedAt: 'ontem' } }],
    ['versão que não é a publicada', { consents: { ...consents, privacyVersion: '1999-01-01' } }],
  ])('%s → 400 CONSENT_REQUIRED', async (_nome, extra) => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/billing/checkout/public-session',
        payload: { ...corpo, ...extra },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'CONSENT_REQUIRED' });
    } finally {
      await context.close();
    }
  });

  it('o aceite que chega ao Stripe é o do cliente, não um carimbo do servidor', async () => {
    const prepare = vi.fn((input: Record<string, unknown>) => ({ ...input, tenantSlug: 't', companySlug: 'c' }));
    const createPublicCheckoutSession = vi.fn(async () => ({ checkoutSessionId: 'cs_1', url: 'https://checkout.stripe.test/x', provider: 'stripe' }));
    const app = {
      config: { get: (key: string) => (key === 'APP_PUBLIC_URL' ? 'https://app.dz23.com.br' : key === 'BILLING_RETURN_URL_ORIGINS' ? [] : '') },
      billingProvisioning: { ensurePublicCheckoutAllowed: vi.fn(async () => undefined), preparePublicCheckout: prepare, recordConsentOrigin: vi.fn(async () => undefined) },
      billing: { createPublicCheckoutSession },
    } as unknown as FastifyInstance;

    await handleCreatePublicCheckoutSession({ id: 'req', ip: '203.0.113.9', headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0' }, body: { ...corpo, consents, trial: false } } as unknown as FastifyRequest, app);

    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({
      termsVersion: consents.termsVersion,
      privacyVersion: consents.privacyVersion,
      termsAcceptedAt: consents.acceptedAt,
      privacyAcceptedAt: consents.acceptedAt,
      planCode: 'business',
      interval: 'yearly',
    }));
    expect(app.billingProvisioning.recordConsentOrigin).toHaveBeenCalledWith(expect.objectContaining({ checkoutSessionId: 'cs_1', termsVersion: consents.termsVersion, acceptedAt: consents.acceptedAt, ip: '203.0.113.9' }));
    expect(JSON.stringify(createPublicCheckoutSession.mock.calls)).not.toContain('203.0.113.9');
  });
});

describe('o consentimento gravado é único por checkout', () => {
  it('repetir o mesmo checkout grava um consentimento só, com plano, ciclo e usuário, sem IP', async () => {
    const repository = new InMemoryBillingProvisioningRepository();
    const service = new BillingProvisioningService({
      repository,
      billingRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv({} as AppEnv) }),
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: 'https://app.dz23.com.br',
    });
    const entrada = {
      checkoutSessionId: 'cs_consent_1',
      ownerEmail: 'dona@example.com',
      ownerName: 'Dona Teste',
      companyName: 'Empresa Teste',
      tenantSlug: 'empresa-teste',
      companySlug: 'empresa-teste',
      planCode: 'business',
      interval: 'yearly',
      termsVersion: consents.termsVersion,
      privacyVersion: consents.privacyVersion,
      termsAcceptedAt: consents.acceptedAt,
      privacyAcceptedAt: consents.acceptedAt,
    } as const;

    const primeiro = await service.provisionFromCheckout(entrada);
    await service.provisionFromCheckout(entrada);

    const registros = [...repository.onboarding.values()].filter((item) => item.checkoutSessionId === 'cs_consent_1');
    expect(registros).toHaveLength(1);
    expect(registros[0]).toMatchObject({
      planCode: 'business',
      interval: 'yearly',
      userId: primeiro.userId,
      metadata: expect.objectContaining({
        termsVersion: consents.termsVersion,
        privacyVersion: consents.privacyVersion,
        termsAcceptedAt: consents.acceptedAt,
        privacyAcceptedAt: consents.acceptedAt,
      }),
    });
    expect(JSON.stringify(registros[0])).not.toMatch(/"ip"|ipAddress|remoteAddress/iu);
  });
});
