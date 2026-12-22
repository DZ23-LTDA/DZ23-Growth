import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { PendingSyncPanel } from "./PendingSyncPanel";
import { fakeApi, fakePosService, installPosFake, makeOfflineSale, newPosFake, renderPos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions }, service: null as null | ReturnType<typeof import("./test-utils").fakePosService> }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("@/services/pos.service", () => ({
  get posService() {
    return mocks.service!.posService;
  },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);

/*
 * FIX-O14C (R3-B-04): a venda offline já paga que entrou SEM cliente (o cliente foi excluído no meio-tempo) aparece em "Vendas que
 * chegaram da fila" como Aceita, com o aviso em português; nenhum texto de cliente aparece.
 */
describe("FIX-O14C: aviso de cliente que não existe mais na venda offline aceita", () => {
  beforeEach(() => {
    const server = newPosFake({ offlineSales: [makeOfflineSale({ state: "aceita", reasonCode: null, reasonMessage: null, conflicts: [{ kind: "cliente_removido" }] })] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
    mocks.access.options = {};
    mocks.service = fakePosService();
    mocks.service.posService.offline.list.mockResolvedValue([]);
  });

  it("mostra o aviso e a venda como Aceita (sem recusa)", async () => {
    const { container } = renderPos(<PendingSyncPanel />);
    const remote = await screen.findByRole("list", { name: "Vendas que chegaram da fila" });
    expect(within(remote).getByText("Aceita")).toBeInTheDocument();
    expect(within(remote).queryByText("Recusada")).not.toBeInTheDocument();
    expect(within(remote).getByText(/O cliente informado não existe mais nesta empresa: a venda entrou sem cliente/u)).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
