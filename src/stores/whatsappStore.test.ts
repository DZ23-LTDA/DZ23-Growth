import { beforeEach, describe, expect, it, vi } from "vitest";

import { InboxApiClient } from "@/services/inbox-api-client";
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

  it("FIX-F7-W2B: marcar como lida devolve o responsável que veio do servidor, nunca o texto \"Você\"", async () => {
    const base = { customer: "Maria", channel: "WhatsApp" as const, priority: "Média" as const, status: "Em atendimento" as const, tags: ["wa:5561999999999", "provider:evolution"], unread: true, unreadCount: 2,
      slaDueAt: "2026-07-15T12:00:00.000Z", createdAt: "2026-07-15T10:00:00.000Z", updatedAt: "2026-07-15T10:00:00.000Z", messages: [], notes: [] };
    vi.mocked(InboxApiClient.listThreads).mockResolvedValueOnce([{ ...base, id: "t-1", assignee: "8a1f0000-0000-4000-8000-000000000002" }]);
    await useWhatsappStore.getState().loadConversations();
    useWhatsappStore.getState().markConversationRead("t-1");
    expect(InboxApiClient.updateThread).toHaveBeenCalledWith(expect.objectContaining({ assignee: "8a1f0000-0000-4000-8000-000000000002" }));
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
