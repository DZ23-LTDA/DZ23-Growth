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

    const pending = useInboxStore.getState().take(thread.id, "Você");
    expect(useInboxStore.getState().threads[0]).toMatchObject({ assignee: null, status: "Aberta" });

    await vi.waitFor(() => expect(confirm).toBeTypeOf("function"));
    confirm?.(thread);
    await pending;

    expect(useInboxStore.getState().threads[0]).toMatchObject({ assignee: "Você", status: "Em atendimento" });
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
