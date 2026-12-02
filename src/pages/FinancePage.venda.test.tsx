import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { FinancePage } from "./FinancePage";

/**
 * F2-G8 — título a receber que nasceu da venda (C5: `origin: 'venda'`, `saleId`, `saleNumber`):
 * mostra "Venda nº 123" com link para o detalhe da venda, trava valor e cliente ("Altere pela venda.")
 * e não oferece excluir (o servidor responde 409 RECEIVABLE_FROM_SALE_LOCKED).
 */
const updateItem = vi.hoisted(() => vi.fn());
const removeItem = vi.hoisted(() => vi.fn());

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
    data: [
      {
        id: "f-venda", customer: "Padaria Sol", description: "Venda nº 123 · parcela 1/3", amount: 33.34, amountCents: 3334,
        dueAt: "2026-12-10T12:00:00.000Z", status: "aberta", direction: "receber", origin: "venda", saleId: "venda-123", saleNumber: 123,
        partyId: "p1", installment: 1, installments: 3, createdAt: "2026-12-01T12:00:00.000Z",
      },
      {
        id: "f-manual", customer: "Mercado Bom", description: "Aluguel do espaço", amount: 50,
        dueAt: "2026-12-12T12:00:00.000Z", status: "aberta", direction: "receber", origin: "manual", createdAt: "2026-12-01T12:00:00.000Z",
      },
    ],
    isLoading: false,
  }),
  useCreateFinanceItem: () => ({ mutate: vi.fn() }),
  useUpdateFinanceItem: () => ({ mutate: updateItem }),
  useDeleteFinanceItem: () => ({ mutate: removeItem }),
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
vi.mock("@/components/finance/InvoiceDetailsDrawer", () => ({ InvoiceDetailsDrawer: () => null }));

const renderPage = () => render(<MemoryRouter initialEntries={["/dashboard/financeiro"]}><FinancePage /></MemoryRouter>);

async function openReceivables() {
  const user = userEvent.setup();
  renderPage();
  await user.click(screen.getByRole("tab", { name: /Contas a receber|A receber/ }));
  return user;
}

function mobileCard(text: string): HTMLElement {
  const list = screen.getByTestId("finance-mobile-list");
  const card = within(list).getByText(text).closest("article");
  if (!card) throw new Error(`cartão não achado: ${text}`);
  return card as HTMLElement;
}

describe("Financeiro ↔ venda (F2-G8)", () => {
  beforeEach(() => {
    updateItem.mockReset();
    removeItem.mockReset();
    window.localStorage.clear();
  });

  it("título da venda mostra 'Venda nº 123' com link para o detalhe da venda (tabela e celular)", async () => {
    await openReceivables();
    const links = screen.getAllByRole("link", { name: "Venda nº 123" });
    expect(links.length).toBe(2);
    for (const link of links) expect(link).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    expect(within(mobileCard("Aluguel do espaço")).queryByRole("link", { name: /Venda nº/ })).toBeNull();
  });

  it("título da venda não oferece excluir; o manual continua oferecendo", async () => {
    await openReceivables();
    expect(within(mobileCard("Venda nº 123 · parcela 1/3")).queryByRole("button", { name: /Excluir/ })).toBeNull();
    expect(within(mobileCard("Aluguel do espaço")).getByRole("button", { name: /Excluir/ })).toBeInTheDocument();
  });

  it("editar título da venda: valor e cliente desabilitados com 'Altere pela venda.'; salva sem mandar valor nem cliente", async () => {
    const user = await openReceivables();
    await user.click(within(mobileCard("Venda nº 123 · parcela 1/3")).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar lançamento" });
    expect(within(dialog).getByLabelText("Valor (R$)")).toBeDisabled();
    expect(within(dialog).getByLabelText("Cliente")).toBeDisabled();
    expect(dialog).toHaveTextContent("Este título veio da Venda nº 123. Altere pela venda.");
    expect(within(dialog).getByRole("link", { name: "Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    expect(within(dialog).getByLabelText("Valor (R$)")).toHaveAccessibleDescription(/Altere pela venda/);
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));
    expect(updateItem).toHaveBeenCalledTimes(1);
    const patch = updateItem.mock.calls[0]![0].patch as Record<string, unknown>;
    expect(patch).not.toHaveProperty("amount");
    expect(patch).not.toHaveProperty("customer");
    expect(patch).toMatchObject({ description: "Venda nº 123 · parcela 1/3" });
  });

  it("editar lançamento manual continua com valor e cliente livres", async () => {
    const user = await openReceivables();
    await user.click(within(mobileCard("Aluguel do espaço")).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar lançamento" });
    expect(within(dialog).getByLabelText("Valor (R$)")).toBeEnabled();
    expect(within(dialog).getByLabelText("Cliente")).toBeEnabled();
    expect(dialog).not.toHaveTextContent("Altere pela venda.");
  });

  it("acessibilidade (axe) da lista e do formulário travado", async () => {
    const user = await openReceivables();
    await expectNoAxeViolations(document.body);
    await user.click(within(mobileCard("Venda nº 123 · parcela 1/3")).getByRole("button", { name: "Editar" }));
    await screen.findByRole("dialog", { name: "Editar lançamento" });
    await expectNoAxeViolations(document.body);
  });
});
