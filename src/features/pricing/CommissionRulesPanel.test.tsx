import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import type { CommissionRule } from "./api";
import { CommissionRulesPanel } from "./CommissionRulesPanel";

const mocks = vi.hoisted(() => ({
  rules: vi.fn(),
  salespeople: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  items: vi.fn(),
  categories: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  listCommissionRules: mocks.rules,
  listSalespeople: mocks.salespeople,
  createCommissionRule: mocks.create,
  updateCommissionRule: mocks.update,
  deleteCommissionRule: mocks.remove,
}));
vi.mock("@/features/catalog/api", async (original) => ({
  ...(await original<typeof import("@/features/catalog/api")>()),
  listCatalogItems: mocks.items,
  listCatalogCategories: mocks.categories,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({}) };
});

const ARROZ = { id: "11111111-1111-4111-8111-111111111111", type: "produto", format: "simples", name: "Arroz 5 kg", sku: "ARZ", unit: "UN", salePriceCents: 2990, fiscal: {}, variants: [], kit: null, active: true, ownerId: "u", isDemo: false, createdAt: "", updatedAt: "" };

function rule(over: Partial<CommissionRule>): CommissionRule {
  return { id: "r1", salespersonId: null, scope: "geral", percentBp: 300, base: "faturamento", active: true, ...over };
}

beforeEach(() => {
  mocks.rules.mockReset().mockResolvedValue([
    rule({}),
    rule({ id: "r2", salespersonId: "s1", scope: "item", itemId: ARROZ.id, percentBp: 500, base: "recebimento" }),
  ]);
  mocks.salespeople.mockReset().mockResolvedValue([{ id: "s1", name: "Ana Souza", active: true }]);
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.remove.mockReset();
  mocks.items.mockReset().mockResolvedValue({ items: [ARROZ], total: 1, page: 1, pageSize: 200 });
  mocks.categories.mockReset().mockResolvedValue([{ id: "22222222-2222-4222-8222-222222222222", name: "Mercearia" }]);
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  setViewport(1280);
});

afterEach(() => restoreViewport());

describe("CommissionRulesPanel (F2-G4)", () => {
  it("lista as regras com vendedor, alcance, percentual e base", async () => {
    const { container } = renderWithClient(<CommissionRulesPanel canEdit />);
    const tabela = await screen.findByRole("table", { name: "Regras de comissão" });
    expect(within(tabela).getByText("Todos os vendedores")).toBeInTheDocument();
    expect(within(tabela).getByText("Ana Souza")).toBeInTheDocument();
    expect(within(tabela).getByText("Item: Arroz 5 kg")).toBeInTheDocument();
    expect(within(tabela).getByText("5 %")).toBeInTheDocument();
    expect(within(tabela).getByText("Recebimento")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("regra por item mostra a prévia certa e grava com idempotência", async () => {
    mocks.create.mockResolvedValue(rule({ id: "r3", scope: "item", itemId: ARROZ.id, percentBp: 500 }));
    const user = userEvent.setup();
    renderWithClient(<CommissionRulesPanel canEdit />);
    await user.click(await screen.findByRole("button", { name: "Nova regra" }));
    const painel = await screen.findByRole("dialog", { name: "Nova regra de comissão" });
    await user.selectOptions(within(painel).getByLabelText("Vale para"), "item");
    await preencher(user, within(painel).getByLabelText("Buscar item"), "arroz");
    await user.click(await within(painel).findByRole("button", { name: "Escolher Arroz 5 kg" }));
    await preencher(user, within(painel).getByLabelText("Comissão (%)"), "5");
    expect(within(painel).getByText("Numa venda de R$ 1.000,00 deste item, a comissão seria R$ 50,00.")).toBeInTheDocument();
    await expectNoAxeViolations(painel);
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    const [body, key] = mocks.create.mock.calls[0];
    expect(body).toEqual({ salespersonId: null, scope: "item", itemId: ARROZ.id, percentBp: 500, base: "faturamento", active: true });
    expect(key).toMatch(/^regra-comissao_/u);
    expect(mocks.toast.success).toHaveBeenCalledWith("Regra de comissão salva.");
  });

  it("percentual acima de 100 % e regra de item sem item são barrados na tela", async () => {
    const user = userEvent.setup();
    renderWithClient(<CommissionRulesPanel canEdit />);
    await user.click(await screen.findByRole("button", { name: "Nova regra" }));
    const painel = await screen.findByRole("dialog", { name: "Nova regra de comissão" });
    await user.selectOptions(within(painel).getByLabelText("Vale para"), "item");
    await preencher(user, within(painel).getByLabelText("Comissão (%)"), "150");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(await within(painel).findByText("Use de 0 % a 100 %.")).toBeInTheDocument();
    expect(within(painel).getByText("Escolha o item da regra.")).toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("regra que sumiu (404, inclusive de outro vendedor) avisa e recarrega a lista", async () => {
    mocks.remove.mockRejectedValue(new ApiError({ code: "not_found", httpStatus: 404, message: "Regra de comissão não encontrada. Atualize a lista e tente de novo.", details: { serverCode: "COMMISSION_RULE_NOT_FOUND" } }));
    const user = userEvent.setup();
    renderWithClient(<CommissionRulesPanel canEdit />);
    const tabela = await screen.findByRole("table", { name: "Regras de comissão" });
    await user.click(within(tabela).getAllByRole("button", { name: /Excluir regra/u })[0]);
    await user.click(await screen.findByRole("button", { name: "Excluir" }));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Regra de comissão não encontrada. Atualize a lista e tente de novo."));
    await waitFor(() => expect(mocks.rules).toHaveBeenCalledTimes(2));
  });

  it("sem permissão de editar: só leitura, sem botões de gravar", async () => {
    renderWithClient(<CommissionRulesPanel canEdit={false} />);
    await screen.findByRole("table", { name: "Regras de comissão" });
    expect(screen.queryByRole("button", { name: "Nova regra" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Excluir regra/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Editar regra/u })).not.toBeInTheDocument();
  });

  it("vazio e erro têm estado próprio com ação", async () => {
    mocks.rules.mockResolvedValueOnce([]);
    renderWithClient(<CommissionRulesPanel canEdit />);
    expect(await screen.findByText("Nenhuma regra de comissão")).toBeInTheDocument();
  });

  it("erro ao carregar mostra tentar de novo", async () => {
    mocks.rules.mockRejectedValue(new ApiError({ code: "server", httpStatus: 500, message: "x" }));
    const user = userEvent.setup();
    renderWithClient(<CommissionRulesPanel canEdit />);
    await user.click(await screen.findByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(mocks.rules).toHaveBeenCalledTimes(2));
  });
});
