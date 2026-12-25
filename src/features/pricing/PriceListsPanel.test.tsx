import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import type { PriceListSummary } from "./api";
import { PriceListsPanel } from "./PriceListsPanel";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  replace: vi.fn(),
  remove: vi.fn(),
  items: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  listPriceLists: mocks.list,
  getPriceList: mocks.get,
  createPriceList: mocks.create,
  updatePriceList: mocks.update,
  replacePriceListItems: mocks.replace,
  deletePriceList: mocks.remove,
}));
vi.mock("@/features/catalog/api", async (original) => ({
  ...(await original<typeof import("@/features/catalog/api")>()),
  listCatalogItems: mocks.items,
}));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => fakeAccess() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const ARROZ = { id: "11111111-1111-4111-8111-111111111111", type: "produto", format: "simples", name: "Arroz 5 kg", sku: "ARZ", unit: "UN", salePriceCents: 2990, fiscal: {}, variants: [], kit: null, active: true, ownerId: "u", isDemo: false, createdAt: "", updatedAt: "" };

function summary(over: Partial<PriceListSummary>): PriceListSummary {
  return { id: "l1", name: "Atacado", kind: "percentual", adjustmentBp: -1000, appliesTo: "todos", active: true, itemCount: 0, createdAt: "", updatedAt: "", version: "v1", ...over };
}

beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue([
    summary({}),
    summary({ id: "l2", name: "Revenda", kind: "fixa", adjustmentBp: undefined, appliesTo: "produtos", itemCount: 12, validFrom: "2026-12-01", validTo: "2026-12-31", active: false }),
  ]);
  mocks.get.mockReset();
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.replace.mockReset();
  mocks.remove.mockReset();
  mocks.items.mockReset().mockResolvedValue({ items: [ARROZ], total: 1, page: 1, pageSize: 200 });
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  setViewport(1280);
});

afterEach(() => restoreViewport());

describe("PriceListsPanel (F2-G4)", () => {
  it("lista as tabelas com tipo, ajuste, itens, validade e situação", async () => {
    const { container } = renderWithClient(<PriceListsPanel canEdit />);
    const tabela = await screen.findByRole("table", { name: "Tabelas de preço" });
    expect(within(tabela).getByText("Atacado")).toBeInTheDocument();
    expect(within(tabela).getByText("Percentual: -10 %")).toBeInTheDocument();
    expect(within(tabela).getByText("Preço fixo · 12 itens")).toBeInTheDocument();
    expect(within(tabela).getByText("01/12/2026 a 31/12/2026")).toBeInTheDocument();
    expect(within(tabela).getByText("Inativa")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("cria tabela percentual com o ajuste em pontos-base", async () => {
    mocks.create.mockResolvedValue({ id: "l3", name: "Promo", kind: "percentual", adjustmentBp: 550, appliesTo: "todos", active: true, items: [] });
    const user = userEvent.setup();
    renderWithClient(<PriceListsPanel canEdit />);
    await user.click(await screen.findByRole("button", { name: "Nova tabela" }));
    const painel = await screen.findByRole("dialog", { name: "Nova tabela de preço" });
    await preencher(user, within(painel).getByLabelText("Nome"), "Promo");
    await preencher(user, within(painel).getByLabelText("Ajuste sobre o preço do item (%)"), "5,5");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    const [body, key] = mocks.create.mock.calls[0];
    expect(body).toEqual({ name: "Promo", kind: "percentual", adjustmentBp: 550, appliesTo: "todos", active: true });
    expect(key).toMatch(/^tabela-preco_/u);
  });

  it("tabela de preço fixo: busca o item, define o preço em reais e envia em centavos", async () => {
    mocks.create.mockResolvedValue({ id: "l3", name: "Balcão", kind: "fixa", appliesTo: "todos", active: true, items: [] });
    const user = userEvent.setup();
    renderWithClient(<PriceListsPanel canEdit />);
    await user.click(await screen.findByRole("button", { name: "Nova tabela" }));
    const painel = await screen.findByRole("dialog", { name: "Nova tabela de preço" });
    await preencher(user, within(painel).getByLabelText("Nome"), "Balcão");
    await user.selectOptions(within(painel).getByLabelText("Tipo"), "fixa");
    await preencher(user, within(painel).getByLabelText("Buscar item"), "arroz");
    await user.click(await within(painel).findByRole("button", { name: "Adicionar Arroz 5 kg" }));
    // Escolher o item limpa a busca, e a busca só volta ao início depois da espera de 250 ms dela.
    // Esperar isso aqui mantém essa atualização dentro do teste: sem isso, sob carga ela caía
    // durante o axe (que não roda em act) e gerava o aviso "not wrapped in act" no CatalogItemSearch.
    expect(await within(painel).findByText("Digite 2 letras ou mais do nome, SKU ou código de barras.")).toBeInTheDocument();
    await preencher(user, within(painel).getByLabelText("Preço de Arroz 5 kg"), "27,50");
    await expectNoAxeViolations(painel);
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    expect(mocks.create.mock.calls[0][0]).toEqual({ name: "Balcão", kind: "fixa", appliesTo: "todos", active: true, items: [{ itemId: ARROZ.id, priceCents: 2750 }] });
  });

  it("validade com fim antes do início e ajuste fora da faixa são barrados", async () => {
    const user = userEvent.setup();
    renderWithClient(<PriceListsPanel canEdit />);
    await user.click(await screen.findByRole("button", { name: "Nova tabela" }));
    const painel = await screen.findByRole("dialog", { name: "Nova tabela de preço" });
    await preencher(user, within(painel).getByLabelText("Nome"), "X");
    await preencher(user, within(painel).getByLabelText("Ajuste sobre o preço do item (%)"), "-100");
    await preencher(user, within(painel).getByLabelText("Válida de"), "2026-12-31");
    await preencher(user, within(painel).getByLabelText("Válida até"), "2026-12-01");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(await within(painel).findByText("Use de -99,99 % a 1.000 %.")).toBeInTheDocument();
    expect(within(painel).getByText("O fim da validade vem antes do início.")).toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("edita tabela fixa: carrega os itens, salva os dados e troca os itens em lote", async () => {
    mocks.get.mockResolvedValue({ id: "l2", name: "Revenda", kind: "fixa", appliesTo: "produtos", active: false, version: "v1", items: [{ itemId: ARROZ.id, priceCents: 2500 }] });
    mocks.replace.mockResolvedValue({ id: "l2" });
    const user = userEvent.setup();
    renderWithClient(<PriceListsPanel canEdit />);
    const tabela = await screen.findByRole("table", { name: "Tabelas de preço" });
    await user.click(within(tabela).getByRole("button", { name: "Editar Revenda" }));
    const painel = await screen.findByRole("dialog", { name: "Editar Revenda" });
    const preco = await within(painel).findByLabelText("Preço de Arroz 5 kg");
    expect(preco).toHaveValue("25,00");
    await preencher(user, preco, "26");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("l2", [{ itemId: ARROZ.id, priceCents: 2600 }], "v1"));
    // FIX-REV-E: os dados da tabela não mudaram, então não vão.
    expect(mocks.update).not.toHaveBeenCalled();
  });

  describe("tela velha (FIX-REV-E)", () => {
    const FEIJAO = "22222222-2222-4222-8222-222222222222";
    const OPENED = { id: "l2", name: "Revenda", kind: "fixa", appliesTo: "produtos", active: false, version: "v1", items: [{ itemId: ARROZ.id, priceCents: 2500 }, { itemId: FEIJAO, priceCents: 900 }] };
    const CURRENT = { ...OPENED, version: "v2", items: [{ itemId: ARROZ.id, priceCents: 2750 }, { itemId: FEIJAO, priceCents: 990 }] };
    const conflict = () => new ApiError({ code: "conflict", httpStatus: 409, message: "Esta tabela mudou depois que você abriu a tela. Nada foi gravado.", details: { serverCode: "PRICE_LIST_CHANGED" } });

    async function openAndType(user: ReturnType<typeof userEvent.setup>) {
      renderWithClient(<PriceListsPanel canEdit />);
      await user.click(within(await screen.findByRole("table", { name: "Tabelas de preço" })).getByRole("button", { name: "Editar Revenda" }));
      const painel = await screen.findByRole("dialog", { name: "Editar Revenda" });
      await preencher(user, await within(painel).findByLabelText("Preço de Arroz 5 kg"), "26");
      return painel;
    }

    it("409: mostra os dois preços, guarda o digitado e, ao confirmar, não apaga o preço que a outra pessoa pôs em outro item", async () => {
      mocks.get.mockResolvedValueOnce(OPENED).mockResolvedValue(CURRENT);
      mocks.replace.mockRejectedValueOnce(conflict()).mockResolvedValueOnce({ ...CURRENT, version: "v3" });
      mocks.items.mockResolvedValue({ items: [ARROZ, { ...ARROZ, id: FEIJAO, name: "Feijão 1 kg", sku: "FEI" }], total: 2, page: 1, pageSize: 200 });
      const user = userEvent.setup();
      const painel = await openAndType(user);
      await user.click(within(painel).getByRole("button", { name: "Salvar" }));
      const aviso = await within(painel).findByRole("alert");
      expect(aviso).toHaveTextContent("Esta tabela mudou depois que você abriu a tela.");
      const lista = within(aviso).getByRole("list", { name: "O que está diferente" });
      expect(within(lista).getAllByRole("listitem")).toHaveLength(1);
      expect(lista).toHaveTextContent(/Arroz 5 kg\. Agora: R\$\s27,50\. Você digitou: R\$\s26,00\./u);
      expect(within(painel).getByLabelText("Preço de Arroz 5 kg")).toHaveValue("26");
      // J2: o item que só a outra pessoa mudou é nomeado, com o valor de agora, e o campo dele deixa de mostrar o antigo.
      const daOutra = within(within(aviso).getByRole("list", { name: "O que a outra pessoa mudou" })).getAllByRole("listitem");
      expect(daOutra).toHaveLength(1);
      expect(daOutra[0]).toHaveTextContent(/Feijão 1 kg\. Agora: R\$\s9,90\. Quando você abriu: R\$\s9,00\./u);
      expect(within(painel).getByLabelText("Preço de Feijão 1 kg")).toHaveValue("9,90");
      await expectNoAxeViolations(painel);
      await user.click(within(aviso).getByRole("button", { name: "Salvar com o que eu digitei" }));
      await waitFor(() => expect(mocks.replace).toHaveBeenLastCalledWith("l2", [{ itemId: ARROZ.id, priceCents: 2600 }, { itemId: FEIJAO, priceCents: 990 }], "v2"));
    });

    it("Ficar com o atual recomeça da tabela de agora, sem gravar", async () => {
      mocks.get.mockResolvedValueOnce(OPENED).mockResolvedValue(CURRENT);
      mocks.replace.mockRejectedValueOnce(conflict());
      const user = userEvent.setup();
      const painel = await openAndType(user);
      await user.click(within(painel).getByRole("button", { name: "Salvar" }));
      await user.click(await within(painel).findByRole("button", { name: "Ficar com o atual" }));
      await waitFor(() => expect(within(screen.getByRole("dialog")).getByLabelText("Preço de Arroz 5 kg")).toHaveValue("27,50"));
      expect(mocks.replace).toHaveBeenCalledTimes(1);
    });

    it("mudou nome e preço: o segundo pedido usa a versão que o primeiro devolveu; se ele falha, salvar de novo parte dela", async () => {
      mocks.get.mockResolvedValue(OPENED);
      mocks.update.mockResolvedValueOnce({ ...OPENED, name: "Revenda B", version: "v2" }).mockResolvedValueOnce({ ...OPENED, name: "Revenda B", version: "v3" });
      mocks.replace.mockRejectedValueOnce(new ApiError({ code: "network", message: "Sem conexão." })).mockResolvedValueOnce({ ...OPENED, version: "v4" });
      const user = userEvent.setup();
      const painel = await openAndType(user);
      await preencher(user, within(painel).getByLabelText("Nome"), "Revenda B");
      await user.click(within(painel).getByRole("button", { name: "Salvar" }));
      expect(await within(painel).findByRole("alert")).toHaveTextContent("Sem conexão com o servidor.");
      expect(mocks.update).toHaveBeenLastCalledWith("l2", { name: "Revenda B", version: "v1" });
      expect(mocks.replace.mock.calls[0]![2]).toBe("v2");
      await user.click(within(painel).getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(mocks.replace).toHaveBeenCalledTimes(2));
      expect(mocks.update).toHaveBeenLastCalledWith("l2", { name: "Revenda B", version: "v2" });
      expect(mocks.replace.mock.calls[1]![2]).toBe("v3");
    });
  });

  it("nome repetido (409) aparece no campo Nome", async () => {
    mocks.create.mockRejectedValue(new ApiError({ code: "conflict", httpStatus: 409, message: "Já existe uma tabela de preço com esse nome. Escolha outro nome.", details: { serverCode: "PRICE_LIST_NAME_DUPLICATE" } }));
    const user = userEvent.setup();
    renderWithClient(<PriceListsPanel canEdit />);
    await user.click(await screen.findByRole("button", { name: "Nova tabela" }));
    const painel = await screen.findByRole("dialog", { name: "Nova tabela de preço" });
    await preencher(user, within(painel).getByLabelText("Nome"), "Atacado");
    await preencher(user, within(painel).getByLabelText("Ajuste sobre o preço do item (%)"), "1");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(await within(painel).findByText("Já existe uma tabela de preço com esse nome. Escolha outro nome.")).toBeInTheDocument();
    expect(within(painel).getByLabelText("Nome")).toHaveAttribute("aria-invalid", "true");
  });

  it("sem permissão de editar: só leitura", async () => {
    renderWithClient(<PriceListsPanel canEdit={false} />);
    const tabela = await screen.findByRole("table", { name: "Tabelas de preço" });
    expect(screen.queryByRole("button", { name: "Nova tabela" })).not.toBeInTheDocument();
    expect(within(tabela).queryByRole("button", { name: /Editar/u })).not.toBeInTheDocument();
  });

  it("vazio convida a criar a primeira tabela", async () => {
    mocks.list.mockResolvedValue([]);
    renderWithClient(<PriceListsPanel canEdit />);
    expect(await screen.findByText("Nenhuma tabela de preço")).toBeInTheDocument();
  });
});
