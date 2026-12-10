import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import {
  CAT_VENDAS, DOC_ID, financeRoutes, makeDetail, makeItem, makeSaleDetail, newFake, renderFinance, type FakeFinance,
} from "@/features/finance/test-utils";

import { FinancePage } from "./FinancePage";

/**
 * F2-G8 (migrado na F3-I1 para o domínio novo de títulos, `/api/finance/titles`) — título a receber que
 * nasceu da venda (`origin: 'venda'`): mostra "Venda nº 123", trava valor e pessoa ("Altere pela venda.") e
 * não oferece excluir (o servidor responde 409 FINANCE_TITLE_LOCKED_BY_ORIGIN). O selo da lista vira link (o servidor entrega
 * `originRef` na lista desde a F3-FIX10); no detalhe e na edição o próprio selo "Veio da Venda nº 123" é o link.
 */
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

const VENDA_DOC = "eeeeeeee-0000-4000-8000-0000000000aa";
const VENDA = makeItem({
  installmentId: "ffffffff-0000-4000-8000-0000000000aa", documentId: VENDA_DOC, description: "Venda nº 123 · parcela 1/3", origin: "venda", originLabel: "Venda",
  documentNumber: "123", originRef: "venda-123", amountCents: 3334, openCents: 3334, installments: 3, partyName: "Padaria Sol",
});
const MANUAL = makeItem({ description: "Aluguel do espaço", partyName: "Mercado Bom" });

function mobileCard(text: string): HTMLElement {
  const list = screen.getByTestId("finance-mobile-list");
  const card = within(list).getByText(text).closest("article");
  if (!card) throw new Error(`cartão não achado: ${text}`);
  return card as HTMLElement;
}

async function openReceivables(width = 390) {
  setViewport(width);
  const user = userEvent.setup();
  const view = renderFinance(<FinancePage />);
  await user.click(await screen.findByRole("tab", { name: "A receber" }));
  await screen.findByText("Aluguel do espaço");
  return Object.assign(user, { unmount: view.unmount });
}

describe("Financeiro ↔ venda (F2-G8, migrado na F3-I1)", () => {
  beforeEach(() => {
    server = newFake({ titles: [VENDA, MANUAL] });
    server.overrides.set(`GET /api/finance/documents/${VENDA_DOC}`, () => ({ success: true, data: { document: makeSaleDetail() } }));
    server.overrides.set(`GET /api/finance/documents/${DOC_ID}`, () => ({ success: true, data: { document: makeDetail() } }));
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, financeRoutes(server));
    window.localStorage.clear();
  });

  it("título da venda mostra 'Venda nº 123' na tabela (tela larga) e no cartão (celular); o manual não mostra selo de venda", async () => {
    const view = await openReceivables(1280);
    expect(within(screen.getByTestId("finance-desktop-table")).getByRole("link", { name: "Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    view.unmount();
    await openReceivables(390);
    expect(within(mobileCard("Venda nº 123 · parcela 1/3")).getByRole("link", { name: "Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    expect(within(mobileCard("Aluguel do espaço")).queryByText(/Venda nº/u)).toBeNull();
  });

  it("título da venda não oferece excluir; o manual continua oferecendo", async () => {
    await openReceivables();
    expect(within(mobileCard("Venda nº 123 · parcela 1/3")).queryByRole("button", { name: /Excluir/u })).toBeNull();
    expect(within(mobileCard("Aluguel do espaço")).getByRole("button", { name: /Excluir/u })).toBeInTheDocument();
  });

  it("editar título da venda: valor e pessoa desabilitados com 'Altere pela venda.'; salva só descrição, número e observação", async () => {
    const user = await openReceivables();
    await user.click(within(mobileCard("Venda nº 123 · parcela 1/3")).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar lançamento" });
    expect(within(dialog).getByLabelText("Valor (R$)")).toBeDisabled();
    expect(within(dialog).getByLabelText("Cliente")).toBeDisabled();
    expect(dialog).toHaveTextContent("Este título veio da Venda nº 123. Altere pela venda.");
    // FIX-TELAS2 item 2: o próprio selo é o link.
    expect(within(dialog).getByRole("link", { name: "Veio da Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    expect(within(dialog).getByLabelText("Valor (R$)")).toHaveAccessibleDescription(/Altere pela venda/u);
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(server.calls.some((c) => c.method === "PATCH")).toBe(true));
    const patch = server.calls.find((c) => c.method === "PATCH")!.body as Record<string, unknown>;
    expect(patch).not.toHaveProperty("allocations");
    expect(patch).not.toHaveProperty("competenceDate");
    expect(patch).toMatchObject({ description: "Venda nº 123 · parcela 1/3" });
  });

  it("editar lançamento manual: pessoa e valor também ficam fixos (mudam por renegociação), competência e rateio seguem livres", async () => {
    const user = await openReceivables();
    await user.click(within(mobileCard("Aluguel do espaço")).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar lançamento" });
    expect(within(dialog).getByLabelText("Competência")).toBeEnabled();
    expect(within(dialog).getByLabelText("Valor (R$)")).toBeDisabled();
    expect(dialog).not.toHaveTextContent("Altere pela venda.");
  });

  it("três abas: A receber, A pagar e Recorrentes", async () => {
    renderFinance(<FinancePage />);
    expect(await screen.findByRole("tab", { name: "A receber" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "A pagar" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Recorrentes" })).toBeInTheDocument();
  });

  it("FIX-TELAS1 item 19: ?aba=receber&situacao=vencido&competencia=2026-11&categoria=<id> abre a lista já filtrada, com os filtros preenchidos", async () => {
    renderFinance(<FinancePage />, `/dashboard/financeiro?aba=receber&situacao=vencido&competencia=2026-11&categoria=${CAT_VENDAS}`);
    await waitFor(() => {
      const call = [...server.calls].reverse().find((c) => c.method === "GET" && c.path === "/api/finance/titles");
      expect(call?.query).toMatchObject({ direction: "receber", status: "vencida", competence: "2026-11", categoryId: CAT_VENDAS });
    });
    expect(screen.getByLabelText("Situação")).toHaveValue("vencida");
    expect(await screen.findByLabelText("Competência")).toHaveValue("2026-11");
    await waitFor(() => expect(screen.getByLabelText("Categoria")).toHaveValue(CAT_VENDAS));
  });

  it("FIX-TELAS1 item 19: valores inválidos no endereço são ignorados (nada de filtro quebrado)", async () => {
    renderFinance(<FinancePage />, "/dashboard/financeiro?aba=pagar&situacao=qualquer&competencia=hoje&categoria=nao-e-uuid");
    await waitFor(() => expect(server.calls.some((c) => c.method === "GET" && c.path === "/api/finance/titles")).toBe(true));
    const call = server.calls.find((c) => c.method === "GET" && c.path === "/api/finance/titles")!;
    expect(call.query).not.toHaveProperty("status");
    expect(call.query).not.toHaveProperty("competence");
    expect(call.query).not.toHaveProperty("categoryId");
  });

  it("acessibilidade (axe) da lista e do formulário travado", async () => {
    const user = await openReceivables();
    await expectNoAxeViolations(document.body);
    await user.click(within(mobileCard("Venda nº 123 · parcela 1/3")).getByRole("button", { name: "Editar" }));
    await screen.findByRole("dialog", { name: "Editar lançamento" });
    await expectNoAxeViolations(document.body);
  });
});
