import { describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { WhatsAppRuntimeApiClient } from "./whatsapp-runtime-api-client";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
}));

describe("WhatsAppRuntimeApiClient", () => {
  it("parses the canonical API envelope", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      success: true,
      data: {
        meta: {
          status: "configured",
          configured: true,
          webhookUrl: "https://api.dz23.com.br/api/webhooks/meta/whatsapp",
          callbackUrl: "https://api.dz23.com.br/api/webhooks/meta/whatsapp",
          apiVersion: "v23.0",
          outboundConfigured: true,
          signatureValidationConfigured: true,
          required: { accessToken: true },
          optional: { appSecret: true },
        },
        evolution: {
          status: "partial",
          configured: false,
          webhookUrl: "https://api.dz23.com.br/api/webhooks/evolution/whatsapp",
          required: { apiUrl: true, apiKey: false },
          optional: {},
          instanceDefaultConfigured: false,
          connection: {
            state: "connecting",
            connected: false,
            checked: true,
          },
        },
        sofia: {
          nativePipelineEnabled: true,
          inboundCanReply: true,
        },
      },
    });

    await expect(WhatsAppRuntimeApiClient.getStatus()).resolves.toMatchObject({
      meta: { configured: true, outboundConfigured: true },
      evolution: { status: "partial", connection: { state: "connecting", connected: false } },
      sofia: { nativePipelineEnabled: true },
    });
    expect(api.get).toHaveBeenCalledWith("/api/whatsapp/status", {
      retry: false,
      skipGlobalErrorHandler: true,
    });
  });

  it("preserves a connected Evolution runtime state from the backend", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      success: true,
      data: {
        meta: {
          status: "configured",
          configured: true,
          webhookUrl: "https://api.dz23.com.br/api/webhooks/meta/whatsapp",
          callbackUrl: "https://api.dz23.com.br/api/webhooks/meta/whatsapp",
          apiVersion: "v23.0",
          outboundConfigured: true,
          signatureValidationConfigured: true,
          required: { accessToken: true },
          optional: { appSecret: true },
          phone: {
            checked: true,
            status: "connected",
            messagingLimitTier: "TIER_250",
          },
        },
        evolution: {
          status: "configured",
          configured: true,
          webhookUrl: "https://api.dz23.com.br/api/webhooks/evolution/whatsapp",
          required: { apiUrl: true, apiKey: true },
          optional: {},
          instanceDefaultConfigured: true,
          connection: {
            state: "open",
            connected: true,
            checked: true,
          },
        },
        sofia: {
          nativePipelineEnabled: true,
          inboundCanReply: true,
        },
      },
    });

    await expect(WhatsAppRuntimeApiClient.getStatus()).resolves.toMatchObject({
      meta: { outboundConfigured: true },
      evolution: {
        configured: true,
        instanceDefaultConfigured: true,
        connection: { state: "open", connected: true },
      },
    });
  });

  it("never reports connected unless the provider state is open", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        meta: { status: "not_configured", configured: false, webhookUrl: "", callbackUrl: "", apiVersion: "v23.0", outboundConfigured: false, signatureValidationConfigured: false, required: {}, optional: {}, phone: { checked: false } },
        evolution: {
          status: "configured",
          configured: true,
          webhookUrl: "",
          required: {},
          optional: {},
          instanceDefaultConfigured: true,
          connection: { state: "connecting", connected: true, checked: true },
        },
        sofia: { nativePipelineEnabled: true, inboundCanReply: false },
      },
    });

    await expect(WhatsAppRuntimeApiClient.getStatus()).resolves.toMatchObject({
      evolution: { connection: { state: "connecting", connected: false } },
    });
  });

  it("uses the real disconnect and delete contracts", async () => {
    vi.mocked(api.post).mockResolvedValue({});
    vi.mocked(api.delete).mockResolvedValue({});
    await WhatsAppRuntimeApiClient.disconnectEvolution();
    await WhatsAppRuntimeApiClient.deleteEvolutionInstance();
    expect(api.post).toHaveBeenCalledWith("/api/whatsapp/evolution/disconnect", undefined, expect.any(Object));
    expect(api.delete).toHaveBeenCalledWith("/api/whatsapp/evolution/instance", expect.any(Object));
  });

  it("activates Sofia through the company-scoped backend contract", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({
      success: true,
      data: { instanceName: "dz23-safe-instance", active: true },
    });

    await expect(WhatsAppRuntimeApiClient.activateEvolutionSofia()).resolves.toEqual({
      instanceName: "dz23-safe-instance",
      active: true,
    });
    expect(api.post).toHaveBeenCalledWith(
      "/api/whatsapp/evolution/activate",
      undefined,
      expect.any(Object),
    );
  });
});
