import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";

import { getCompanyToday } from "./api";
import { CashFlowView } from "./CashFlowView";
import { serve } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake({}) };
});
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  getCompanyToday: vi.fn(),
}));

const today = vi.mocked(getCompanyToday);

beforeEach(() => {
  today.mockReset();
  serve(api);
});

describe("FIX-TELAS2 item 6: falha ao ler o 'hoje' da empresa no Fluxo de caixa", () => {
  it("mostra o estado de erro padrão com 'Tentar de novo' (nunca a tela vazia)", async () => {
    today.mockRejectedValueOnce(new Error("sem rede"));
    const user = userEvent.setup();
    renderWithClient(<CashFlowView />);
    const botao = await screen.findByRole("button", { name: "Tentar de novo" });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    today.mockResolvedValue("2026-12-09");
    await user.click(botao);
    expect(await screen.findByRole("table", { name: /fluxo de caixa/i })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Tentar de novo" })).toBeNull());
  });
});
