import { describe, expect, it } from "vitest";

import { INTEGRATION_PROVIDERS } from "./integrations.service";

// Escopo da v1 (F0-B5): o catálogo de integrações do frontend mostra só os
// provedores mantidos, com os mesmos ids do registro do backend.
const V1_INTEGRATION_PROVIDERS = [
  "meta_whatsapp",
  "evolution",
  "focus_nfe",
  "stripe",
  "resend",
  "smtp",
  "google_workspace",
  "deepseek",
  "ollama_cloud",
  // F4-J2 (DEC-69): emissor fiscal principal, já no registro do backend desde a D5.
  "open_notas_br",
];

// Recursos do próprio DZ23 (painel API & Desenvolvedores), não provedores externos.
const DZ23_DEVELOPER_RESOURCES = ["webhooks", "api_keys"];

describe("escopo do catálogo de integrações (v1)", () => {
  it("lista exatamente os provedores da v1 e os recursos de desenvolvedor do DZ23", () => {
    const ids = INTEGRATION_PROVIDERS.map((provider) => provider.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...V1_INTEGRATION_PROVIDERS, ...DZ23_DEVELOPER_RESOURCES].sort());
  });

  it("não tem mais a entrada fiscal Notazz (DEC-37)", () => {
    expect(INTEGRATION_PROVIDERS.some((provider) => provider.id === "notazz")).toBe(false);
    expect(INTEGRATION_PROVIDERS.filter((provider) => provider.category === "fiscal").map((provider) => provider.id)).toEqual(["focus_nfe", "open_notas_br"]);
  });

  it("nenhum provedor aponta para a página duplicada de provedores WhatsApp", () => {
    expect(INTEGRATION_PROVIDERS.some((provider) => provider.managementPath === "/dashboard/whatsapp/provedores")).toBe(false);
  });
});
