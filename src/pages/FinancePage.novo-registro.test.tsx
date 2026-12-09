import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiMock, routeApi } from "@/test/parties";
import { preencher } from "@/test/preencher";
import {
  CAT_ALUGUEL, DOC_ID, financeRoutes, makeDetail, makeItem, newFake, renderFinance, type FakeFinance,
} from "@/features/finance/test-utils";

import { FinancePage } from "./FinancePage";

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total.
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock("@/components/ds/RecordHistory", () => ({ RecordHistory: () => <p>histórico</p> }));
vi.mock("@/features/drafts/useDraftForm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/drafts/useDraftForm")>();
  return { ...actual, useDraftScope: () => ({ tenantId: "t", companyId: "empresa-a", userId: "u" }) };
});

const mockedApi = apiMock(api);
let server: FakeFinance;
const renderAt = (url: string) => renderFinance(<FinancePage />, url);

describe("Financeiro abre o que a paleta e o menu Novo pedem (F1-G3, migrado na F3-I1)", () => {
  beforeEach(() => {
    server = newFake({ titles: [makeItem({ description: "Pão do mês", amountCents: 5000, openCents: 5000 })], detail: makeDetail() });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, financeRoutes(server));
    window.localStorage.clear();
  });

  it("?novo=1&tipo=receber abre a conta a receber (Nova receita)", async () => {
    renderAt("/dashboard/financeiro?novo=1&tipo=receber");
    expect(await screen.findByRole("dialog", { name: "Nova conta a receber" })).toBeInTheDocument();
  });

  it("?novo=1&tipo=pagar abre a conta a pagar (Nova despesa) e salva como pagar", async () => {
    const user = userEvent.setup();
    renderAt("/dashboard/financeiro?novo=1&tipo=pagar");
    const dialogo = await screen.findByRole("dialog", { name: "Nova conta a pagar" });
    await user.click(within(dialogo).getByLabelText("Fornecedor"));
    await user.paste("Pad");
    await user.click(await within(dialogo).findByRole("button", { name: /Padaria Sol/u }));
    await preencher(user, within(dialogo).getByLabelText("Descrição"), "Farinha");
    await preencher(user, within(dialogo).getByLabelText("Valor (R$)"), "80");
    await user.selectOptions(await within(dialogo).findByRole("combobox", { name: "Categoria" }), CAT_ALUGUEL);
    await user.click(within(dialogo).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(server.calls.some((c) => c.method === "POST" && c.path === "/api/finance/documents")).toBe(true));
    const body = server.calls.find((c) => c.method === "POST" && c.path === "/api/finance/documents")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ direction: "pagar", description: "Farinha", allocations: [{ categoryId: CAT_ALUGUEL, amountCents: 8000 }] });
    await waitFor(() => expect(dialogo).not.toBeInTheDocument());
  });

  it("formulário novo guarda rascunho da empresa: fechar sem mudar não pergunta nada", async () => {
    const user = userEvent.setup();
    renderAt("/dashboard/financeiro?novo=1&tipo=receber");
    await screen.findByRole("dialog", { name: "Nova conta a receber" });
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("?registro=<id> abre os detalhes do lançamento", async () => {
    renderAt(`/dashboard/financeiro?registro=${DOC_ID}`);
    expect(await screen.findByRole("dialog", { name: "Detalhes do lançamento" })).toBeInTheDocument();
    expect(await screen.findByText("Aluguel do espaço")).toBeInTheDocument();
  });
});
