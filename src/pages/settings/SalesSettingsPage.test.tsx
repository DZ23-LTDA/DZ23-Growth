import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import { SalesSettingsPage } from "./SalesSettingsPage";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  save: vi.fn(),
  priceLists: vi.fn(),
  salespeople: vi.fn(),
  rules: vi.fn(),
  access: { current: null as null | ReturnType<typeof import("@/test/access").fakeAccess> },
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/features/pricing/api", async (original) => ({
  ...(await original<typeof import("@/features/pricing/api")>()),
  getSalesSettings: mocks.settings,
  updateSalesSettings: mocks.save,
  listPriceLists: mocks.priceLists,
  listSalespeople: mocks.salespeople,
  listCommissionRules: mocks.rules,
}));
vi.mock("@/features/catalog/api", async (original) => ({
  ...(await original<typeof import("@/features/catalog/api")>()),
  listCatalogItems: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 200 }),
  listCatalogCategories: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/services/team.service", () => ({ TeamApiClient: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const SETTINGS = {
  maxDiscountBp: 1000,
  defaultValidityDays: 15,
  defaultInstallments: 1,
  defaultIntervalDays: 30,
  quoteFooter: null,
  nextNumbers: { orcamento: 10, pedido: 1, venda: 42, contrato: 3 },
};

beforeEach(() => {
  mocks.access.current = fakeAccess();
  mocks.settings.mockReset().mockResolvedValue(SETTINGS);
  mocks.save.mockReset();
  mocks.priceLists.mockReset().mockResolvedValue([]);
  mocks.salespeople.mockReset().mockResolvedValue([]);
  mocks.rules.mockReset().mockResolvedValue([]);
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  setViewport(1280);
  window.localStorage.clear();
});

afterEach(() => restoreViewport());

async function abrirNumeracao(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("tab", { name: "Numeração e padrões" }));
  return screen.findByRole("form", { name: "Numeração e padrões" });
}

describe("Configurações › Vendas (F2-G4)", () => {
  it("tem um título e as quatro abas; abre em Tabelas de preço", async () => {
    const { container } = renderWithClient(<SalesSettingsPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Vendas" })).toBeInTheDocument();
    for (const nome of ["Tabelas de preço", "Vendedores", "Regras de comissão", "Numeração e padrões"]) {
      expect(screen.getByRole("tab", { name: nome })).toBeInTheDocument();
    }
    expect(screen.getByRole("tab", { name: "Tabelas de preço" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("Nenhuma tabela de preço")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("a aba de preço e impostos traz a ajuda sobre CBS e IBS (REQ-R27-047)", async () => {
    const user = userEvent.setup();
    renderWithClient(<SalesSettingsPage />);
    await user.click(screen.getByRole("tab", { name: "Preço e impostos" }));
    expect(await screen.findByText("Ajuda: o que muda com CBS e IBS em 2027")).toBeInTheDocument();
  });

  it("F2-J1: em 390 px as abas quebram linha, sem caixa de rolagem lateral", async () => {
    setViewport(390);
    renderWithClient(<SalesSettingsPage />);
    const abas = screen.getByRole("tablist");
    expect(abas.className).toMatch(/\bflex-wrap\b/u);
    expect(abas.className).not.toMatch(/\bmin-w-max\b/u);
    for (let node = abas.parentElement; node; node = node.parentElement) {
      expect(node.className, "nenhum ancestral com rolagem lateral").not.toMatch(/\boverflow-x-(auto|scroll)\b/u);
    }
    expect(await screen.findByText("Nenhuma tabela de preço")).toBeInTheDocument();
  });

  it("a aba vem da URL (?aba=numeracao)", async () => {
    renderWithClient(<SalesSettingsPage />, "/dashboard/configuracoes/vendas?aba=numeracao");
    expect(await screen.findByRole("form", { name: "Numeração e padrões" })).toBeInTheDocument();
  });

  it("mostra os próximos números e os padrões que vieram do servidor", async () => {
    const user = userEvent.setup();
    renderWithClient(<SalesSettingsPage />);
    const form = await abrirNumeracao(user);
    expect(await within(form).findByLabelText("Próximo número de venda")).toHaveValue("42");
    expect(within(form).getByLabelText("Validade padrão do orçamento (dias)")).toHaveValue("15");
    expect(within(form).getByLabelText("Desconto máximo sem aprovação (%)")).toHaveValue("10");
    await expectNoAxeViolations(form);
  });

  it("próximo número menor que o atual mostra 'A numeração só pode avançar' e não envia", async () => {
    const user = userEvent.setup();
    renderWithClient(<SalesSettingsPage />);
    const form = await abrirNumeracao(user);
    const venda = await within(form).findByLabelText("Próximo número de venda");
    await preencher(user, venda, "40");
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    expect(await within(form).findByText("A numeração só pode avançar. O próximo número já é 42.")).toBeInTheDocument();
    expect(venda).toHaveAttribute("aria-invalid", "true");
    expect(venda).toHaveFocus();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("salva só o que mudou, com desconto em pontos-base", async () => {
    mocks.save.mockResolvedValue({ ...SETTINGS, maxDiscountBp: 750, nextNumbers: { ...SETTINGS.nextNumbers, venda: 100 } });
    const user = userEvent.setup();
    renderWithClient(<SalesSettingsPage />);
    const form = await abrirNumeracao(user);
    await preencher(user, await within(form).findByLabelText("Próximo número de venda"), "100");
    await preencher(user, within(form).getByLabelText("Desconto máximo sem aprovação (%)"), "7,5");
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ maxDiscountBp: 750, nextNumbers: { venda: 100 } }));
    expect(mocks.toast.success).toHaveBeenCalledWith("Configurações de venda salvas.");
  });

  it("se outra pessoa já avançou a numeração, o 409 do servidor aparece com a próxima ação", async () => {
    mocks.save.mockRejectedValue(new ApiError({ code: "conflict", httpStatus: 409, message: "x", details: { serverCode: "SEQUENCE_CANNOT_GO_BACK" } }));
    const user = userEvent.setup();
    renderWithClient(<SalesSettingsPage />);
    const form = await abrirNumeracao(user);
    await preencher(user, await within(form).findByLabelText("Próximo número de venda"), "43");
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("A numeração só pode avançar. Atualize a página para ver o próximo número atual.");
  });

  it("sem settings.edit a página fica só leitura", async () => {
    mocks.access.current = fakeAccess({ denyActions: [["settings", "edit"]] });
    const user = userEvent.setup();
    renderWithClient(<SalesSettingsPage />);
    expect(await screen.findByText(/Você pode consultar, mas não alterar/u)).toBeInTheDocument();
    expect(await screen.findByText("Nenhuma tabela de preço")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Nova tabela" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Regras de comissão" }));
    expect(await screen.findByText("Nenhuma regra de comissão")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Nova regra" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Numeração e padrões" }));
    expect(await screen.findByText("A numeração e os padrões de venda ficam com quem edita as configurações.")).toBeInTheDocument();
    expect(mocks.settings).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Salvar" })).not.toBeInTheDocument();
  });

  it("sem acesso a comissões, a aba de regras explica em vez de dar erro", async () => {
    mocks.access.current = fakeAccess({ deny: ["commissions"] });
    const user = userEvent.setup();
    renderWithClient(<SalesSettingsPage />);
    await user.click(await screen.findByRole("tab", { name: "Regras de comissão" }));
    expect(await screen.findByText("Sem acesso às regras de comissão")).toBeInTheDocument();
    expect(mocks.rules).not.toHaveBeenCalled();
  });

  it("erro ao carregar a numeração tem tentar de novo", async () => {
    mocks.settings.mockRejectedValueOnce(new ApiError({ code: "server", httpStatus: 500, message: "x" }));
    const user = userEvent.setup();
    renderWithClient(<SalesSettingsPage />);
    await user.click(await screen.findByRole("tab", { name: "Numeração e padrões" }));
    await user.click(await screen.findByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("form", { name: "Numeração e padrões" })).toBeInTheDocument();
  });
});
