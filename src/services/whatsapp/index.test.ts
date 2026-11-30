import { describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { sendTestMessage } from "./index";

vi.mock("@/config/runtime", () => ({
  runtime: {
    USE_REST_API: true,
  },
}));

vi.mock("@/lib/api", () => ({
  api: {
    post: vi.fn(),
  },
}));

vi.mock("@/stores/whatsappStore", () => ({
  useWhatsappStore: {
    getState: vi.fn(),
    setState: vi.fn(),
  },
}));

describe("WhatsApp service", () => {
  it("uses the real backend test-message endpoint in API mode", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({
      success: true,
      data: {
        provider: "meta_whatsapp",
        status: "sent",
        messageId: "wamid.test",
      },
    });

    await expect(sendTestMessage("+5561999999999", "Teste", { provider: "evolution", channelKey: "dz23-default" })).resolves.toMatchObject({
      ok: true,
      provider: "meta_whatsapp",
      status: "sent",
      messageId: "wamid.test",
    });
    expect(api.post).toHaveBeenCalledWith(
      "/api/whatsapp/test-message",
      { to: "+5561999999999", text: "Teste", provider: "evolution", channelKey: "dz23-default" },
      {
        retry: false,
        skipGlobalErrorHandler: true,
      },
    );
  });
});
