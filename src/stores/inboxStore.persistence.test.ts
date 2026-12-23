import { beforeEach, describe, expect, it, vi } from "vitest";

const updateThread = vi.fn();

vi.mock("@/config/runtime", () => ({ runtime: { USE_REST_API: true } }));
vi.mock("@/services/inbox-api-client", () => ({
  InboxApiClient: {
    listThreads: vi.fn(),
    updateThread: (...args: unknown[]) => updateThread(...args),
    addMessage: vi.fn(),
    sendWhatsAppText: vi.fn(),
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

import { useInboxStore, type InboxThread } from "./inboxStore";
import { InboxApiClient } from "@/services/inbox-api-client";
import { useAuthStore } from "./authStore";

const thread: InboxThread = {
  id: "thread-1",
  customer: "Cliente",
  channel: "WhatsApp",
  priority: "Média",
  status: "Aberta",
  assignee: null,
  tags: [],
  unread: true,
  unreadCount: 1,
  slaDueAt: "2099-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  messages: [],
  notes: [],
};

describe("Inbox store backend persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useInboxStore.setState({ threads: [{ ...thread }], activeId: thread.id, error: null });
  });

  it("commits an operational change only after the backend confirms it", async () => {
    let confirm: ((value: InboxThread) => void) | undefined;
    updateThread.mockImplementationOnce((candidate: InboxThread) => new Promise<InboxThread>((resolve) => {
      confirm = () => resolve(candidate);
    }));

    const pending = useInboxStore.getState().take(thread.id, "pessoa-1");
    expect(useInboxStore.getState().threads[0]).toMatchObject({ assignee: null, status: "Aberta" });

    await vi.waitFor(() => expect(confirm).toBeTypeOf("function"));
    confirm?.(thread);
    await pending;

    expect(useInboxStore.getState().threads[0]).toMatchObject({ assignee: "pessoa-1", status: "Em atendimento" });
  });

  it("FIX-F7-W2B: transferir manda o id e escreve o nome no aviso da conversa", async () => {
    updateThread.mockImplementationOnce(async (candidate: InboxThread) => candidate);
    await useInboxStore.getState().transfer(thread.id, { id: "pessoa-2", name: "Carla Dias" });
    expect(updateThread).toHaveBeenCalledWith(expect.objectContaining({ assignee: "pessoa-2", status: "Em atendimento" }), expect.objectContaining({ assignee: null, status: "Aberta" }));
    expect(useInboxStore.getState().threads[0]?.messages.at(-1)?.body).toBe("Atendimento transferido para Carla Dias.");
  });

  it("FIX-F7-W2B: abrir uma conversa já lida não grava nada (gravar mudaria a versão e recusaria o Assumir do colega)", async () => {
    useInboxStore.setState({ threads: [{ ...thread, unread: false, unreadCount: 0 }] });
    useInboxStore.getState().setActive(thread.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updateThread).not.toHaveBeenCalled();
    updateThread.mockImplementationOnce(async (candidate: InboxThread) => candidate);
    useInboxStore.setState({ threads: [{ ...thread, unread: true, unreadCount: 2 }] });
    useInboxStore.getState().setActive(thread.id);
    await vi.waitFor(() => expect(useInboxStore.getState().threads[0]).toMatchObject({ unread: false, unreadCount: 0 }));
  });

  it("FIX-F7-W2B: a nota nova leva o id de quem escreveu", async () => {
    updateThread.mockImplementationOnce(async (candidate: InboxThread) => candidate);
    useAuthStore.setState({ user: { id: "pessoa-1", name: "Ana SINTETICO" } as ReturnType<typeof useAuthStore.getState>["user"] });
    await useInboxStore.getState().addNote(thread.id, "Ligar amanhã");
    expect(useInboxStore.getState().threads[0]?.notes[0]).toMatchObject({ author: "pessoa-1", body: "Ligar amanhã" });
  });

  it("FIX-F7-W2D: toda mudança vai com a conversa como estava, para o cliente mandar a prioridade só quando ela mudou", async () => {
    updateThread.mockImplementation(async (candidate: InboxThread) => candidate);
    useInboxStore.setState({ threads: [{ ...thread, priority: "Urgente" }] });
    const { take, resolve, reopen, markUnread, addTag, setPriority } = useInboxStore.getState();
    for (const change of [() => take(thread.id, "pessoa-1"), () => resolve(thread.id), () => reopen(thread.id), () => markUnread(thread.id, true), () => addTag(thread.id, "vip")]) {
      await change();
      const [next, before] = updateThread.mock.calls.at(-1) as [InboxThread, InboxThread];
      expect([before.priority, next.priority]).toEqual(["Urgente", "Urgente"]);
    }
    await setPriority(thread.id, "Alta");
    const [next, before] = updateThread.mock.calls.at(-1) as [InboxThread, InboxThread];
    expect([before.priority, next.priority]).toEqual(["Urgente", "Alta"]);
    updateThread.mockReset();
  });

  it("propagates a backend failure and keeps the confirmed local state unchanged", async () => {
    updateThread.mockRejectedValueOnce(new Error("API indisponível"));

    await expect(useInboxStore.getState().resolve(thread.id)).rejects.toThrow("API indisponível");
    expect(useInboxStore.getState().threads[0]).toMatchObject({ status: "Aberta", unread: true, unreadCount: 1 });
  });

  it("reports queued instead of claiming a WhatsApp message was sent", async () => {
    vi.mocked(InboxApiClient.addMessage).mockResolvedValueOnce({
      id: "outbound-1",
      direction: "outbound",
      kind: "text",
      body: "Olá",
      deliveryStatus: "queued",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    updateThread.mockImplementationOnce(async (candidate: InboxThread) => candidate);

    await expect(useInboxStore.getState().sendMessage(thread.id, "Olá")).resolves.toBe("queued");
    expect(useInboxStore.getState().threads[0]?.messages.at(-1)).toMatchObject({
      body: "Olá",
      deliveryStatus: "queued",
    });
  });
});
