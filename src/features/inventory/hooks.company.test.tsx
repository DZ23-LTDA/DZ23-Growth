import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { apiMock, ok, routeApi } from "@/test/parties";

import { useBalances, useBlocks, useLots, useReservations, useTransfers } from "./hooks";

/**
 * FIX-O7 G-01 — trocar de empresa nunca mostra o saldo, o lote, a reserva, o bloqueio ou a transferência da anterior. A chave
 * leva a empresa, mas `keepPreviousData` devolvia a página da chave anterior seja ela qual fosse; `keepWithinCompany` só
 * mantém a página anterior dentro da MESMA empresa.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

const mocked = apiMock(api);

function tenantOf(companyId: string): TenantContextValue {
  return { tenant: { company: { id: companyId } } as TenantContextValue["tenant"], tenants: [], switchTenant: async () => undefined };
}

const page = (marker: string, extra: Record<string, unknown> = {}) => ({ items: [{ marker }], page: 1, pageSize: 50, total: 1, ...extra });

const HOOKS = [
  { name: "saldos", path: "/api/inventory/v2/balances", use: () => useBalances({ page: 1, pageSize: 50 }), extra: { costVisible: true } },
  { name: "lotes", path: "/api/inventory/v2/lots", use: () => useLots({ page: 1, pageSize: 50 }), extra: {} },
  { name: "reservas", path: "/api/inventory/v2/reservations", use: () => useReservations({ page: 1, pageSize: 50 }), extra: {} },
  { name: "bloqueios", path: "/api/inventory/v2/blocks", use: () => useBlocks({ page: 1, pageSize: 50 }), extra: {} },
  { name: "transferências", path: "/api/inventory/v2/transfers", use: () => useTransfers({ page: 1, pageSize: 50 }), extra: { costVisible: true } },
] as const;

function markerOf(data: unknown): string | undefined {
  return (data as { items?: Array<{ marker?: string }> } | undefined)?.items?.[0]?.marker;
}

describe("FIX-O7 G-01: trocar de empresa não mostra o estoque da anterior", () => {
  it.each(HOOKS)("$name: enquanto a empresa nova carrega, nada da empresa A aparece", async ({ path, use, extra }) => {
    let company = "empresa-a";
    let release: () => void = () => undefined;
    routeApi(mocked, {
      get: (requested) => {
        if (requested !== path) throw new Error(`GET inesperado ${requested}`);
        return company === "empresa-a"
          ? ok(page("da-empresa-a", extra))
          : new Promise((resolve) => { release = () => resolve(ok(page("da-empresa-b", extra))); });
      },
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TenantContext.Provider value={tenantOf(company)}>{children}</TenantContext.Provider>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => use(), { wrapper });
    await waitFor(() => expect(markerOf(result.current.data)).toBe("da-empresa-a"));

    company = "empresa-b";
    rerender();
    expect(markerOf(result.current.data)).toBeUndefined();
    release();
    await waitFor(() => expect(markerOf(result.current.data)).toBe("da-empresa-b"));
  });

  it("na MESMA empresa, trocar de página continua mostrando a página anterior até a nova chegar", async () => {
    let release: () => void = () => undefined;
    routeApi(mocked, {
      get: (_path, arg) => {
        const requested = (arg as { query?: { page?: number } } | undefined)?.query?.page;
        return requested === 1
          ? ok(page("pagina-1", { costVisible: true, total: 120 }))
          : new Promise((resolve) => { release = () => resolve(ok(page("pagina-2", { costVisible: true, total: 120, page: 2 }))); });
      },
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TenantContext.Provider value={tenantOf("empresa-a")}>{children}</TenantContext.Provider>
      </QueryClientProvider>
    );
    let current = 1;
    const { result, rerender } = renderHook(() => useBalances({ page: current, pageSize: 50 }), { wrapper });
    await waitFor(() => expect(markerOf(result.current.data)).toBe("pagina-1"));
    current = 2;
    rerender();
    expect(markerOf(result.current.data)).toBe("pagina-1");
    expect(result.current.isPlaceholderData).toBe(true);
    release();
    await waitFor(() => expect(markerOf(result.current.data)).toBe("pagina-2"));
  });
});
