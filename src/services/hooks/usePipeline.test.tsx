import type { PropsWithChildren } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pipelineService } from "@/services/pipeline.service";
import { queryKeys } from "@/services/queryKeys";
import { useDeals } from "./usePipeline";

vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "company-1" } } }),
}));

describe("usePipeline useDeals", () => {
  afterEach(() => vi.restoreAllMocks());

  it("stores canonical flat deals in the shared CRM cache and selects columns per observer", async () => {
    vi.spyOn(pipelineService, "listDeals").mockResolvedValue([]);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useDeals(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queryClient.getQueryData(queryKeys.crm("company-1"))).toEqual([]);
    expect(result.current.data).toHaveLength(5);
    expect(result.current.data?.flatMap((column) => column.deals)).toEqual([]);
  });
});
