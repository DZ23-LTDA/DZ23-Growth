import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FinancePage } from "./FinancePage";

const createItem = vi.hoisted(() => vi.fn());

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/drafts/useDraftForm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/drafts/useDraftForm")>();
  return { ...actual, useDraftScope: () => ({ tenantId: "t", companyId: "empresa-a", userId: "u" }) };
});
vi.mock("@/services/hooks/useFinance", () => ({
  useFinance: () => ({
    data: [{ id: "f1", customer: "Padaria Sol", description: "Pão do mês", amount: 50, dueAt: "2026-12-10T12:00:00.000Z", status: "aberta", direction: "receber" }],
    isLoading: false,
  }),
  useCreateFinanceItem: () => ({ mutate: createItem }),
  useUpdateFinanceItem: () => ({ mutate: vi.fn() }),
  useDeleteFinanceItem: () => ({ mutate: vi.fn() }),
  useSetInvoiceStatus: () => ({ mutate: vi.fn() }),
  useSendCharge: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/services/finance.service", () => ({
  useFinanceMeta: () => ({
    categories: [], costCenters: [], costCenterEntries: [], catalogStatus: "ready",
    addCategory: vi.fn(), removeCategory: vi.fn(), addCostCenter: vi.fn(), removeCostCenter: vi.fn(),
  }),
  withCostCenterId: (value: unknown) => value,
}));
vi.mock("@/components/finance/InvoiceDetailsDrawer", () => ({
  InvoiceDetailsDrawer: (props: { invoice: { description: string } | null }) =>
    props.invoice ? <div role="dialog" aria-label={`Detalhes ${props.invoice.description}`} /> : null,
}));

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><FinancePage /></MemoryRouter>);

describe("Financeiro abre o que a paleta e o menu Novo pedem (F1-G3)", () => {
  beforeEach(() => {
    createItem.mockReset();
    window.localStorage.clear();
  });

  it("?novo=1&tipo=receber abre a conta a receber (Nova receita)", () => {
    renderAt("/dashboard/financeiro?novo=1&tipo=receber");
    expect(screen.getByRole("dialog", { name: "Nova conta a receber" })).toBeInTheDocument();
  });

  it("?novo=1&tipo=pagar abre a conta a pagar (Nova despesa) e salva como pagar", async () => {
    const user = userEvent.setup();
    renderAt("/dashboard/financeiro?novo=1&tipo=pagar");
    const dialogo = screen.getByRole("dialog", { name: "Nova conta a pagar" });
    await user.type(screen.getByLabelText("Fornecedor"), "Moinho Sul");
    const valor = screen.getByLabelText("Valor (R$)");
    await user.clear(valor);
    await user.type(valor, "80");
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    expect(createItem).toHaveBeenCalledTimes(1);
    expect(createItem.mock.calls[0]![0]).toMatchObject({ customer: "Moinho Sul", amount: 80, direction: "pagar" });
    expect(dialogo).not.toBeInTheDocument();
  });

  it("formulário novo guarda rascunho da empresa: fechar sem mudar não pergunta nada", async () => {
    const user = userEvent.setup();
    renderAt("/dashboard/financeiro?novo=1&tipo=receber");
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("?registro=<id> abre os detalhes do lançamento", () => {
    renderAt("/dashboard/financeiro?registro=f1");
    expect(screen.getByRole("dialog", { name: "Detalhes Pão do mês" })).toBeInTheDocument();
  });
});
