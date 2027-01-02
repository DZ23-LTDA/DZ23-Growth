import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { requireCheckoutConsent } from '../api/src/routes/billing/billing.schemas.js';
import * as billingRoutes from '../api/src/routes/billing/index.js';
import { handleCreatePublicCheckoutSession, handleListBillingPlans } from '../api/src/routes/billing/billing.handlers.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { PLAN_PRICES_CENTS } from '../shared/src/plan-matrix.js';
import { MARKETING_SOFIA_PROMPT } from '../api/src/plugins/public-sofia.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';

const root = path.resolve(__dirname, '..');
const read = (relative: string) => readFileSync(path.resolve(root, relative), 'utf8');

function consent(acceptedAt: string) {
  return { consents: { termsVersion: LEGAL_DOCUMENT_VERSIONS.terms, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy, acceptedAt } };
}

describe('D6b item 7 — acceptedAt só numa janela no passado e receivedAt do servidor', () => {
  it('aceita agora e até 24 h atrás', () => {
    expect(() => requireCheckoutConsent(consent(new Date().toISOString()))).not.toThrow();
    expect(() => requireCheckoutConsent(consent(new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString()))).not.toThrow();
  });

  it('recusa aceite antedatado (mais de 24 h) e aceite no futuro além da folga do relógio', () => {
    expect(() => requireCheckoutConsent(consent(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString())))
      .toThrow(expect.objectContaining({ code: 'CONSENT_REQUIRED' }));
    expect(() => requireCheckoutConsent(consent('2020-01-01T00:00:00.000Z')))
      .toThrow(expect.objectContaining({ code: 'CONSENT_REQUIRED' }));
    expect(() => requireCheckoutConsent(consent(new Date(Date.now() + 10 * 60 * 1000).toISOString())))
      .toThrow(expect.objectContaining({ code: 'CONSENT_REQUIRED' }));
  });

  it('o servidor grava o próprio receivedAt junto do aceite do cliente', async () => {
    const prepare = vi.fn((input: Record<string, unknown>) => ({ ...input, tenantSlug: 't', companySlug: 'c' }));
    const app = {
      config: { get: (key: string) => (key === 'APP_PUBLIC_URL' ? 'https://app.dz23.com.br' : key === 'BILLING_RETURN_URL_ORIGINS' ? [] : '') },
      billingProvisioning: { ensurePublicCheckoutAllowed: vi.fn(async () => undefined), preparePublicCheckout: prepare, recordConsentOrigin: vi.fn(async () => undefined) },
      billing: { createPublicCheckoutSession: vi.fn(async () => ({ checkoutSessionId: 'cs_1', url: 'https://checkout.stripe.test/x' })) },
    } as unknown as FastifyInstance;
    const acceptedAt = new Date(Date.now() - 60_000).toISOString();
    const before = Date.now();

    await handleCreatePublicCheckoutSession({
      id: 'req',
      ip: '203.0.113.9',
      headers: {},
      body: {
        ownerEmail: 'dona@example.com', ownerName: 'Dona', companyName: 'Empresa', planCode: 'business', interval: 'yearly',
        successUrl: 'https://app.dz23.com.br/checkout/success', cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
        ...consent(acceptedAt), trial: false,
      },
    } as unknown as FastifyRequest, app);

    const input = prepare.mock.calls[0]![0] as { termsAcceptedAt: string; consentReceivedAt: string };
    expect(input.termsAcceptedAt).toBe(acceptedAt);
    expect(Date.parse(input.consentReceivedAt)).toBeGreaterThanOrEqual(before);
  });
});

describe('D6b item 8 — código morto do cadastro Starter grátis removido', () => {
  it('handleCreateStarterSignup e selfServeConsent não existem mais', () => {
    expect('handleCreateStarterSignup' in billingRoutes).toBe(false);
    expect('createStarterSignupSchema' in billingRoutes).toBe(false);
    const handlers = read('api/src/routes/billing/billing.handlers.ts');
    expect(handlers).not.toMatch(/selfServeConsent|SELF_SERVE_LEGAL_VERSION|handleCreateStarterSignup/u);
    const provisioning = read('api/src/billing/provisioning/provisioning.service.ts');
    expect(provisioning).not.toMatch(/provisionFreeStarter|prepareFreeStarterSignup|free_starter_signup/u);
  });

  it("'support.remote' saiu da Sofia Enterprise (não existe na matriz D18)", () => {
    expect(read('api/src/ai/sofia/enterprise/sofia-enterprise.service.ts')).not.toMatch(/support\.remote/u);
  });

  it('o front não tem mais createStarterSignup nem o tipo do cadastro Starter', () => {
    const front = path.resolve(root, '..', 'src');
    for (const file of ['services/billing/billing-api-client.ts', 'services/billing/CheckoutRepository.ts', 'types/checkout.ts', 'pages/checkout-page.helpers.ts']) {
      const full = path.resolve(front, file);
      // Arquivo sumido ou renomeado falha: o teste não pode passar sem conferir nada (Qwen D6b).
      expect(existsSync(full), `${file} não existe mais: atualize a lista`).toBe(true);
      expect(readFileSync(full, 'utf8'), file).not.toMatch(/StarterSignup|createStarterSignup|starter\/signup/u);
    }
  });
});

describe('Qwen a — 503 de planos registra a causa', () => {
  it('handleListBillingPlans loga o erro com código e guarda cause', async () => {
    const log = { error: vi.fn() };
    const failure = new Error('connect ECONNREFUSED');
    const app = { billing: { listPlans: vi.fn(async () => { throw failure; }) } } as unknown as FastifyInstance;
    const error = await handleListBillingPlans({ id: 'req', log } as unknown as FastifyRequest, app).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'BILLING_PLANS_UNAVAILABLE', statusCode: 503 });
    expect((error as Error).cause).toBe(failure);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'BILLING_PLANS_UNAVAILABLE' }),
      expect.any(String),
    );
  });
});

describe('Qwen c — prompt comercial da Sofia lê preço da matriz e segue a D18', () => {
  it('os preços do Starter vêm de PLAN_PRICES_CENTS', () => {
    const brl = (cents: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
    for (const cents of Object.values(PLAN_PRICES_CENTS.starter)) {
      expect(MARKETING_SOFIA_PROMPT).toContain(brl(cents));
    }
  });

  it('não diz que plano maior amplia integrações ou automações', () => {
    expect(MARKETING_SOFIA_PROMPT).not.toMatch(/ampliam[^.]*integra/u);
    expect(MARKETING_SOFIA_PROMPT).not.toMatch(/ampliam[^.]*automa/u);
    expect(MARKETING_SOFIA_PROMPT).toMatch(/todas as funções/u);
    expect(read('api/src/plugins/public-sofia.ts')).not.toMatch(/R\$ 79,90|R\$ 407,49|R\$ 671,16/u);
  });

  it('DEC-67: fala os nomes exibidos (Essencial…Performance) e a faixa de faturamento só como recomendação', () => {
    expect(MARKETING_SOFIA_PROMPT).toMatch(/o Essencial custa/u);
    expect(MARKETING_SOFIA_PROMPT).toMatch(/Performance tem suporte prioritário/u);
    expect(MARKETING_SOFIA_PROMPT).not.toMatch(/\b(Starter|Professional|Business|Enterprise)\b/u);
    for (const nome of ['Essencial', 'Controle', 'Avançado', 'Performance']) expect(MARKETING_SOFIA_PROMPT).toContain(nome);
    expect(MARKETING_SOFIA_PROMPT).toContain('até R$ 81 mil/ano');
    expect(MARKETING_SOFIA_PROMPT).toContain('acima de R$ 1,5 mi/ano');
    expect(MARKETING_SOFIA_PROMPT).toMatch(/faturamento[^.]*recomenda[^.]*não limita|não bloqueia/u);
  });
});
