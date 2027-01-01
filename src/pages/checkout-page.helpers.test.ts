import { describe, expect, it } from "vitest";
import { LEGAL_DOCUMENT_VERSIONS } from "@matrix";
import { ApiError } from "@/lib/http/ApiError";
import {
  buildAuthenticatedCheckoutRequest,
  buildCheckoutUrls,
  buildPublicCheckoutRequest,
  canStartCheckout,
  checkoutErrorMessage,
  isAlreadyCustomerError,
} from "./checkout-page.helpers";
import type { BillingPlanDto } from "@/services/billing/billing-api-client";

function billingPlan(code: BillingPlanDto["code"], checkout: BillingPlanDto["checkout"]): BillingPlanDto {
  return {
    id: `plan_${code}`,
    code,
    name: code,
    status: "active",
    checkout,
    limits: {},
    permissions: [],
    createdAt: "2026-07-13T00:00:00.000Z",
    updatedAt: "2026-07-13T00:00:00.000Z",
  };
}

describe("checkout URL builders", () => {
  it("builds canonical same-origin checkout return URLs", () => {
    expect(
      buildCheckoutUrls({
        origin: "https://app.dz23.com.br/",
        planCode: "professional",
        interval: "monthly",
      }),
    ).toEqual({
      successUrl: "https://app.dz23.com.br/checkout/success?plan=professional&cycle=monthly",
      cancelUrl: "https://app.dz23.com.br/checkout/cancel?plan=professional&cycle=monthly",
    });
  });

  it("marks first-access public checkout success URLs", () => {
    expect(
      buildCheckoutUrls({
        origin: "https://app.dz23.com.br",
        planCode: "business",
        interval: "yearly",
        firstAccess: true,
      }).successUrl,
    ).toBe("https://app.dz23.com.br/checkout/success?plan=business&cycle=yearly&firstAccess=1");
  });
});

describe("checkout request builders", () => {
  it("builds authenticated checkout payloads expected by the backend", () => {
    expect(
      buildAuthenticatedCheckoutRequest({
        tenantId: "tenant_123",
        companyId: "company_123",
        planCode: "business",
        interval: "yearly",
        origin: "https://app.dz23.com.br",
      }),
    ).toEqual({
      tenantId: "tenant_123",
      companyId: "company_123",
      planCode: "business",
      interval: "yearly",
      successUrl: "https://app.dz23.com.br/checkout/success?plan=business&cycle=yearly",
      cancelUrl: "https://app.dz23.com.br/checkout/cancel?plan=business&cycle=yearly",
    });
  });

  it("builds trimmed public checkout payloads and omits blank phone", () => {
    expect(
      buildPublicCheckoutRequest({
        ownerName: "  Leandro Prado  ",
        ownerEmail: "  leandro@example.com  ",
        companyName: "  Loja Exemplo  ",
        phone: "   ",
        planCode: "professional",
        interval: "monthly",
        origin: "https://app.dz23.com.br",
        acceptedAt: "2026-11-28T10:00:00.000Z",
        trial: false,
      }),
    ).toEqual({
      trial: false,
      ownerName: "Leandro Prado",
      ownerEmail: "leandro@example.com",
      companyName: "Loja Exemplo",
      planCode: "professional",
      interval: "monthly",
      consents: {
        termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
        privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
        acceptedAt: "2026-11-28T10:00:00.000Z",
      },
      successUrl: "https://app.dz23.com.br/checkout/success?plan=professional&cycle=monthly&firstAccess=1",
      cancelUrl: "https://app.dz23.com.br/checkout/cancel?plan=professional&cycle=monthly",
    });
  });

  it("builds Enterprise public checkout payloads without sales handoff", () => {
    expect(
      buildPublicCheckoutRequest({
        ownerName: "  Enterprise Owner  ",
        ownerEmail: "  enterprise@example.com  ",
        companyName: "  Enterprise Company  ",
        phone: "+55 61 99999-0000",
        planCode: "enterprise",
        interval: "monthly",
        origin: "https://app.dz23.com.br",
        acceptedAt: "2026-11-28T10:00:00.000Z",
        trial: { document: " 11.222.333/0001-81 ", verificationId: "v-1", code: " 123456 " },
      }),
    ).toEqual({
      document: "11.222.333/0001-81",
      trialVerification: { id: "v-1", code: "123456" },
      ownerName: "Enterprise Owner",
      ownerEmail: "enterprise@example.com",
      companyName: "Enterprise Company",
      phone: "+55 61 99999-0000",
      planCode: "enterprise",
      interval: "monthly",
      consents: {
        termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
        privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
        acceptedAt: "2026-11-28T10:00:00.000Z",
      },
      successUrl: "https://app.dz23.com.br/checkout/success?plan=enterprise&cycle=monthly&firstAccess=1",
      cancelUrl: "https://app.dz23.com.br/checkout/cancel?plan=enterprise&cycle=monthly",
    });
  });
});

describe("checkout availability guard", () => {
  it("D6b: Starter também exige o price do ciclo configurado (não pula a checagem)", () => {
    const semStarter = [billingPlan("professional", { provider: "stripe", monthly: true, yearly: false })];
    expect(canStartCheckout(semStarter, "starter", "monthly")).toBe(false);
    const starterSoMensal = [billingPlan("starter", { provider: "stripe", monthly: true, yearly: false })];
    expect(canStartCheckout(starterSoMensal, "starter", "monthly")).toBe(true);
    expect(canStartCheckout(starterSoMensal, "starter", "yearly")).toBe(false);
  });

  it("blocks paid plans without backend pricing", () => {
    const plans = [
      billingPlan("professional", { provider: "stripe", monthly: true, yearly: false }),
      billingPlan("business", { provider: "stripe", monthly: false, yearly: true }),
      billingPlan("enterprise", { provider: "none", monthly: false, yearly: false }),
    ];

    expect(canStartCheckout(plans, "professional", "monthly")).toBe(true);
    expect(canStartCheckout(plans, "professional", "yearly")).toBe(false);
    expect(canStartCheckout(plans, "business", "monthly")).toBe(false);
    expect(canStartCheckout(plans, "business", "yearly")).toBe(true);
    expect(canStartCheckout(plans, "enterprise", "monthly")).toBe(false);
  });
});

describe("checkoutErrorMessage", () => {
  it("maps existing public onboarding email conflicts to a safe action", () => {
    const error = new ApiError({
      code: "conflict",
      httpStatus: 409,
      message: "Billing onboarding email is already registered.",
      details: { code: "BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED" },
    });

    expect(checkoutErrorMessage(error)).toBe(
      "Este e-mail já possui acesso ao DZ23. Entre com sua conta ou use recuperar senha antes de alterar o plano.",
    );
  });

  it("cada recusa do servidor aparece com o próprio texto; só a de quem já tem conta manda entrar", () => {
    const recusa = (serverCode: string, message: string) => new ApiError({ code: "conflict", httpStatus: 409, message, details: { serverCode } });
    const pago = recusa("BILLING_CHECKOUT_ALREADY_PAID", "Esta contratação já foi concluída e a conta está sendo criada.");
    const cliente = recusa("BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED", "x");
    expect([checkoutErrorMessage(pago), isAlreadyCustomerError(pago)]).toEqual(["Esta contratação já foi concluída e a conta está sendo criada.", false]);
    expect([checkoutErrorMessage(cliente), isAlreadyCustomerError(cliente)]).toEqual([expect.stringContaining("Este e-mail já possui acesso ao DZ23"), true]);
  });

  it("maps unavailable checkout to automatic checkout retry guidance", () => {
    expect(checkoutErrorMessage(new Error("CHECKOUT_UNAVAILABLE"))).toBe(
      "Checkout temporariamente indisponível para este plano. Tente novamente em instantes ou escolha outro ciclo.",
    );
  });

  it("maps non-checkoutable plans to automatic activation guidance", () => {
    expect(checkoutErrorMessage(new Error("CHECKOUT_INVALID_PLAN"))).toBe(
      "Este plano não está disponível para ativação automática.",
    );
  });
});
