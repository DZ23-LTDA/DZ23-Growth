import type { PropsWithChildren } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ICrudService } from "@/services/types";
import { createEntityHooks } from "./createEntityHooks";

vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "company-1" } } }),
}));

describe("createEntityHooks list availability", () => {
  it("does not request a resource until its module is enabled", async () => {
    const list = vi.fn().mockResolvedValue([{ id: "record-1" }]);
    const service = {
      list,
      getById: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      search: vi.fn(),
      paginate: vi.fn(),
      useAll: vi.fn(),
    } as unknown as ICrudService<{ id: string }>;
    const hooks = createEntityHooks(service, (tenantId) => ["resource", tenantId]);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    queryClient.setQueryData(["resource", "company-1"], [{ id: "stale-record" }]);

    const { result, rerender } = renderHook(
      ({ enabled }) => hooks.useList({ enabled }),
      { initialProps: { enabled: false }, wrapper },
    );

    expect(result.current.fetchStatus).toBe("idle");
    expect(result.current.data).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    await waitFor(() => expect(queryClient.getQueryData(["resource", "company-1"])).toBeUndefined());

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(list).toHaveBeenCalledTimes(1);
  });
});
