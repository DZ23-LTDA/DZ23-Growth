import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import type { CatalogItem } from "./api";
import { CatalogItemForm } from "./CatalogItemForm";
import { renderWithClient } from "./test-utils";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  search: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  createCatalogItem: mocks.create,
  updateCatalogItem: mocks.update,
  searchFiscalCodes: mocks.search,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const SAVED: CatalogItem = {
  id: "11111111-1111-4111-8111-111111111111", type: "produto", format: "simples", name: "Arroz 5 kg", sku: "ARZ-5", unit: "UN",
  salePriceCents: 2990, fiscal: {}, variants: [], kit: null, active: true, ownerId: "u", isDemo: false, createdAt: "", updatedAt: "",
};

function renderNew(onOpenChange = vi.fn()) {
  return renderWithClient(
    <CatalogItemForm open onOpenChange={onOpenChange} target={{ kind: "new", type: "produto" }} categories={[{ id: "c1", name: "Mercearia" }]} />,
  );
}

beforeEach(() => {
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.search.mockReset();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  window.localStorage.clear();
});

describe("CatalogItemForm (F2-G2)", () => {
  it("sem NCM mostra o aviso, não bloqueia e envia em centavos com chave de idempotência", async () => {
    mocks.create.mockResolvedValue({ item: SAVED, warnings: [{ code: "NCM_MISSING", severity: "warning", field: "fiscal.ncm", message: "Sem NCM: a nota fiscal vai pedir." }] });
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    renderNew(onOpenChange);
    const painel = screen.getByRole("dialog", { name: "Novo produto" });
    await preencher(user, within(painel).getByLabelText(/^Nome/u), "Arroz 5 kg");
    await preencher(user, within(painel).getByLabelText(/^Código \(SKU\)/u), "ARZ-5");
    await preencher(user, within(painel).getByLabelText(/^Preço de venda/u), "29,90");
    await user.selectOptions(within(painel).getByLabelText("Categoria"), "c1");
    expect(within(painel).getByText("Sem NCM: a nota fiscal vai pedir.")).toBeInTheDocument();
    await expectNoAxeViolations(painel);

    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    const [body, key] = mocks.create.mock.calls[0]!;
    expect(body).toMatchObject({ type: "produto", name: "Arroz 5 kg", sku: "ARZ-5", salePriceCents: 2990, categoryId: "c1" });
    expect(key).toMatch(/^catalogo_/u);
    expect(mocks.toast.success).toHaveBeenCalledWith("Produto salvo.", expect.objectContaining({ description: "Sem NCM: a nota fiscal vai pedir." }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("FISCAL_WARNINGS_UNAVAILABLE não é erro: o item foi salvo e a tela avisa", async () => {
    mocks.create.mockResolvedValue({ item: SAVED, warnings: [{ code: "FISCAL_WARNINGS_UNAVAILABLE", severity: "warning", message: "Item salvo. Não deu para conferir agora os códigos fiscais." }] });
    const user = userEvent.setup();
    renderNew();
    const painel = screen.getByRole("dialog", { name: "Novo produto" });
    await preencher(user, within(painel).getByLabelText(/^Nome/u), "Arroz");
    await preencher(user, within(painel).getByLabelText(/^Código \(SKU\)/u), "ARZ");
    await preencher(user, within(painel).getByLabelText(/^Preço de venda/u), "10");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.toast.success).toHaveBeenCalledWith("Produto salvo.", expect.objectContaining({ description: expect.stringMatching(/Não deu para conferir/u) }));
  });

  it("campos obrigatórios vazios não chamam a API e apontam o campo", async () => {
    const user = userEvent.setup();
    renderNew();
    const painel = screen.getByRole("dialog", { name: "Novo produto" });
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(mocks.create).not.toHaveBeenCalled();
    expect(within(painel).getByLabelText(/^Nome/u)).toHaveAttribute("aria-invalid", "true");
    expect(within(painel).getByText("Informe o nome do item.")).toBeInTheDocument();
  });

  it("422 e SKU repetido da API aparecem no campo certo", async () => {
    mocks.create.mockRejectedValueOnce(new ApiError({
      code: "conflict", httpStatus: 409, message: "Este código (SKU) já está em uso nesta empresa. Use outro código.",
      details: { serverCode: "SKU_DUPLICATE", field: "sku" },
    }));
    const user = userEvent.setup();
    renderNew();
    const painel = screen.getByRole("dialog", { name: "Novo produto" });
    await preencher(user, within(painel).getByLabelText(/^Nome/u), "Arroz");
    await preencher(user, within(painel).getByLabelText(/^Código \(SKU\)/u), "ARZ");
    await preencher(user, within(painel).getByLabelText(/^Preço de venda/u), "10");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(await within(painel).findAllByText(/já está em uso/u)).not.toHaveLength(0);
    expect(within(painel).getByLabelText(/^Código \(SKU\)/u)).toHaveAttribute("aria-invalid", "true");
  });

  it("'Salvar e criar outro' grava e limpa o formulário para o próximo", async () => {
    mocks.create.mockResolvedValue({ item: SAVED, warnings: [] });
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    renderNew(onOpenChange);
    const painel = screen.getByRole("dialog", { name: "Novo produto" });
    await preencher(user, within(painel).getByLabelText(/^Nome/u), "Arroz");
    await preencher(user, within(painel).getByLabelText(/^Código \(SKU\)/u), "ARZ");
    await preencher(user, within(painel).getByLabelText(/^Preço de venda/u), "10");
    await user.click(within(painel).getByRole("button", { name: "Salvar e criar outro" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(screen.getByRole("dialog", { name: "Novo produto" })).getByLabelText(/^Nome/u)).toHaveValue(""));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("serviço mostra código de serviço e NBS, não NCM", async () => {
    const user = userEvent.setup();
    renderNew();
    const painel = screen.getByRole("dialog", { name: "Novo produto" });
    await user.click(within(painel).getByRole("radio", { name: "Serviço" }));
    expect(screen.getByRole("dialog", { name: "Novo serviço" })).toBeInTheDocument();
    expect(within(painel).queryByLabelText("NCM")).not.toBeInTheDocument();
    expect(within(painel).getByLabelText(/Código do serviço \(LC 116\)/u)).toBeInTheDocument();
    expect(within(painel).getByLabelText("NBS")).toBeInTheDocument();
  });

  it("F2-FIX15: tirar variação já usada mostra o aviso na lista de variações e mantém o painel aberto", async () => {
    const message = "Esta variação já foi usada (venda, orçamento, contrato, PDV, compra, tabela de preço, kit ou estoque). Inative a variação em vez de excluir.";
    mocks.update.mockRejectedValueOnce(new ApiError({ code: "conflict", httpStatus: 409, message, details: { serverCode: "VARIANT_IN_USE" } }));
    const shirt: CatalogItem = {
      ...SAVED, name: "Camiseta", sku: "CAM", format: "com_variacao",
      variants: [{ id: "22222222-2222-4222-8222-222222222222", attributes: { Tamanho: "P" }, sku: "CAM-P", active: true }],
    };
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    renderWithClient(<CatalogItemForm open onOpenChange={onOpenChange} target={{ kind: "edit", item: shirt }} categories={[]} />);
    const painel = screen.getByRole("dialog", { name: "Editar Camiseta" });
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    const variacoes = within(painel).getByRole("heading", { name: "Variações" }).closest("section")!;
    expect(await within(variacoes as HTMLElement).findByText(message)).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("edição envia PATCH sem o tipo", async () => {
    mocks.update.mockResolvedValue({ item: { ...SAVED, name: "Arroz tipo 1" }, warnings: [] });
    const user = userEvent.setup();
    renderWithClient(<CatalogItemForm open onOpenChange={vi.fn()} target={{ kind: "edit", item: SAVED }} categories={[]} />);
    const painel = screen.getByRole("dialog", { name: "Editar Arroz 5 kg" });
    await preencher(user, within(painel).getByLabelText(/^Nome/u), "Arroz tipo 1");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    const [id, patch] = mocks.update.mock.calls[0]!;
    expect(id).toBe(SAVED.id);
    expect(patch).toMatchObject({ name: "Arroz tipo 1", salePriceCents: 2990, categoryId: "" });
    expect(patch).not.toHaveProperty("type");
  });
});
