import type { PropsWithChildren } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { inventoryService } from "@/services/inventory.service";
import { posService } from "@/services/pos.service";
import { queryKeys } from "@/services/queryKeys";
import { useInventoryMeta, useInventoryMovements } from "./useInventory";
import { usePosSales } from "./usePos";

vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "company-1" } } }),
}));

describe("operational module query availability", () => {
  afterEach(() => vi.restoreAllMocks());

  it("hides and clears cached inventory data while inventory is disabled", async () => {
    const movements = vi.spyOn(inventoryService, "getMovements").mockResolvedValue([]);
    const meta = vi.spyOn(inventoryService, "getMeta").mockResolvedValue({});
    const queryClient = client();
    queryClient.setQueryData([...queryKeys.inventory("company-1"), "all"], [{ id: "stale-movement" }]);
    queryClient.setQueryData([...queryKeys.inventory("company-1"), "meta"], { stale: { productId: "stale" } });

    const movementsHook = renderHook(() => useInventoryMovements(undefined, { enabled: false }), { wrapper: wrapper(queryClient) });
    const metaHook = renderHook(() => useInventoryMeta({ enabled: false }), { wrapper: wrapper(queryClient) });

    expect(movementsHook.result.current.data).toEqual([]);
    expect(metaHook.result.current.data).toEqual({});
    expect(movements).not.toHaveBeenCalled();
    expect(meta).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(queryClient.getQueryData([...queryKeys.inventory("company-1"), "all"])).toBeUndefined();
      expect(queryClient.getQueryData([...queryKeys.inventory("company-1"), "meta"])).toBeUndefined();
    });
  });

  it("hides and clears cached sales while pos is disabled", async () => {
    const sales = vi.spyOn(posService, "getSales").mockResolvedValue([]);
    const queryClient = client();
    queryClient.setQueryData(["pos", "company-1", "sales"], [{ id: "stale-sale" }]);

    const { result } = renderHook(() => usePosSales({ enabled: false }), { wrapper: wrapper(queryClient) });

    expect(result.current.data).toEqual([]);
    expect(sales).not.toHaveBeenCalled();
    await waitFor(() => expect(queryClient.getQueryData(["pos", "company-1", "sales"])).toBeUndefined());
  });
});

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function wrapper(queryClient: QueryClient) {
  return ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}
