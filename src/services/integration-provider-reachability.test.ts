import { describe, expect, it } from "vitest";

import { isSelfServiceProvider, SELF_SERVICE_PROVIDER_IDS } from "./integration-connections.service";
import { isOAuthProvider } from "./integration-oauth.service";
import { INTEGRATION_PROVIDERS } from "./integrations.service";

describe("integration provider reachability", () => {
  it("does not advertise an operational company provider without a real management flow", () => {
    const developerSurfaces = new Set(["api_keys", "webhooks"]);
    const unreachable = INTEGRATION_PROVIDERS
      .filter((provider) => (provider.availability ?? "catalog") === "operational")
      .filter((provider) => (provider.scope ?? "company") === "company")
      .filter((provider) => !isSelfServiceProvider(provider.id))
      .filter((provider) => !isOAuthProvider(provider.id))
      .filter((provider) => !provider.managementPath)
      .filter((provider) => !developerSurfaces.has(provider.id))
      .map((provider) => provider.id);

    expect(unreachable).toEqual([]);
  });

  it("keeps platform-managed providers out of the company credential flow", () => {
    for (const providerId of ["meta_whatsapp", "stripe"]) {
      const provider = INTEGRATION_PROVIDERS.find((item) => item.id === providerId);
      expect(provider?.availability).toBe("managed");
      expect(isSelfServiceProvider(providerId)).toBe(false);
    }
    expect(INTEGRATION_PROVIDERS.some((item) => (item.category as string) === "credit")).toBe(false);
  });

  it("F4-J2: o emissor fiscal principal (open_notas_br, DEC-69) tem a conexão por chave na tela de Integrações", () => {
    // A tela fiscal e o cartão de saúde mandam "conecte o emissor"; sem esta entrada, a chave da empresa não tinha onde entrar.
    const provider = INTEGRATION_PROVIDERS.find((item) => item.id === "open_notas_br");
    expect(provider).toMatchObject({ category: "fiscal", primaryAuth: "api_key" });
    expect(isSelfServiceProvider("open_notas_br")).toBe(true);
  });

  it("keeps every backend self-service contract represented and catalog overrides intentional", () => {
    const providers = new Map(INTEGRATION_PROVIDERS.map((provider) => [provider.id, provider]));
    const missing = SELF_SERVICE_PROVIDER_IDS.filter((providerId) => !providers.has(providerId));
    const catalogOverrides = SELF_SERVICE_PROVIDER_IDS.filter(
      (providerId) => providers.get(providerId)?.availability === "catalog",
    );

    expect(missing).toEqual([]);
    expect(catalogOverrides).toEqual([]);
  });
});
