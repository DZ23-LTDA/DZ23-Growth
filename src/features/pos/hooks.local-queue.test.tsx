import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/features/catalog/hooks", () => ({ useCatalogCompanyId: () => "empresa-a" }));
vi.mock("@/services/pos.service", () => ({
  posService: {
    offline: {
      list: vi.fn(async () => [{ id: "venda-1", state: "na_fila" }, { id: "venda-2", state: "na_fila" }, { id: "venda-3", state: "na_fila" }]),
      summary: vi.fn(async () => ({ pending: 3, problems: 0, foreign: 0, limits: { message: null } })),
    },
  },
}));

import { useLocalQueue } from "./hooks";

/*
 * F5-J2-FIX: o e2e da venda sem internet achou o selo parado em "Sem internet" com 3 vendas na fila. A fila é LOCAL (IndexedDB):
 * ler a fila não depende da rede, mas o TanStack Query pausa a consulta quando o navegador está sem internet (networkMode
 * padrão "online"). O selo e a aba Pendências precisam ler a fila justamente quando não há rede.
 */
describe("useLocalQueue — a fila do aparelho é lida também sem internet", () => {
  afterEach(() => onlineManager.setOnline(true));

  it("sem internet, a consulta da fila roda e traz as 3 vendas", async () => {
    onlineManager.setOnline(false);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useLocalQueue(), { wrapper });
    await waitFor(() => expect(result.current.data?.items).toHaveLength(3));
    expect(result.current.fetchStatus).not.toBe("paused");
  });
});
