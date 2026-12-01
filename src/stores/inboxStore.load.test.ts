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

import { ApiError } from "@/lib/http/ApiError";
import { useAuthStore } from "@/stores/authStore";
import { useInboxStore } from "@/stores/inboxStore";

describe("inbox store loading", () => {
  beforeEach(() => {
    listThreads.mockReset();
    useAuthStore.setState({ sessionId: "session-1", selectedTenantId: "tenant-1", selectedCompanyId: "company-1" });
    useInboxStore.setState({ threads: [], activeId: null, loading: false, error: null, partialError: null, forbidden: false });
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

  // F1-FIX15 item 5: depois de um 403, uma falha que não é 403 (rede, 500) não pode deixar a tela
  // dizendo "sem permissão": `forbidden` volta a falso e aparece o erro de carga.
  it("clears forbidden when a later load fails for another reason", async () => {
    listThreads.mockRejectedValueOnce(new ApiError({ code: "forbidden", message: "Sem permissão.", httpStatus: 403 }));
    await useInboxStore.getState().loadThreads();
    expect(useInboxStore.getState().forbidden).toBe(true);

    listThreads.mockRejectedValueOnce(new ApiError({ code: "server", message: "Falhou.", httpStatus: 500 }));
    await useInboxStore.getState().loadThreads();
    expect(useInboxStore.getState().forbidden).toBe(false);
    expect(useInboxStore.getState().error).toBe("Não foi possível carregar conversas reais agora.");

    listThreads.mockRejectedValueOnce(new ApiError({ code: "forbidden", message: "Sem permissão.", httpStatus: 403 }));
    await useInboxStore.getState().loadThreads();
    listThreads.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await useInboxStore.getState().loadThreads({ silent: true });
    expect(useInboxStore.getState().forbidden).toBe(false);
  });
});
