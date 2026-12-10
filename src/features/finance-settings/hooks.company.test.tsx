import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { apiMock, ok, routeApi } from "@/test/parties";

import { useCategories } from "./hooks";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mocked = apiMock(api);

function tenantOf(id: string): TenantContextValue {
  return { tenant: { company: { id } } as never, tenants: [], switchTenant: async () => undefined };
}

describe("trocar de empresa não mostra as categorias da anterior (F3-I7)", () => {
  it("enquanto a empresa nova carrega, a lista fica vazia (nunca com as categorias da empresa A)", async () => {
    let current = "empresa-a";
    let release: () => void = () => undefined;
    routeApi(mocked, {
      get: () =>
        current === "empresa-a"
          ? ok({ items: [{ id: "a1", name: "Da empresa A" }] })
          : new Promise((resolve) => { release = () => resolve(ok({ items: [{ id: "b1", name: "Da empresa B" }] })); }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TenantContext.Provider value={tenantOf(current)}>{children}</TenantContext.Provider>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => useCategories(), { wrapper });
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    expect(result.current.data![0]!.name).toBe("Da empresa A");

    current = "empresa-b";
    rerender();
    expect(result.current.data).toBeUndefined();
    release();
    await waitFor(() => expect(result.current.data?.[0]?.name).toBe("Da empresa B"));
  });
});
