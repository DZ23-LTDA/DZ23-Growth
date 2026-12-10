import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { queryClient as appQueryClient } from "@/lib/query-client";

import { useReconciliationLines, useUndoMutation } from "./hooks";
import { ACCOUNT_A, makeLine, page } from "./reconciliation.fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> };

/**
 * F3-J2 (achado no navegador real): o app desliga `refetchOnMount` (lib/query-client). Depois de "Desfazer" na aba
 * "Conciliadas", a lista "A conciliar" (aba desmontada) só era marcada como velha e, ao voltar para ela, mostrava
 * "Nada para conciliar" com a linha desfeita fora da lista — o resumo, montado, já dizia "1 linha sem conciliar".
 */
describe("listas da conciliação depois de uma mudança (F3-J2)", () => {
  beforeEach(() => {
    mocked.get.mockReset();
    mocked.post.mockReset();
  });

  it("a lista de outra aba busca de novo ao voltar, depois de desfazer uma conciliação", async () => {
    const client = new QueryClient({ defaultOptions: appQueryClient.getDefaultOptions() });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const undone = makeLine({ id: "aaaaaaaa-0000-4000-8000-0000000000f1", description: "TARIFA DESFEITA" });
    let pending = page([]);
    mocked.get.mockImplementation(async () => ({ success: true, data: pending }));
    mocked.post.mockResolvedValue({ success: true, data: { ok: true } });

    const first = renderHook(() => useReconciliationLines(ACCOUNT_A, "pendente", 1), { wrapper });
    await waitFor(() => expect(first.result.current.data?.items).toEqual([]));
    first.unmount();

    const undo = renderHook(() => useUndoMutation(), { wrapper });
    pending = page([undone]);
    await act(async () => {
      await undo.result.current.mutateAsync({ id: "rec-1", reason: "motivo do teste" });
    });

    const again = renderHook(() => useReconciliationLines(ACCOUNT_A, "pendente", 1), { wrapper });
    await waitFor(() => expect(again.result.current.data?.items.map((line) => line.description)).toEqual(["TARIFA DESFEITA"]));
  });
});
