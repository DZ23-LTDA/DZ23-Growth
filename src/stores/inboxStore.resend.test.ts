import { beforeEach, describe, expect, it, vi } from "vitest";

const { resendMessage } = vi.hoisted(() => ({ resendMessage: vi.fn() }));

vi.mock("@/config/runtime", () => ({ runtime: { USE_REST_API: true } }));
vi.mock("@/services/inbox-api-client", () => ({ InboxApiClient: { resendMessage } }));
vi.mock("@/lib/tenantStorage", () => ({
  registerTenantStore: vi.fn(),
  tenantStorage: { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() },
}));

import { useInboxStore, type InboxThread } from "@/stores/inboxStore";

/*
 * F0-D8d item 2 e 8: reenvio manual no front. Chave estável por mensagem (um duplo clique ou
 * uma nova tentativa depois de erro de rede não cria outro reenvio), o reenvio guarda o tipo
 * e a mídia da original e marca a ligação com ela; a guarda explica por que não reenviou.
 */
const original = {
  id: "message-uncertain-1", author: "agent" as const, body: "Segue a foto", at: "2026-01-01T00:02:00.000Z",
  deliveryStatus: "uncertain" as const, messageType: "image" as const, media: { url: "https://example.invalid/a.png", mimeType: "image/png", filename: "a.png" },
};
const thread: InboxThread = {
  id: "thread-1", customer: "Cliente", channel: "WhatsApp", priority: "Média", status: "Em atendimento", assignee: null, tags: [],
  unread: false, slaDueAt: "2099-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:01:00.000Z",
  messages: [original], notes: [],
};
const saved = {
  id: "message-resent-1", direction: "outbound", body: "Segue a foto", kind: "image", mediaAssetId: "11111111-1111-4111-8111-111111111111",
  deliveryStatus: "queued", createdAt: "2026-01-01T00:03:00.000Z", resendOfMessageId: original.id,
};

describe("inbox store resend (F0-D8d)", () => {
  beforeEach(() => {
    resendMessage.mockReset();
    useInboxStore.setState({ threads: [structuredClone(thread)], activeId: thread.id, error: null });
  });

  it("usa chave estável por mensagem: a nova tentativa depois de erro repete a mesma chave", async () => {
    resendMessage.mockRejectedValueOnce(new Error("rede")).mockResolvedValueOnce(saved);
    expect(await useInboxStore.getState().resendMessage(thread.id, original.id)).toBe(false);
    expect(await useInboxStore.getState().resendMessage(thread.id, original.id)).toBe("queued");
    expect(resendMessage).toHaveBeenCalledTimes(2);
    const [first, second] = resendMessage.mock.calls;
    expect(first![2]).toBe(second![2]);
    expect(first![2]).toBe(`ui-resend-${original.id}`);
  });

  it("conversa de número que mudou de dono não reenvia nada", async () => {
    useInboxStore.setState({ threads: [{ ...structuredClone(thread), numberChanged: true }] });
    expect(await useInboxStore.getState().resendMessage(thread.id, original.id)).toBe(false);
    expect(useInboxStore.getState().error).toBe("O número desta conversa mudou de dono. Para falar com quem usa o número hoje, abra uma conversa nova.");
    expect(resendMessage).not.toHaveBeenCalled();
  });

  it("o reenvio mantém tipo e mídia da original e fica ligado a ela; não reenvia de novo", async () => {
    resendMessage.mockResolvedValueOnce(saved);
    await useInboxStore.getState().resendMessage(thread.id, original.id);
    const messages = useInboxStore.getState().threads[0]!.messages;
    expect(messages.at(-1)).toMatchObject({ id: saved.id, messageType: "image", media: original.media, resendOfMessageId: original.id, deliveryStatus: "queued" });
    // F0-D8e: o anexo guardado acompanha o reenvio (não some ao recarregar).
    expect(messages.at(-1)).toMatchObject({ mediaAssetId: saved.mediaAssetId });
    expect(await useInboxStore.getState().resendMessage(thread.id, original.id)).toBe(false);
    expect(useInboxStore.getState().error).toBe("Esta mensagem já foi reenviada.");
    expect(resendMessage).toHaveBeenCalledTimes(1);
  });

  it("guarda: mensagem inexistente ou que não é incerta explica o motivo", async () => {
    expect(await useInboxStore.getState().resendMessage(thread.id, "nao-existe")).toBe(false);
    expect(useInboxStore.getState().error).toBe("Só uma mensagem com envio incerto pode ser reenviada.");
    expect(resendMessage).not.toHaveBeenCalled();
  });
});
