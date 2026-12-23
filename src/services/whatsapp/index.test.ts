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
  it.each([
    ["queued", false, "info", /na fila/i],
    ["accepted", true, "success", /aceita.*ainda não foi confirmada/i],
    ["sent", true, "success", /^Mensagem enviada\.$/],
    ["uncertain", false, "error", /Não dá para saber/i],
    ["failed", false, "error", /^Mensagem não enviada\./],
    ["skipped", false, "error", /^Mensagem não enviada\./],
  ] as const)("F7-B1: %s says what is known, and only 'sent' says it was sent", async (status, ok, tone, text) => {
    vi.mocked(api.post).mockResolvedValueOnce({ success: true, data: { provider: "meta_whatsapp", status } });
    const result = await sendTestMessage("+5561999999999", "Teste");
    expect(result).toMatchObject({ ok, status, notice: { tone, text: expect.stringMatching(text) } });
    if (status !== "sent") expect(result.notice.text).not.toMatch(/mensagem enviada/i);
  });

  it("F7-B1: shows the public reason and what to do next", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ success: true, data: { provider: "meta_whatsapp", status: "failed", reasonCode: "WHATSAPP_PAYMENT_METHOD_REQUIRED",
      reason: { code: "WHATSAPP_PAYMENT_METHOD_REQUIRED", message: "A conta da empresa na Meta está sem um meio de pagamento válido.", nextStep: "Cadastre o meio de pagamento no painel da Meta." } } });
    await expect(sendTestMessage("+5561999999999", "Teste")).resolves.toMatchObject({ notice: { tone: "error", text: "Mensagem não enviada. A conta da empresa na Meta está sem um meio de pagamento válido. Cadastre o meio de pagamento no painel da Meta." } });
  });

  it("F7-B1: a refusal shows the server text; a technical failure shows neither code nor technical text", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(Object.assign(new Error("O WhatsApp da empresa não está conectado."), { httpStatus: 409, code: "WHATSAPP_CONNECTION_REQUIRED" }));
    await expect(sendTestMessage("+5561999999999", "Teste")).resolves.toMatchObject({ ok: false, notice: { tone: "error", text: "Mensagem não enviada. O WhatsApp da empresa não está conectado." } });
    vi.mocked(api.post).mockRejectedValueOnce(Object.assign(new Error("INTERNAL_ERROR at line 3"), { httpStatus: 500 }));
    await expect(sendTestMessage("+5561999999999", "Teste")).resolves.toMatchObject({ notice: { tone: "error", text: "Mensagem não enviada. Confira a conexão do WhatsApp e tente de novo." } });
  });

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
