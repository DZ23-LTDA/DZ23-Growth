import { describe, expect, it } from "vitest";

import {
  IntegrationProviderRegistry,
  integrationProviderIds,
} from "../api/src/integration-connections/index.js";

// Escopo da v1 (F0-B5, D4/D10/D22): o registro de integrações tem exatamente
// estes provedores. Qualquer provedor novo exige decisão de produto antes.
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
  // F3-E1 (DEC-57; decisão da F3): credenciais POR EMPRESA dos provedores de cobrança.
  "pix_bcb",
  "parceiro_asaas",
  "stripe_connect",
  // F4-D5 (DEC-69, decisão da F4): chave de API do emissor fiscal principal, por empresa.
  "open_notas_br",
  // F7-A6 (GOAL §13, plano da F7): lojas e marketplaces. Shopify e Hotmart voltam como lojas.
  "mercado_livre",
  "shopee",
  "nuvemshop",
  "tray",
  "shopify",
  "loja_integrada",
  "hotmart",
] as const;

describe("escopo do registro de integrações (v1)", () => {
  it("o registro tem exatamente os provedores da v1", () => {
    const registry = new IntegrationProviderRegistry();
    const ids = registry.list().map((item) => item.id);
    expect([...ids].sort()).toEqual([...V1_INTEGRATION_PROVIDERS].sort());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("a lista de ids aceitos pela API é a mesma do registro", () => {
    expect([...integrationProviderIds].sort()).toEqual([...V1_INTEGRATION_PROVIDERS].sort());
  });

  it.each([
    "telegram", "elevenlabs", "deepgram", "openai_speech", "slack", "notion", "hubspot",
    "pipedrive", "twilio", "woocommerce", "anthropic", "gemini", "groq", "openai",
    "openrouter", "mistral", "xai", "cohere", "perplexity", "ollama", "kiwify",
    "vtex", "monetizze", "serasa_experian", "imei_info", "api_placas",
  ])("recusa o provedor removido %s", (providerId) => {
    const registry = new IntegrationProviderRegistry();
    expect(() => registry.get(providerId as never)).toThrowError(
      expect.objectContaining({ code: "INTEGRATION_PROVIDER_UNSUPPORTED" }),
    );
  });
});
