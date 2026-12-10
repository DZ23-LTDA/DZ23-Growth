import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { apiMock, ok, routeApi } from "@/test/parties";

import { useTitles } from "./hooks";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mocked = apiMock(api);

const PARAMS = { direction: "receber", page: 1, pageSize: 25 } as never;

function tenantOf(id: string): TenantContextValue {
  return { tenant: { company: { id } } as never, tenants: [], switchTenant: async () => undefined };
}

describe("FIX-TELAS1 item 11: trocar de empresa não mostra os títulos da anterior", () => {
  it("enquanto a empresa nova carrega, a lista fica vazia (nunca com os dados da empresa A)", async () => {
    let release: () => void = () => undefined;
    routeApi(mocked, {
      get: (_path, options) => {
        const query = (options as { query?: { direction?: string } } | undefined)?.query;
        void query;
        return currentCompany === "empresa-a"
          ? ok({ items: [{ installmentId: "da-empresa-a" }], total: 1, page: 1, pageSize: 25 })
          : new Promise((resolve) => { release = () => resolve(ok({ items: [{ installmentId: "da-empresa-b" }], total: 1, page: 1, pageSize: 25 })); });
      },
    });
    let currentCompany = "empresa-a";
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TenantContext.Provider value={tenantOf(currentCompany)}>{children}</TenantContext.Provider>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => useTitles(PARAMS), { wrapper });
    await waitFor(() => expect(result.current.data?.items).toHaveLength(1));
    expect((result.current.data?.items[0] as { installmentId: string }).installmentId).toBe("da-empresa-a");

    currentCompany = "empresa-b";
    rerender();
    expect(result.current.data).toBeUndefined();
    release();
    await waitFor(() => expect((result.current.data?.items[0] as { installmentId: string } | undefined)?.installmentId).toBe("da-empresa-b"));
  });

  it("na MESMA empresa, trocar de página continua mostrando a página anterior até a nova chegar", async () => {
    let release: () => void = () => undefined;
    routeApi(mocked, {
      get: (_path, options) => {
        const page = (options as { query?: { page?: number } }).query?.page;
        return page === 1
          ? ok({ items: [{ installmentId: "pagina-1" }], total: 60, page: 1, pageSize: 25 })
          : new Promise((resolve) => { release = () => resolve(ok({ items: [{ installmentId: "pagina-2" }], total: 60, page: 2, pageSize: 25 })); });
      },
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TenantContext.Provider value={tenantOf("empresa-a")}>{children}</TenantContext.Provider>
      </QueryClientProvider>
    );
    let page = 1;
    const { result, rerender } = renderHook(() => useTitles({ ...(PARAMS as object), page } as never), { wrapper });
    await waitFor(() => expect(result.current.data?.items).toHaveLength(1));
    page = 2;
    rerender();
    expect((result.current.data?.items[0] as { installmentId: string }).installmentId).toBe("pagina-1");
    expect(result.current.isPlaceholderData).toBe(true);
    release();
    await waitFor(() => expect((result.current.data?.items[0] as { installmentId: string }).installmentId).toBe("pagina-2"));
  });
});
