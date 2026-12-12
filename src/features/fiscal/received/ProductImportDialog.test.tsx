import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { ProductImportDialog, type ProductImportDialogProps } from "./ProductImportDialog";
import { NOTE_1, PRODUCT_EXISTING, PRODUCT_HASH, PRODUCT_IMPORT_ID, makeReceived, newReceivedFake, receivedRoutes, type FakeReceived } from "./received-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: FakeReceived;

function renderDialog(extra: Partial<ProductImportDialogProps> = {}) {
  const props: ProductImportDialogProps = { open: true, onOpenChange: vi.fn(), note: fake.notes[0]!, ...extra };
  return { ...renderFiscal(<ProductImportDialog {...props} />, "/dashboard/fiscal?aba=recebidas"), props };
}

const importCalls = () => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith("/product-import"));
const previewCalls = () => mockedApi.get.mock.calls.filter((call) => String(call[0]).endsWith("/product-import"));
const confirmButton = () => screen.findByRole("button", { name: "Importar produtos" });

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  fake = newReceivedFake({ notes: [makeReceived({ id: NOTE_1 })] });
  routeApi(mockedApi, receivedRoutes(fake));
});

describe("ProductImportDialog — importar produtos da nota recebida (F4-I4)", () => {
  it("mostra os itens do XML como o servidor leu, com o custo da nota e a sugestão de vínculo ou de produto novo", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Importar produtos da nota" });
    const list = await within(dialog).findByRole("list", { name: "Itens da nota" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first).toHaveTextContent("1. Farinha de trigo 1 kg");
    expect(first).toHaveTextContent("Código do fornecedor FAR-10");
    expect(first).toHaveTextContent("código de barras 7891000100103");
    expect(first).toHaveTextContent("20 UN · custo da nota R$ 4,89 cada");
    expect(within(first!).getByLabelText("O que fazer com o item 1")).toHaveValue("vincular");
    expect(within(first!).getByRole("option", { name: "Vincular a Farinha de trigo tipo 1 (FAR-001)" })).toBeInTheDocument();
    expect(first).toHaveTextContent("Produto encontrado pelo código de barras.");
    expect(second).toHaveTextContent("2. Açúcar refinado 5 kg");
    expect(second).toHaveTextContent("4.5 PCT · custo da nota R$ 21,50 cada");
    expect(second).toHaveTextContent("Produto novo: será criado no catálogo.");
    expect(within(second!).queryByLabelText("O que fazer com o item 2")).toBeNull();
  });

  it("diz o que o servidor faz: vincular não muda custo nem estoque e produto novo nasce com preço de venda igual ao custo", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Importar produtos da nota" });
    const note = await within(dialog).findByRole("note");
    expect(note).toHaveTextContent("Vincular a um produto que já existe não muda o custo nem o estoque dele.");
    expect(note).toHaveTextContent("Produto novo nasce com preço de venda igual ao custo da nota.");
    expect(note).toHaveTextContent("Ajuste o preço depois, no cadastro do produto.");
  });

  it("confirma com o previewHash da prévia e a chave; sem trocar nada, as escolhas ficam por conta da sugestão do servidor", async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.click(await confirmButton());
    await waitFor(() => expect(importCalls()).toHaveLength(1));
    const body = importCalls()[0]![1] as { previewHash: string; idempotencyKey: string; items?: unknown };
    expect(body.previewHash).toBe(PRODUCT_HASH);
    expect(body.items).toBeUndefined();
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    const result = await screen.findByText("Produtos importados: 1 criado e 1 vinculado.");
    expect(result).toBeInTheDocument();
    const done = screen.getByRole("list", { name: "Produtos da nota" });
    expect(done).toHaveTextContent("Item 1: Farinha de trigo tipo 1 (FAR-001) — vinculado");
    expect(done).toHaveTextContent("Item 2: Açúcar refinado 5 kg (ACU-05) — criado");
    expect(screen.getByRole("link", { name: "Ver os produtos" })).toHaveAttribute("href", "/dashboard/produtos");
    expect(screen.queryByRole("button", { name: "Importar produtos" })).toBeNull();
  });

  it("trocar 'vincular' por 'criar produto novo' manda as escolhas de todos os itens, com o produto só nos vinculados", async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.selectOptions(await screen.findByLabelText("O que fazer com o item 1"), "criar");
    await user.click(await confirmButton());
    await waitFor(() => expect(importCalls()).toHaveLength(1));
    expect((importCalls()[0]![1] as { items: unknown }).items).toEqual([
      { itemNumber: 1, action: "criar" },
      { itemNumber: 2, action: "criar" },
    ]);
    expect(await screen.findByText("Produtos importados: 2 criados e 0 vinculados.")).toBeInTheDocument();
  });

  it("voltar a escolher a sugestão não manda as escolhas (o servidor segue a própria sugestão)", async () => {
    const user = userEvent.setup();
    renderDialog();
    const select = await screen.findByLabelText("O que fazer com o item 1");
    await user.selectOptions(select, "criar");
    await user.selectOptions(select, "vincular");
    await user.click(await confirmButton());
    await waitFor(() => expect(importCalls()).toHaveLength(1));
    expect((importCalls()[0]![1] as { items?: unknown }).items).toBeUndefined();
    expect(PRODUCT_EXISTING).toBeTruthy();
  });

  it("prévia vencida (409): mostra a mensagem do servidor, trava o botão e 'Ver a prévia de novo' refaz a prévia", async () => {
    const user = userEvent.setup();
    renderDialog();
    await screen.findByLabelText("O que fazer com o item 1");
    fake.productHash = "c".repeat(64);
    await user.click(await confirmButton());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("A prévia mudou");
    expect(screen.getByRole("button", { name: "Importar produtos" })).toBeDisabled();
    await user.click(within(alert).getByRole("button", { name: "Ver a prévia de novo" }));
    await waitFor(() => expect(previewCalls()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await user.click(await confirmButton());
    await waitFor(() => expect(importCalls()).toHaveLength(2));
    expect((importCalls()[1]![1] as { previewHash: string }).previewHash).toBe("c".repeat(64));
    expect(await screen.findByText(/Produtos importados/u)).toBeInTheDocument();
  });

  it("nota já importada (a prévia já traz o productImportId): avisa, leva aos produtos e não oferece importar de novo", async () => {
    fake.notes = [makeReceived({ id: NOTE_1, productImportId: PRODUCT_IMPORT_ID })];
    renderDialog({ note: fake.notes[0]! });
    expect(await screen.findByText(/Os produtos desta nota já foram importados/u)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ver os produtos" })).toHaveAttribute("href", "/dashboard/produtos");
    expect(screen.queryByRole("button", { name: "Importar produtos" })).toBeNull();
  });

  it("outra pessoa importou ao mesmo tempo (409): mostra a mensagem do servidor", async () => {
    const user = userEvent.setup();
    renderDialog();
    await screen.findByLabelText("O que fazer com o item 1");
    fake.forced.set(`POST /api/fiscal/v2/received/${NOTE_1}/product-import`, () => {
      throw apiError(409, "FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED", "Os produtos desta nota já foram importados nesta empresa.", { productImportId: PRODUCT_IMPORT_ID });
    });
    await user.click(await confirmButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Os produtos desta nota já foram importados nesta empresa.");
    expect(screen.getByRole("button", { name: "Importar produtos" })).toBeEnabled();
  });

  it("erro ao ler a prévia (sem XML guardado): mensagem do servidor e 'Tentar de novo'", async () => {
    const user = userEvent.setup();
    let fail = true;
    fake.forced.set(`GET /api/fiscal/v2/received/${NOTE_1}/product-import`, () => {
      if (fail) throw apiError(409, "FISCAL_RECEIVED_XML_UNAVAILABLE", "O XML completo desta nota ainda não foi guardado (ou não traz itens). Manifeste a ciência e aguarde a próxima captura.");
      return { success: true, data: { preview: { receivedId: NOTE_1, accessKey: "x", productImportId: null, items: fake.productItems, previewHash: PRODUCT_HASH } } };
    });
    renderDialog();
    expect(await screen.findByRole("alert")).toHaveTextContent("O XML completo desta nota ainda não foi guardado");
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("list", { name: "Itens da nota" })).toBeInTheDocument();
  });

  it("sem itens no XML: diz isso e não deixa importar", async () => {
    fake.productItems = [];
    renderDialog();
    expect(await screen.findByText("O XML guardado da nota não traz itens para importar.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Importar produtos" })).toBeDisabled();
  });

  it("resposta incerta (rede/5xx): avisa que tentar de novo é seguro e repete com a MESMA chave", async () => {
    const user = userEvent.setup();
    renderDialog();
    await screen.findByLabelText("O que fazer com o item 1");
    let fail = true;
    const base = receivedRoutes(fake);
    routeApi(mockedApi, { ...base, post: (path, body) => { if (fail) throw apiError(503, "INTERNAL", "O servidor não respondeu."); return base.post!(path, body); } });
    await user.click(await confirmButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Tentar de novo é seguro: a chave é a mesma.");
    fail = false;
    await user.click(await confirmButton());
    await waitFor(() => expect(importCalls()).toHaveLength(2));
    expect((importCalls()[1]![1] as { idempotencyKey: string }).idempotencyKey).toBe((importCalls()[0]![1] as { idempotencyKey: string }).idempotencyKey);
  });

  it("FIX-O10 (g): o servidor falso repete a importação com a mesma chave devolvendo o mesmo resultado (replay), e outra chave é recusada", async () => {
    const routes = receivedRoutes(fake);
    const path = `/api/fiscal/v2/received/${NOTE_1}/product-import`;
    const first = await routes.post!(path, { previewHash: PRODUCT_HASH, idempotencyKey: "chave-1-importacao-aaaa" }) as { data: { replayed: boolean; productImportId: string; items: unknown[] } };
    expect(first.data.replayed).toBe(false);
    const again = await routes.post!(path, { previewHash: PRODUCT_HASH, idempotencyKey: "chave-1-importacao-aaaa" }) as { data: { replayed: boolean; productImportId: string; items: unknown[] } };
    expect(again.data.replayed).toBe(true);
    expect(again.data.productImportId).toBe(first.data.productImportId);
    expect(again.data.items).toEqual(first.data.items);
    expect(() => routes.post!(path, { previewHash: PRODUCT_HASH, idempotencyKey: "chave-2-importacao-bbbb" })).toThrowError(/já foram importados/u);
  });

  it("J1 (auditoria): o servidor falso recusa (409 FISCAL_IDEMPOTENCY_CONFLICT) a mesma chave vinda com outra prévia, e não perde o resultado guardado", async () => {
    const routes = receivedRoutes(fake);
    const path = `/api/fiscal/v2/received/${NOTE_1}/product-import`;
    const first = await routes.post!(path, { previewHash: PRODUCT_HASH, idempotencyKey: "chave-3-importacao-cccc" }) as { data: { replayed: boolean; productImportId: string } };
    expect(first.data.replayed).toBe(false);
    let conflict: unknown;
    try { await routes.post!(path, { previewHash: "outra-previa-diferente", idempotencyKey: "chave-3-importacao-cccc" }); } catch (error) { conflict = error; }
    expect(conflict).toMatchObject({ httpStatus: 409, details: { serverCode: "FISCAL_IDEMPOTENCY_CONFLICT" } });
    // FIX-O12: o servidor compara o pedido inteiro — a mesma chave e a mesma prévia com OUTROS itens também é conflito.
    let itemsConflict: unknown;
    try { await routes.post!(path, { previewHash: PRODUCT_HASH, idempotencyKey: "chave-3-importacao-cccc", items: [{ itemNumber: 1, action: "criar" }] }); } catch (error) { itemsConflict = error; }
    expect(itemsConflict).toMatchObject({ httpStatus: 409, details: { serverCode: "FISCAL_IDEMPOTENCY_CONFLICT" } });
    // A mesma chave com a prévia original continua devolvendo o resultado guardado.
    const again = await routes.post!(path, { previewHash: PRODUCT_HASH, idempotencyKey: "chave-3-importacao-cccc" }) as { data: { replayed: boolean; productImportId: string } };
    expect(again.data).toMatchObject({ replayed: true, productImportId: first.data.productImportId });
  });

  it("clique duplo manda uma requisição só", async () => {
    const user = userEvent.setup();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const base = receivedRoutes(fake);
    routeApi(mockedApi, { ...base, post: async (path, body) => { await gate; return base.post!(path, body); } });
    renderDialog();
    await screen.findByLabelText("O que fazer com o item 1");
    await user.dblClick(await confirmButton());
    release?.();
    await waitFor(() => expect(importCalls()).toHaveLength(1));
  });

  it("teclado: Tab chega ao seletor do item e ao botão de importar", async () => {
    const user = userEvent.setup();
    renderDialog();
    const select = await screen.findByLabelText("O que fazer com o item 1");
    select.focus();
    await user.keyboard("{ArrowDown}");
    await user.tab();
    expect(screen.getByRole("button", { name: "Voltar" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Importar produtos" })).toHaveFocus();
  });

  it("sem violações de acessibilidade, em 1280 e em 390 px", async () => {
    const view = renderDialog();
    await screen.findByLabelText("O que fazer com o item 1");
    await expectNoAxeViolations(view.container);
    await expectNoAxeViolations(document.body);
    setViewport(390);
    await expectNoAxeViolations(document.body);
  });
});
