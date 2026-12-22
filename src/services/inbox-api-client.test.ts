import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { InboxApiClient } from "./inbox-api-client";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }));
const canonical = { id: "11111111-1111-4111-8111-111111111111", customerName: "Maria", channel: "meta_whatsapp", priority: "high", status: "open", version: 3, unreadCount: 4, firstResponseDueAt: "2026-07-01T11:00:00.000Z", createdAt: "2026-07-01T10:00:00.000Z", updatedAt: "2026-07-01T10:10:00.000Z", recipient: { externalId: "+5561999999999", phone: "+5561999999999", displayName: "Maria" }, messages: [{ id: "m1", direction: "inbound", kind: "text", body: "Oi", deliveryStatus: "delivered", createdAt: "2026-07-01T10:00:00.000Z" }] } as const;

describe("InboxApiClient canonical contract", () => {
  beforeEach(() => { vi.clearAllMocks(); useAuthStore.setState({ selectedCompanyId: "company-1" }); });
  it("loads the tenant-selected company through the canonical Inbox projection", async () => { vi.mocked(api.get).mockResolvedValueOnce({ data: [canonical] }); await expect(InboxApiClient.listThreads()).resolves.toEqual([expect.objectContaining({ id: canonical.id, version: 3, customer: "Maria", channel: "WhatsApp", unreadCount: 4, messages: [expect.objectContaining({ body: "Oi" })] })]); expect(api.get).toHaveBeenCalledWith("/api/inbox/conversations?companyId=company-1", { retry: false, skipGlobalErrorHandler: true }); });
  it("projects the persisted WhatsApp recipient and queues replies through the canonical outbox", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: [canonical] });
    await expect(InboxApiClient.listThreads()).resolves.toEqual([expect.objectContaining({ tags: ["wa:+5561999999999", "provider:meta_whatsapp"] })]);
    vi.mocked(api.post).mockResolvedValueOnce({ data: { ...canonical.messages[0], id: "out-1", direction: "outbound", body: "Olá", deliveryStatus: "queued" } });
    await expect(InboxApiClient.addMessage(canonical.id, "Olá", "outbound", "ui-message-00000001"))
      .resolves.toMatchObject({ id: "out-1", deliveryStatus: "queued" });
    expect(api.post).toHaveBeenLastCalledWith(`/api/inbox/conversations/${canonical.id}/messages?companyId=company-1`, { body: "Olá", direction: "outbound" }, expect.objectContaining({ headers: { "Idempotency-Key": "ui-message-00000001" } }));
  });
  it("resends an uncertain message only through the explicit, idempotent resend route (F0-D8c)", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { id: "out-2", direction: "outbound", kind: "text", body: "Olá", deliveryStatus: "queued", createdAt: "2026-07-01T10:20:00.000Z" } });
    await expect(InboxApiClient.resendMessage(canonical.id, "out-1", "ui-resend-00000001")).resolves.toMatchObject({ id: "out-2", deliveryStatus: "queued" });
    expect(api.post).toHaveBeenLastCalledWith(`/api/inbox/conversations/${canonical.id}/messages/out-1/resend?companyId=company-1`, {}, expect.objectContaining({ headers: { "Idempotency-Key": "ui-resend-00000001" } }));
  });
  it("keeps the stored attachment of an outbound media message after reload (F0-D8e)", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...canonical, messages: [{ id: "m2", direction: "outbound", kind: "image", body: "", deliveryStatus: "uncertain", createdAt: "2026-07-01T10:05:00.000Z", mediaAssetId: "asset-9" }] }] });
    const [loaded] = await InboxApiClient.listThreads();
    expect(loaded!.messages[0]).toMatchObject({ id: "m2", messageType: "image", mediaAssetId: "asset-9" });
  });
  it("a conversation without a deadline is never late; one with a deadline keeps it (F7-A2, J-4)", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...canonical, firstResponseDueAt: undefined }, { ...canonical, firstResponseDueAt: undefined, resolutionDueAt: "2026-07-02T10:00:00.000Z" }, canonical] });
    const [semPrazo, resolucao, resposta] = await InboxApiClient.listThreads();
    expect(new Date(semPrazo!.slaDueAt).getTime()).toBeGreaterThan(Date.now() + 100 * 365 * 86_400_000);
    expect(resolucao!.slaDueAt).toBe("2026-07-02T10:00:00.000Z");
    expect(resposta!.slaDueAt).toBe(canonical.firstResponseDueAt);
  });
  it("persists changes with CAS and company scope instead of replacing aggregate JSON", async () => { vi.mocked(api.patch).mockResolvedValueOnce({ data: { ...canonical, status: "resolved", priority: "low", version: 4, unreadCount: 0 } }); await InboxApiClient.updateThread({ id: canonical.id, version: 3, customer: "Maria", channel: "WhatsApp", priority: "Baixa", status: "Resolvida", assignee: null, tags: [], unread: false, unreadCount: 0, slaDueAt: canonical.firstResponseDueAt, createdAt: canonical.createdAt, updatedAt: canonical.updatedAt, messages: [], notes: [] }); expect(api.patch).toHaveBeenCalledWith(`/api/inbox/conversations/${canonical.id}?companyId=company-1`, { expectedVersion: 3, status: "resolved", priority: "low", assigneeActorId: null, unreadCount: 0 }, { retry: false, skipGlobalErrorHandler: true }); });
  it("uses canonical scoped contracts for Sofia intelligence and quality", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { action: "suggest" } });
    vi.mocked(api.get).mockResolvedValueOnce({ data: { volume: 1, resolved: 0, slaBreaches: 0, reopened: 0, transferred: 0 } });
    await InboxApiClient.analyze(canonical.id, "Preciso de ajuda");
    await InboxApiClient.quality();
    expect(api.post).toHaveBeenCalledWith(`/api/inbox/conversations/${canonical.id}/intelligence?companyId=company-1`, { text: "Preciso de ajuda" }, { retry: false, skipGlobalErrorHandler: true });
    expect(api.get).toHaveBeenCalledWith("/api/inbox/quality?companyId=company-1", { retry: false, skipGlobalErrorHandler: true });
  });
});
