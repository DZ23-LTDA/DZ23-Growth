import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiMock, makeParty, ok } from "@/test/parties";

import { useDeleteParty, useSaveParty } from "./hooks";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

/*
 * F2-FIX14 item 3d: salvar, editar ou excluir pessoa invalida também as listas de escolha
 * (`["parties", empresa, "lookup", papel]`: cliente do Caixa, de Vendas, da Agenda…), não só a lista
 * e a ficha — senão o nome novo (ou a pessoa excluída) segue no seletor até recarregar a página.
 */
const mockedApi = apiMock(api);

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  // Fora do TenantProvider a empresa do cache é "".
  client.setQueryData(["parties", "", "lookup", "customer"], [{ id: "p-1", name: "Nome antigo" }]);
  client.setQueryData(["parties", "", "lookup", "supplier"], [{ id: "p-2", name: "Fornecedor" }]);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const invalidated = () => client.getQueryCache().findAll({ queryKey: ["parties", "", "lookup"] }).filter((query) => query.state.isInvalidated).map((query) => query.queryKey[3]);
  return { client, wrapper, invalidated };
}

describe("hooks de pessoas — cache das listas de escolha (F2-FIX14)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockedApi)) fn.mockReset();
  });

  it("salvar (editar) uma pessoa invalida as listas de escolha de todos os papéis", async () => {
    const party = makeParty({ id: "p-1", name: "Nome novo" });
    mockedApi.patch.mockResolvedValue(ok(party));
    const { wrapper, invalidated } = setup();
    const { result } = renderHook(() => useSaveParty(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: "p-1", body: { name: "Nome novo" } as never });
    });
    expect(invalidated().sort()).toEqual(["customer", "supplier"]);
  });

  it("criar uma pessoa também invalida as listas de escolha", async () => {
    mockedApi.post.mockResolvedValue(ok(makeParty({ id: "p-9", name: "Cliente novo" })));
    const { wrapper, invalidated } = setup();
    const { result } = renderHook(() => useSaveParty(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ body: { name: "Cliente novo" } as never });
    });
    expect(invalidated().sort()).toEqual(["customer", "supplier"]);
  });

  it("excluir uma pessoa invalida as listas de escolha", async () => {
    mockedApi.delete.mockResolvedValue(undefined);
    const { wrapper, invalidated } = setup();
    const { result } = renderHook(() => useDeleteParty(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync("p-1");
    });
    expect(invalidated().sort()).toEqual(["customer", "supplier"]);
  });
});
