import { beforeEach, describe, expect, it, vi } from "vitest";

const { listThreads } = vi.hoisted(() => ({ listThreads: vi.fn() }));

vi.mock("@/config/runtime", () => ({ runtime: { USE_REST_API: true } }));
vi.mock("@/services/inbox-api-client", () => ({ InboxApiClient: { listThreads } }));
vi.mock("@/lib/tenantStorage", () => ({
  registerTenantStore: vi.fn(),
  tenantStorage: {
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  },
}));

import { useAuthStore } from "@/stores/authStore";
import { useInboxStore } from "@/stores/inboxStore";

describe("inbox store loading", () => {
  beforeEach(() => {
    listThreads.mockReset();
    useAuthStore.setState({ sessionId: "session-1", selectedTenantId: "tenant-1", selectedCompanyId: "company-1" });
    useInboxStore.setState({ threads: [], activeId: null, loading: false, error: null, partialError: null });
  });

  it("coalesces an initial load and a polling load for the same company", async () => {
    let resolveRequest: ((value: []) => void) | undefined;
    listThreads.mockReturnValueOnce(new Promise<[]>(resolve => { resolveRequest = resolve; }));

    const first = useInboxStore.getState().loadThreads();
    const second = useInboxStore.getState().loadThreads({ silent: true });

    expect(listThreads).toHaveBeenCalledTimes(1);
    resolveRequest?.([]);
    await Promise.all([first, second]);

    expect(useInboxStore.getState().loading).toBe(false);
  });

  it("does not share an in-flight load across sessions or tenants", async () => {
    let resolveFirst: ((value: []) => void) | undefined;
    let resolveSecond: ((value: []) => void) | undefined;
    listThreads
      .mockReturnValueOnce(new Promise<[]>(resolve => { resolveFirst = resolve; }))
      .mockReturnValueOnce(new Promise<[]>(resolve => { resolveSecond = resolve; }));

    const first = useInboxStore.getState().loadThreads();
    useAuthStore.setState({ sessionId: "session-2", selectedTenantId: "tenant-2", selectedCompanyId: "company-2" });
    const second = useInboxStore.getState().loadThreads();

    expect(listThreads).toHaveBeenCalledTimes(2);
    resolveFirst?.([]);
    resolveSecond?.([]);
    await Promise.all([first, second]);
  });
});
