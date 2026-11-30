import { describe, expect, it } from "vitest";

import { PLATFORM_INTEGRATION_IDS, PLATFORM_V1_PROVIDER_IDS } from "./platform-admin";

// F0-B5b: o catálogo do Admin Master lista exatamente os 9 provedores da v1 (o mesmo registro do
// backend) mais a infraestrutura da plataforma.
const V1_PROVIDERS = [
  "meta_whatsapp", "evolution", "focus_nfe", "stripe", "resend", "smtp", "google_workspace", "deepseek", "ollama_cloud",
];
const INFRA = ["minio", "qdrant", "posthog", "sentry", "grafana", "web_push"];

describe("catálogo de integrações do Admin Master (v1)", () => {
  it("tem exatamente os provedores da v1", () => {
    expect([...PLATFORM_V1_PROVIDER_IDS].sort()).toEqual([...V1_PROVIDERS].sort());
  });

  it("aceita só provedores da v1 e a infraestrutura", () => {
    expect([...PLATFORM_INTEGRATION_IDS].sort()).toEqual([...V1_PROVIDERS, ...INFRA].sort());
  });
});
