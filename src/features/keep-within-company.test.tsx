import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { useCharges, useChargeableInstallments } from "@/features/charges/hooks";
import { useParties } from "@/features/parties/hooks";
import { useSubjectRequests } from "@/features/privacy/hooks";
import { useContracts, useSalesDocuments } from "@/features/sales/hooks";
import { useSalesReportQuery } from "@/features/sales-reports/hooks";
import { api } from "@/lib/api";
import { apiMock, ok, routeApi } from "@/test/parties";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mocked = apiMock(api);

function tenantOf(id: string): TenantContextValue {
  return { tenant: { company: { id } } as never, tenants: [], switchTenant: async () => undefined };
}

const REPORT = {
  from: "2026-12-01", to: "2026-12-02", groupBy: "dia", kind: "venda",
  totals: { count: 1, grossCents: 1, discountCents: 0, netCents: 1, averageTicketCents: 1, receivableOpenCents: 0, receivedCents: 0 },
  groups: [], reconciliation: { salesNetCents: 1, receivablesCents: 1, differenceCents: 0 },
  restricted: false, generatedAt: "2026-12-02T12:00:00.000Z", source: "x",
};

/** O que cada rota devolve para a empresa A; a empresa B fica pendurada até soltar. */
const CASES: Array<{ nome: string; useCaso: () => { data?: unknown; isPlaceholderData: boolean }; corpoA: unknown }> = [
  { nome: "cobranças (lista)", useCaso: () => useCharges({}), corpoA: { items: [{ id: "c-a" }], total: 1, page: 1, pageSize: 25 } },
  { nome: "pessoas (lista)", useCaso: () => useParties({ role: "customer", page: 1, pageSize: 25 } as never), corpoA: { items: [{ id: "p-a" }], total: 1, page: 1, pageSize: 25 } },
  { nome: "privacidade (solicitações)", useCaso: () => useSubjectRequests({ page: 1, pageSize: 25 } as never), corpoA: { items: [{ id: "s-a" }], total: 1, page: 1, pageSize: 25 } },
  { nome: "vendas (documentos)", useCaso: () => useSalesDocuments({ kind: "venda", page: 1, pageSize: 25 } as never), corpoA: { items: [{ id: "v-a" }], total: 1, page: 1, pageSize: 25 } },
  { nome: "vendas (contratos)", useCaso: () => useContracts({}), corpoA: { items: [{ id: "k-a" }] } },
  { nome: "cobranças (parcelas cobráveis)", useCaso: () => useChargeableInstallments("ana"), corpoA: { items: [{ installmentId: "i-a", openCents: 100, documentStatus: "ativo" }], total: 1, page: 1, pageSize: 20 } },
  { nome: "relatório de vendas", useCaso: () => useSalesReportQuery({ from: "2026-12-01", to: "2026-12-02", groupBy: "dia" }, true), corpoA: REPORT },
];

describe("FIX-TELAS2 item 4: trocar de empresa nunca mostra o dado da anterior", () => {
  for (const caso of CASES) {
    it(`${caso.nome}: empresa nova carrega sem dado da empresa A`, async () => {
      let atual = "empresa-a";
      const pendentes: Array<() => void> = [];
      routeApi(mocked, {
        get: () => (atual === "empresa-a" ? ok(caso.corpoA) : new Promise((resolve) => { pendentes.push(() => resolve(ok(caso.corpoA))); })),
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <TenantContext.Provider value={tenantOf(atual)}>{children}</TenantContext.Provider>
        </QueryClientProvider>
      );
      const { result, rerender } = renderHook(() => caso.useCaso(), { wrapper });
      await waitFor(() => expect(result.current.data).toBeDefined());

      atual = "empresa-b";
      rerender();
      expect(result.current.data).toBeUndefined();
      expect(result.current.isPlaceholderData).toBe(false);
      pendentes.forEach((soltar) => soltar());
      await waitFor(() => expect(result.current.data).toBeDefined());
    });
  }
});
