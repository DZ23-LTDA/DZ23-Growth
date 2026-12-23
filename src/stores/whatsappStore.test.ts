import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { InboxApiClient } from "@/services/inbox-api-client";
import { useAuthStore } from "./authStore";
import { useWhatsappStore } from "./whatsappStore";

vi.mock("@/config/runtime", () => ({
  runtime: {
    USE_REST_API: true,
  },
}));

vi.mock("@/lib/tenantStorage", () => ({
  registerTenantStore: vi.fn(),
  tenantStorage: {
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  },
}));

vi.mock("@/services/inbox-api-client", () => ({
  InboxApiClient: {
    listThreads: vi.fn(),
    createThread: vi.fn(),
    updateThread: vi.fn(),
    changeThread: vi.fn(),
    addMessage: vi.fn(),
  },
}));

describe("whatsappStore backend routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWhatsappStore.setState({
      conversations: [],
      loading: false,
      error: null,
    } as Partial<ReturnType<typeof useWhatsappStore.getState>>);
    vi.mocked(InboxApiClient.updateThread).mockResolvedValue(null);
  });

  // FIX-F7-W2C: só vai o que a pessoa mudou, com a versão que ela viu. Prioridade, situação e responsável não vão junto.
  describe("mudança na conversa", () => {
    const COLLEAGUE = "8a1f0000-0000-4000-8000-000000000002";
    const row = (over: object = {}) => ({ id: "t-1", version: 7, customer: "Maria", channel: "WhatsApp" as const, priority: "Alta" as const, status: "Aguardando" as const, assignee: COLLEAGUE, tags: ["wa:5561999999999", "provider:evolution"], unread: true, unreadCount: 2,
      slaDueAt: "2026-07-15T12:00:00.000Z", createdAt: "2026-07-15T10:00:00.000Z", updatedAt: "2026-07-15T10:00:00.000Z", messages: [], notes: [], ...over });
    const conflict = () => new ApiError({ code: "conflict", httpStatus: 409, message: "Outra pessoa mudou esta conversa agora." });
    const shown = () => useWhatsappStore.getState().conversations[0];
    const load = async (over: object = {}) => {
      vi.mocked(InboxApiClient.listThreads).mockResolvedValueOnce([row(over)]);
      await useWhatsappStore.getState().loadConversations();
    };

    it("marcar como lida manda só isso, com a versão", async () => {
      vi.mocked(InboxApiClient.changeThread).mockResolvedValue(row({ version: 8, unread: false, unreadCount: 0 }));
      await load();
      useWhatsappStore.getState().markConversationRead("t-1");
      expect(vi.mocked(InboxApiClient.changeThread).mock.calls).toEqual([["t-1", 7, { unreadCount: 0 }]]);
      expect(InboxApiClient.updateThread).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(shown()).toMatchObject({ version: 8, unreadCount: 0, assigneeActorId: COLLEAGUE }));
    });

    it("conversa já lida não grava: subir a versão à toa recusaria o Assumir de um colega", async () => {
      await load({ unread: false, unreadCount: 0 });
      useWhatsappStore.getState().markConversationRead("t-1");
      expect(InboxApiClient.changeThread).not.toHaveBeenCalled();
    });

    it("um colega mudou antes: a mudança dele aparece e a leitura é marcada sobre a versão nova, uma vez só", async () => {
      const other = "8a1f0000-0000-4000-8000-000000000003";
      vi.mocked(InboxApiClient.changeThread).mockRejectedValue(conflict());
      await load();
      vi.mocked(InboxApiClient.listThreads).mockResolvedValueOnce([row({ version: 9, assignee: other })]);
      useWhatsappStore.getState().markConversationRead("t-1");
      await vi.waitFor(() => expect(InboxApiClient.changeThread).toHaveBeenCalledTimes(2));
      expect(vi.mocked(InboxApiClient.changeThread).mock.calls[1]).toEqual(["t-1", 9, { unreadCount: 0 }]);
      await new Promise((done) => setTimeout(done, 20));
      expect(InboxApiClient.changeThread).toHaveBeenCalledTimes(2);
      expect(shown()).toMatchObject({ assigneeActorId: other, version: 9 });
    });

    it("trocar o responsável manda só o responsável; se um colega trocou antes, vale a dele, sem tentar por cima", async () => {
      vi.mocked(InboxApiClient.changeThread).mockRejectedValue(conflict());
      await load();
      vi.mocked(InboxApiClient.listThreads).mockResolvedValueOnce([row({ version: 8 })]);
      useWhatsappStore.getState().setAssignee("t-1", null);
      expect(vi.mocked(InboxApiClient.changeThread).mock.calls).toEqual([["t-1", 7, { assigneeActorId: null }]]);
      await vi.waitFor(() => expect(shown()).toMatchObject({ version: 8, assignedTo: "colleague", assigneeActorId: COLLEAGUE }));
      expect(InboxApiClient.changeThread).toHaveBeenCalledTimes(1);
    });

    // FIX-F7-W2D: "me" é só quem está logado; a conversa de um colega não entra em "Minhas".
    const ME = "8a1f0000-0000-4000-8000-000000000001";
    it.each([
      ["quem está logado", ME, ME, "me"],
      ["um colega", ME, COLLEAGUE, "colleague"],
      ["a Sofia", ME, "Sofia", "sofia"],
      ["ninguém", ME, null, null],
      ["texto antigo \"Você\", que não diz quem era", ME, "Você", "colleague"],
      ["alguém, com a sessão ainda sem pessoa", undefined, COLLEAGUE, "colleague"],
    ])("responsável é %s", async (_name, logged, assignee, expected) => {
      useAuthStore.setState({ user: (logged ? { id: logged, name: "Ana SINTETICO" } : null) as ReturnType<typeof useAuthStore.getState>["user"] });
      await load({ assignee });
      expect(shown()).toMatchObject({ assignedTo: expected, assigneeActorId: assignee });
    });

    it("assumir passa a conversa do colega para mim, com o meu id", async () => {
      useAuthStore.setState({ user: { id: ME, name: "Ana SINTETICO" } as ReturnType<typeof useAuthStore.getState>["user"] });
      vi.mocked(InboxApiClient.changeThread).mockResolvedValue(row({ version: 8, assignee: ME }));
      await load();
      useWhatsappStore.getState().setAssignee("t-1", "me");
      expect(vi.mocked(InboxApiClient.changeThread).mock.calls).toEqual([["t-1", 7, { assigneeActorId: ME }]]);
      expect(shown()).toMatchObject({ assignedTo: "me", assigneeActorId: ME });
    });
  });

  it("queues a WhatsApp reply through the canonical persisted Inbox contract", async () => {
    vi.mocked(InboxApiClient.listThreads).mockResolvedValueOnce([
      {
        id: "thread-evolution-1",
        customer: "Maria",
        channel: "WhatsApp",
        priority: "Média",
        status: "Aberta",
        assignee: null,
        tags: ["wa:5561999999999", "provider:evolution", "channel:dz23-default"],
        unread: false,
        unreadCount: 0,
        slaDueAt: "2026-07-15T12:00:00.000Z",
        createdAt: "2026-07-15T10:00:00.000Z",
        updatedAt: "2026-07-15T10:00:00.000Z",
        messages: [{ id: "in-1", author: "customer", body: "Oi", at: "2026-07-15T10:00:00.000Z" }],
        notes: [],
      },
    ]);
    vi.mocked(InboxApiClient.addMessage).mockResolvedValueOnce({
      id: "evo-reply-1", direction: "outbound", kind: "text", body: "Ola",
      deliveryStatus: "queued", createdAt: "2026-07-15T10:01:00.000Z",
    });

    await useWhatsappStore.getState().loadConversations();
    await expect(useWhatsappStore.getState().sendMessage("thread-evolution-1", "Ola")).resolves.toBe("queued");

    expect(InboxApiClient.addMessage).toHaveBeenCalledWith(
      "thread-evolution-1", "Ola", "outbound", expect.stringMatching(/^ui-message-/u), undefined,
    );
    expect(useWhatsappStore.getState().conversations[0]?.messages.at(-1)).toMatchObject({
      id: "evo-reply-1", body: "Ola", status: "queued",
    });
  });

  it("keeps a provider failure visible after reloading the conversation", async () => {
    vi.mocked(InboxApiClient.listThreads).mockResolvedValueOnce([
      {
        id: "thread-evolution-failed",
        customer: "Maria",
        channel: "WhatsApp",
        priority: "Média",
        status: "Aberta",
        assignee: null,
        tags: ["wa:5561999999999", "provider:evolution"],
        unread: false,
        unreadCount: 0,
        slaDueAt: "2026-07-15T12:00:00.000Z",
        createdAt: "2026-07-15T10:00:00.000Z",
        updatedAt: "2026-07-15T10:02:00.000Z",
        messages: [{
          id: "out-failed",
          author: "agent",
          body: "Ola",
          at: "2026-07-15T10:01:00.000Z",
          deliveryStatus: "failed",
        }],
        notes: [],
      },
    ]);

    await useWhatsappStore.getState().loadConversations();

    expect(useWhatsappStore.getState().conversations[0]?.messages.at(-1)).toMatchObject({
      id: "out-failed",
      status: "failed",
    });
  });

  it("sends a prepared media asset through the real provider contract", async () => {
    useWhatsappStore.setState({ conversations: [{
      id: "thread-media-1", contactName: "Maria", phoneNumber: "5561999999999", provider: "meta_whatsapp",
      channelKey: "phone-1", lastMessageAt: "2026-07-15T10:00:00.000Z", unreadCount: 0, assignedTo: "me", messages: [],
    }] });
    vi.mocked(InboxApiClient.addMessage).mockResolvedValueOnce({
      id: "media-message-1", direction: "outbound", kind: "image", body: "Legenda",
      deliveryStatus: "queued", createdAt: "2026-07-15T10:01:00.000Z",
    });

    await expect(useWhatsappStore.getState().sendMessage("thread-media-1", "Legenda", "image", {
      mediaName: "foto.png", mediaDataUrl: "data:image/png;base64,aW1n", mediaMime: "image/png", mediaAssetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    })).resolves.toBe("queued");

    expect(InboxApiClient.addMessage).toHaveBeenCalledWith(
      "thread-media-1", "Legenda", "outbound", expect.stringMatching(/^ui-message-/u),
      { kind: "image", mediaAssetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    );
  });

  it("persists a new conversation recipient and selected provider before showing it", async () => {
    vi.mocked(InboxApiClient.createThread).mockResolvedValueOnce({
      id: "new-thread", customer: "Maria", channel: "WhatsApp", priority: "Média", status: "Aberta",
      assignee: null, tags: ["wa:+5561999999999", "provider:evolution"], unread: false, unreadCount: 0,
      slaDueAt: "2026-07-15T12:00:00.000Z", createdAt: "2026-07-15T10:00:00.000Z",
      updatedAt: "2026-07-15T10:00:00.000Z", messages: [], notes: [],
    });

    await expect(useWhatsappStore.getState().startConversation("+55 (61) 99999-9999", "Maria", "evolution"))
      .resolves.toBe("new-thread");
    expect(InboxApiClient.createThread).toHaveBeenCalledWith(expect.any(Object), {
      provider: "evolution", recipientPhone: "+5561999999999",
    });
  });
});
