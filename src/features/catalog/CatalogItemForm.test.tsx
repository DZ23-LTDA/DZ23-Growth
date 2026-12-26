import { QueryClientProvider } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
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
  get: vi.fn(),
  search: vi.fn(),
  priceMode: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  createCatalogItem: mocks.create,
  updateCatalogItem: mocks.update,
  getCatalogItem: mocks.get,
  searchFiscalCodes: mocks.search,
  getPriceTaxMode: mocks.priceMode,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const SAVED: CatalogItem = {
  id: "11111111-1111-4111-8111-111111111111", type: "produto", format: "simples", name: "Arroz 5 kg", sku: "ARZ-5", unit: "UN",
  salePriceCents: 2990, fiscal: {}, variants: [], kit: null, active: true, ownerId: "u", isDemo: false, createdAt: "", updatedAt: "", version: "v1",
};

function renderNew(onOpenChange = vi.fn()) {
  return renderWithClient(
    <CatalogItemForm open onOpenChange={onOpenChange} target={{ kind: "new", type: "produto" }} categories={[{ id: "c1", name: "Mercearia" }]} />,
  );
}

beforeEach(() => {
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.get.mockReset();
  mocks.search.mockReset();
  mocks.priceMode.mockReset().mockResolvedValue("inclui");
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  window.localStorage.clear();
});

describe("CatalogItemForm (F2-G2)", () => {
  it("preço cadastrado sem CBS e IBS: o campo diz isso; no padrão, nada muda (R27)", async () => {
    const { unmount } = renderNew();
    await waitFor(() => expect(mocks.priceMode).toHaveBeenCalled());
    expect(screen.getByLabelText("Preço de venda *")).toBeInTheDocument();
    unmount();
    mocks.priceMode.mockResolvedValue("sem");
    renderNew();
    expect(await screen.findByLabelText("Preço de venda (sem CBS e IBS) *")).toBeInTheDocument();
  });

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
    // FIX-REV-E: só o que mudou, com a versão lida. O preço de quando a tela abriu não volta.
    expect(patch).toEqual({ name: "Arroz tipo 1", version: "v1" });
  });

  describe("tela velha (FIX-REV-E): o 409 não perde o que a pessoa digitou", () => {
    const CHANGED = "Este item mudou depois que você abriu a tela. Quem mudou: outra pessoa da empresa. Nada foi gravado.";
    const conflict = () => new ApiError({ code: "conflict", httpStatus: 409, message: CHANGED, details: { serverCode: "CATALOG_ITEM_CHANGED" } });
    const REAJUSTADO: CatalogItem = { ...SAVED, salePriceCents: 3289, version: "v2" };

    async function editPrice(user: ReturnType<typeof userEvent.setup>) {
      const painel = screen.getByRole("dialog", { name: "Editar Arroz 5 kg" });
      await preencher(user, within(painel).getByLabelText(/^Preço de venda/u), "31,00");
      await user.click(within(painel).getByRole("button", { name: "Salvar" }));
      return painel;
    }

    it("mostra Agora ao lado de Você digitou; salvar de novo é decisão da pessoa e vai com a versão nova", async () => {
      mocks.update.mockRejectedValueOnce(conflict()).mockResolvedValueOnce({ item: { ...REAJUSTADO, salePriceCents: 3100 }, warnings: [] });
      mocks.get.mockResolvedValue({ item: REAJUSTADO, warnings: [] });
      const onOpenChange = vi.fn();
      const user = userEvent.setup();
      renderWithClient(<CatalogItemForm open onOpenChange={onOpenChange} target={{ kind: "edit", item: SAVED }} categories={[]} />);
      const painel = await editPrice(user);
      const aviso = await within(painel).findByRole("alert");
      expect(aviso).toHaveTextContent(CHANGED);
      expect(within(aviso).getByRole("list", { name: "O que está diferente" })).toHaveTextContent(/Agora: R\$\s32,89\. Você digitou: R\$\s31,00\./u);
      expect(aviso).toHaveFocus();
      expect(within(painel).getByLabelText(/^Preço de venda/u)).toHaveValue("31,00");
      expect(mocks.update).toHaveBeenCalledTimes(1);
      expect(mocks.toast.error).not.toHaveBeenCalled();
      await expectNoAxeViolations(painel);

      await user.click(within(aviso).getByRole("button", { name: "Salvar com o que eu digitei" }));
      await waitFor(() => expect(mocks.update).toHaveBeenLastCalledWith(SAVED.id, { salePriceCents: 3100, version: "v2" }));
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    });

    it("Ficar com o atual recomeça do item de agora, sem gravar", async () => {
      mocks.update.mockRejectedValueOnce(conflict());
      mocks.get.mockResolvedValue({ item: REAJUSTADO, warnings: [] });
      const user = userEvent.setup();
      renderWithClient(<CatalogItemForm open onOpenChange={vi.fn()} target={{ kind: "edit", item: SAVED }} categories={[]} />);
      const painel = await editPrice(user);
      await user.click(await within(painel).findByRole("button", { name: "Ficar com o atual" }));
      await waitFor(() => expect(within(screen.getByRole("dialog")).getByLabelText(/^Preço de venda/u)).toHaveValue("32,89"));
      expect(mocks.update).toHaveBeenCalledTimes(1);
    });

    it("se a lista se atualiza por trás, vai a versão de quando a pessoa abriu (o servidor recusa) e o digitado fica", async () => {
      mocks.update.mockResolvedValue({ item: SAVED, warnings: [] });
      const user = userEvent.setup();
      const { client, rerender } = renderWithClient(<CatalogItemForm open onOpenChange={vi.fn()} target={{ kind: "edit", item: SAVED }} categories={[]} />);
      const painel = screen.getByRole("dialog");
      await preencher(user, within(painel).getByLabelText(/^Preço de venda/u), "31,00");
      rerender(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/"]}><CatalogItemForm open onOpenChange={vi.fn()} target={{ kind: "edit", item: REAJUSTADO }} categories={[]} /></MemoryRouter></QueryClientProvider>);
      expect(within(screen.getByRole("dialog")).getByLabelText(/^Preço de venda/u)).toHaveValue("31,00");
      await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(SAVED.id, { salePriceCents: 3100, version: "v1" }));
    });

    it("sem conseguir reler, mantém o digitado e a versão antiga (nunca grava às cegas)", async () => {
      mocks.update.mockRejectedValue(conflict());
      mocks.get.mockRejectedValue(new Error("rede"));
      const user = userEvent.setup();
      renderWithClient(<CatalogItemForm open onOpenChange={vi.fn()} target={{ kind: "edit", item: SAVED }} categories={[]} />);
      const painel = await editPrice(user);
      expect(await within(painel).findByText(/Não foi possível carregar os valores atuais agora/u)).toBeInTheDocument();
      await user.click(within(painel).getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));
      expect(mocks.update).toHaveBeenLastCalledWith(SAVED.id, { salePriceCents: 3100, version: "v1" });
    });
  });
});
