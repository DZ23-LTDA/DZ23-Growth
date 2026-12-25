import { describe, expect, it } from "vitest";

import { buildIntegrationsHealth } from "./integrations-health";

import type { IntegrationConnectionDto } from "@/services/integration-connections.service";
import type { SofiaObservabilitySnapshot } from "@/services/observability.service";
import type { WhatsAppRuntimeStatus } from "@/services/whatsapp-runtime-api-client";

describe("buildIntegrationsHealth", () => {
  it("reports a live WhatsApp number with the number it is connected to", () => {
    const view = buildIntegrationsHealth({ whatsapp: whatsapp(), sofia: sofia(), connections: [] });
    const evolution = find(view, "whatsapp-evolution");

    expect(evolution.status).toBe("operational");
    expect(evolution.detail).toContain("+5511999999999");
  });

  it("flags an expired Meta verification as attention rather than healthy", () => {
    const status = whatsapp();
    status.meta.phone.codeVerificationStatus = "EXPIRED";

    const meta = find(buildIntegrationsHealth({ whatsapp: status, sofia: sofia(), connections: [] }), "whatsapp-meta");

    expect(meta.status).toBe("attention");
    expect(meta.detail).toMatch(/verificação do número expirou/i);
  });

  it("tells the owner what breaks when the number is disconnected", () => {
    const status = whatsapp();
    status.evolution.connection = { state: "close", connected: false, checked: true };

    const evolution = find(buildIntegrationsHealth({ whatsapp: status, sofia: sofia(), connections: [] }), "whatsapp-evolution");

    expect(evolution.status).toBe("down");
    expect(evolution.detail).toMatch(/QR Code/i);
  });

  it("never claims health when the probe itself could not run", () => {
    const status = whatsapp();
    status.evolution.connection = { state: "connecting", connected: false, checked: false };
    const snapshot = sofia();
    snapshot.runtime.brain.llm = { configured: true, healthy: null, latencyMs: null, verified: true, providers: [] };

    const view = buildIntegrationsHealth({ whatsapp: status, sofia: snapshot, connections: [] });

    expect(find(view, "whatsapp-evolution").status).toBe("unknown");
    expect(find(view, "sofia-llm").status).toBe("unknown");
    // Meta e a memória seguem saudáveis: um probe cego não contamina os outros.
    expect(view.counts.operational).toBe(2);
    expect(view.counts.unknown).toBe(2);
  });

  it.each([
    ["sem o bloco de execução", {}],
    ["sem o cérebro", { runtime: { checkedAt: "2026-12-25T12:00:00.000Z" } }],
    ["só com metade do cérebro", { runtime: { checkedAt: "2026-12-25T12:00:00.000Z", brain: { rag: { configured: true, healthy: true, latencyMs: 3 } } } }],
  ])("uma resposta incompleta da Sofia (%s) vira 'não foi possível verificar', sem derrubar a tela", (_caso, incompleta) => {
    const view = buildIntegrationsHealth({ whatsapp: whatsapp(), sofia: incompleta as unknown as SofiaObservabilitySnapshot, connections: [] });

    expect(find(view, "sofia")).toMatchObject({ status: "unknown", detail: "Não foi possível verificar a Sofia agora." });
    expect(find(view, "whatsapp-evolution").status).toBe("operational");
  });

  it("shows a remote LLM without a probe as configured, not verified", () => {
    const snapshot = sofia();
    snapshot.runtime.brain.llm = {
      configured: true,
      healthy: null,
      latencyMs: null,
      verified: false,
      providers: [{ id: "deepseek", configured: true, healthy: null, latencyMs: null, verified: false }],
    };

    const llm = find(buildIntegrationsHealth({ whatsapp: whatsapp(), sofia: snapshot, connections: [] }), "sofia-llm");

    expect(llm.status).toBe("unknown");
    expect(llm.detail).toBe("Configurado, não verificado.");
    expect(llm.detail).not.toMatch(/ms\)|normalmente/);
  });

  it("keeps unreachable sources visible instead of silently dropping them", () => {
    const view = buildIntegrationsHealth({ whatsapp: undefined, sofia: null, connections: undefined });

    expect(view.items.map((item) => item.key)).toEqual(["whatsapp", "sofia", "connectors"]);
    expect(view.counts.unknown).toBe(3);
    expect(view.counts.operational).toBe(0);
  });

  it("shows the Sofia latency when the brain answers", () => {
    const llm = find(buildIntegrationsHealth({ whatsapp: whatsapp(), sofia: sofia(), connections: [] }), "sofia-llm");

    expect(llm.status).toBe("operational");
    expect(llm.detail).toContain("8 ms");
  });

  it("explains a connector in error with the action that fixes it", () => {
    const connections: IntegrationConnectionDto[] = [
      connection({ providerId: "deepseek", status: "error" }),
      connection({ providerId: "evolution", status: "pending_verification" }),
    ];

    const view = buildIntegrationsHealth({ whatsapp: whatsapp(), sofia: sofia(), connections });

    expect(find(view, "connector-deepseek")).toMatchObject({ name: "DeepSeek", status: "down" });
    expect(find(view, "connector-deepseek").detail).toMatch(/Reconecte/i);
    expect(find(view, "connector-evolution").status).toBe("attention");
  });

  it("says the memory is saving cut-short records when vectors are truncated", () => {
    const snapshot = sofia();
    snapshot.runtime.brain.rag = { configured: true, healthy: false, latencyMs: 6, vectorTruncation: { configured: 768, model: 1536 } };

    const rag = find(buildIntegrationsHealth({ whatsapp: whatsapp(), sofia: snapshot, connections: [] }), "sofia-rag");

    expect(rag.status).toBe("attention");
    expect(rag.detail).toContain("768");
    expect(rag.detail).toContain("1536");
    expect(rag.detail).toMatch(/cortada/i);
  });

  it("omits the Meta channel entirely when the customer never configured it", () => {
    const status = whatsapp();
    status.meta.configured = false;

    const view = buildIntegrationsHealth({ whatsapp: status, sofia: sofia(), connections: [] });

    expect(view.items.some((item) => item.key === "whatsapp-meta")).toBe(false);
  });
});

function find(view: ReturnType<typeof buildIntegrationsHealth>, key: string) {
  const item = view.items.find((entry) => entry.key === key);
  if (!item) throw new Error(`item ${key} não encontrado`);
  return item;
}

function whatsapp(): WhatsAppRuntimeStatus {
  return {
    management: { canManageInstance: false },
    meta: {
      status: "configured",
      configured: true,
      webhookUrl: "https://api.dz23.com.br/api/webhooks/meta/whatsapp",
      required: {},
      optional: {},
      apiVersion: "v25.0",
      callbackUrl: "https://api.dz23.com.br/api/webhooks/meta/whatsapp",
      outboundConfigured: true,
      signatureValidationConfigured: true,
      phone: { checked: true, status: "CONNECTED", codeVerificationStatus: "VERIFIED" },
    },
    evolution: {
      status: "configured",
      configured: true,
      webhookUrl: "https://api.dz23.com.br/api/webhooks/evolution/whatsapp",
      required: {},
      optional: {},
      instanceDefaultConfigured: true,
      connection: { state: "open", connected: true, checked: true, connectedPhoneNumber: "+5511999999999" },
    },
    sofia: {
      nativePipelineEnabled: true,
      inboundCanReply: true,
    },
  };
}

function sofia(): SofiaObservabilitySnapshot {
  return {
    runtime: {
      checkedAt: "2026-08-22T05:00:00.000Z",
      enterpriseEnabled: true,
      brain: {
        name: "Cerebrosofia",
        architecture: "native",
        llm: { configured: true, healthy: true, latencyMs: 8, verified: true, providers: [{ id: "ollama", configured: true, healthy: true, latencyMs: 8, verified: true }] },
        rag: { configured: true, healthy: true, latencyMs: 6 },
      },
      capabilities: [],
    },
  } as unknown as SofiaObservabilitySnapshot;
}

function connection(overrides: Partial<IntegrationConnectionDto>): IntegrationConnectionDto {
  return {
    id: "connection-1",
    providerId: "notion",
    status: "connected",
    lastTestedAt: "2026-08-11T23:46:45.000Z",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-11T23:46:45.000Z",
    ...overrides,
  } as IntegrationConnectionDto;
}
