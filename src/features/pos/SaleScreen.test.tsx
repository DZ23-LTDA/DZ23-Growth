import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";
import { markConnection } from "./connection-state";
import { connection } from "./offline/device";
import { OfflineBlockedError } from "./offline/offline-queue";

import { SaleScreen } from "./SaleScreen";
import { DEVICE, PRODUTO_PAO, SHIFT, TERMINAL, fakeApi, fakePosService, installPosFake, makeShift, networkError, newPosFake, renderPos, setNavigatorOnline, type FakePos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions }, service: null as null | ReturnType<typeof import("./test-utils").fakePosService> }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("@/services/pos.service", () => ({
  get posService() {
    return mocks.service!.posService;
  },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;

function renderSale() {
  return renderPos(<SaleScreen terminalId={TERMINAL} shift={makeShift()} />);
}

async function addPao(user: ReturnType<typeof userEvent.setup>, times = 1) {
  const reader = await screen.findByRole("textbox", { name: "Código de barras ou SKU" });
  for (let index = 0; index < times; index += 1) await user.type(reader, "PAO{Enter}");
}

describe("SaleScreen — venda rápida por teclado com a prévia do servidor (F5-D7)", () => {
  beforeEach(() => {
    server = newPosFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
    mocks.access.options = {};
    mocks.service = fakePosService();
    connection.reset();
    setViewport(1280);
  });

  afterEach(() => {
    connection.reset();
    setNavigatorOnline(true);
  });

  it("o total mostrado é o da prévia do servidor", async () => {
    const user = userEvent.setup();
    renderSale();
    await addPao(user, 2);
    // 2 × R$ 1,10 = R$ 2,20 numa conta do navegador; o servidor devolveu R$ 1,99 — é isto que aparece.
    const totals = await screen.findByRole("region", { name: "Totais da venda" });
    await waitFor(() => expect(within(totals).getByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" })).toBeInTheDocument());
    expect(within(totals).queryByText(/R\$\s*2,20/u)).toBeNull();
    const preview = server.last("POST", /\/api\/pos\/v2\/sales\/preview$/u);
    expect(preview?.arg).toMatchObject({ terminalId: TERMINAL, shiftId: SHIFT, items: [{ productId: PRODUTO_PAO, qtyMilli: 2000, unitPriceCents: 110, discountCents: 0 }] });
    const lines = screen.getByRole("list", { name: "Itens do carrinho" });
    expect(within(lines).getByText(/R\$\s*1,99/u)).toBeInTheDocument();
  });

  it("F4 abre o pagamento e Enter confirma", async () => {
    const user = userEvent.setup();
    renderSale();
    await addPao(user);
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await user.keyboard("{F4}");
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    expect(within(dialog).getByLabelText("Valor da forma 1")).toHaveValue("1,99");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(server.last("POST", /\/api\/pos\/v2\/sales$/u)).toBeTruthy());
    const body = server.last("POST", /\/api\/pos\/v2\/sales$/u)!.arg as Record<string, unknown>;
    expect(body).toMatchObject({
      deviceId: DEVICE, terminalId: TERMINAL, shiftId: SHIFT, changeCents: 0, discountCents: 0,
      payments: [{ method: "dinheiro", amountCents: 199 }],
      items: [{ productId: PRODUTO_PAO, qtyMilli: 1000, unitPriceCents: 110, discountCents: 0 }],
    });
    expect(String(body.clientSaleId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(await screen.findByRole("status", { name: "Venda concluída" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Itens do carrinho" })).toBeNull();
  });

  it("FIX-F6-FINAL: depois de vender, o comprovante abre pelo botão e por F9, sem tirar o caixa do leitor antes disso", async () => {
    const user = userEvent.setup();
    renderSale();
    await user.keyboard("{F9}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await addPao(user);
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await user.keyboard("{F4}");
    await screen.findByRole("dialog", { name: "Pagamento" });
    await user.keyboard("{Enter}");
    const done = await screen.findByRole("status", { name: "Venda concluída" });
    expect(screen.queryByRole("article", { name: "Comprovante da venda" })).toBeNull();
    await user.click(within(done).getByRole("button", { name: "Ver comprovante (F9)" }));
    expect(await screen.findByRole("article", { name: "Comprovante da venda" })).toBeInTheDocument();
    expect(server.last("GET", /\/receipt$/u)?.path).toBe(`/api/pos/v2/sales/${server.sales[0]!.id}/receipt`);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("article", { name: "Comprovante da venda" })).toBeNull());
    await user.keyboard("{F9}");
    expect(await screen.findByRole("article", { name: "Comprovante da venda" })).toBeInTheDocument();
  });

  it("R27 (P9): a prévia leva o cliente, e a recusa dele aparece antes do pagamento", async () => {
    const user = userEvent.setup();
    server.failures.push({ method: "POST", path: /\/api\/pos\/v2\/sales\/preview$/u, error: new ApiError({ httpStatus: 422, code: "validation", message: "O cliente é órgão público. SINTETICO", details: { serverCode: "POS_PUBLIC_BUYER", field: "clientId" } }) });
    renderPos(<SaleScreen terminalId={TERMINAL} shift={makeShift()} initialDetails={{ clientId: "c1c1c1c1-0000-4000-8000-000000000101", clientName: "Prefeitura SINTETICO" }} />);
    await addPao(user);
    expect(await screen.findByText(/O cliente é órgão público/u)).toBeInTheDocument();
    expect(server.last("POST", /\/api\/pos\/v2\/sales\/preview$/u)?.arg).toMatchObject({ clientId: "c1c1c1c1-0000-4000-8000-000000000101" });
    await user.keyboard("{F4}");
    expect(screen.queryByRole("dialog", { name: "Pagamento" })).toBeNull();
  });

  it("R27: a internet cai depois da recusa do cliente: o aparelho continua barrando; trocando o cliente, vende", async () => {
    const user = userEvent.setup();
    server.failures.push({ method: "POST", path: /\/api\/pos\/v2\/sales\/preview$/u, error: new ApiError({ httpStatus: 422, code: "validation", message: "O cliente é órgão público. SINTETICO", details: { serverCode: "POS_PUBLIC_BUYER", field: "clientId" } }) });
    renderPos(<SaleScreen terminalId={TERMINAL} shift={makeShift()} initialDetails={{ clientId: "c1c1c1c1-0000-4000-8000-000000000101", clientName: "Prefeitura SINTETICO" }} />);
    await addPao(user);
    expect(await screen.findByText(/O cliente é órgão público/u)).toBeInTheDocument();
    act(() => markConnection(true));
    expect(await screen.findByText(/R\$\s*1,10/u, { selector: "[data-testid='total-venda']" })).toBeInTheDocument();
    expect(screen.getByText(/O cliente é órgão público/u)).toBeInTheDocument();
    await user.keyboard("{F4}");
    expect(screen.queryByRole("dialog", { name: "Pagamento" })).toBeNull();
    await user.clear(screen.getByLabelText("Cliente da venda"));
    await user.keyboard("{Escape}{F4}");
    expect(await screen.findByRole("dialog", { name: "Pagamento" })).toBeInTheDocument();
  });

  it("F2 leva à busca, F8 tira o último item e Esc fecha o pagamento", async () => {
    const user = userEvent.setup();
    renderSale();
    await addPao(user);
    await screen.findByRole("list", { name: "Itens do carrinho" });
    await user.keyboard("{F2}");
    expect(screen.getByRole("textbox", { name: "Buscar produto por nome ou SKU" })).toHaveFocus();
    await user.keyboard("{F4}");
    await screen.findByRole("dialog", { name: "Pagamento" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Pagamento" })).toBeNull());
    await user.keyboard("{F8}");
    await waitFor(() => expect(screen.queryByRole("list", { name: "Itens do carrinho" })).toBeNull());
  });

  it("a mesma venda tentada de novo usa o mesmo clientSaleId (chave derivada, sem duplicar)", async () => {
    const user = userEvent.setup();
    server.failures.push({ method: "POST", path: /\/api\/pos\/v2\/sales$/u, error: networkError(), once: true });
    // Caiu a rede no envio e a venda offline está desligada (o aparelho ainda não confirmou): o carrinho fica e a mesma chave volta.
    mocks.service!.posService.offline.enqueue.mockRejectedValueOnce(new OfflineBlockedError("POS_OFFLINE_DISABLED", "Sem internet: a venda offline está desligada nesta empresa. A venda não foi gravada; o carrinho continua na tela."));
    renderSale();
    await addPao(user);
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await user.keyboard("{F4}");
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(server.all("POST", /\/api\/pos\/v2\/sales$/u)).toHaveLength(1));
    expect(await screen.findByText(/a venda offline está desligada nesta empresa/u)).toBeInTheDocument();
    expect(mocks.service!.posService.offline.enqueue.mock.calls[0]![0]).toMatchObject({ clientSaleId: (server.last("POST", /\/api\/pos\/v2\/sales$/u)!.arg as { clientSaleId: string }).clientSaleId });
    // O pagamento fechou (a venda não foi gravada) e o carrinho ficou; a rede voltou: F4 de novo e a MESMA chave vai ao servidor.
    expect(screen.getByRole("list", { name: "Itens do carrinho" })).toBeInTheDocument();
    connection.reset();
    await user.keyboard("{F4}");
    await user.click(within(await screen.findByRole("dialog", { name: "Pagamento" })).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(server.all("POST", /\/api\/pos\/v2\/sales$/u)).toHaveLength(2));
    const [first, second] = server.all("POST", /\/api\/pos\/v2\/sales$/u);
    expect((second!.arg as { clientSaleId: string }).clientSaleId).toBe((first!.arg as { clientSaleId: string }).clientSaleId);
  });

  it("offline desabilita cartão, fiado e desconto com o motivo", async () => {
    const user = userEvent.setup();
    setNavigatorOnline(false);
    renderSale();
    await addPao(user, 2);
    // Sem internet não há prévia do servidor: o total aparece como ESTIMADO, e o servidor confere ao enviar.
    expect(await screen.findByText(/Total estimado sem internet/u)).toBeInTheDocument();
    const discount = screen.getByLabelText("Desconto da venda");
    expect(discount).toBeDisabled();
    expect(screen.getByText("Desconto manual só com internet.")).toBeInTheDocument();
    await user.keyboard("{F4}");
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    const method = within(dialog).getByLabelText("Forma 1");
    for (const label of ["Crédito", "Débito", "Fiado"]) {
      expect(within(method).getByRole("option", { name: new RegExp(label, "u") })).toBeDisabled();
    }
    expect(within(method).getByRole("option", { name: /Dinheiro/u })).not.toBeDisabled();
    expect(within(method).getByRole("option", { name: /Pix/u })).not.toBeDisabled();
    expect(within(dialog).getByText(/Sem internet só vale dinheiro e Pix/u)).toBeInTheDocument();
  });

  it("sem internet e com a venda offline desligada: o carrinho fica na tela com o motivo", async () => {
    const user = userEvent.setup();
    setNavigatorOnline(false);
    mocks.service!.posService.offline.enqueue.mockRejectedValue(new OfflineBlockedError("POS_OFFLINE_DISABLED", "Sem internet: a venda offline está desligada nesta empresa. A venda não foi gravada; o carrinho continua na tela."));
    renderSale();
    await addPao(user);
    await user.keyboard("{F4}");
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    expect(await screen.findByText(/a venda offline está desligada nesta empresa/u)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Itens do carrinho" })).toBeInTheDocument();
    expect(server.all("POST", /\/api\/pos\/v2\/sales$/u)).toHaveLength(0);
  });

  it.each([1280, 390])("FIX-F6-FINAL: a recusa sem internet aparece junto do carrinho, não atrás dele (%i px)", async (width) => {
    const user = userEvent.setup();
    setViewport(width);
    setNavigatorOnline(false);
    mocks.service!.posService.offline.enqueue.mockRejectedValue(new OfflineBlockedError("POS_OFFLINE_DISABLED", "Sem internet: a venda offline está desligada nesta empresa. A venda não foi gravada; o carrinho continua na tela."));
    renderSale();
    await addPao(user);
    if (width === 390) await user.click(await screen.findByRole("button", { name: /^Ver carrinho/u }));
    const cart = await screen.findByRole(width === 390 ? "dialog" : "region", { name: "Carrinho" });
    await user.click(within(cart).getByRole("button", { name: "Pagamento (F4)" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Pagamento" })).getByRole("button", { name: "Finalizar venda" }));
    // getByRole ignora o que está escondido atrás da gaveta: é o que a pessoa (e o leitor de tela) alcança.
    expect(await within(await screen.findByRole(width === 390 ? "dialog" : "region", { name: "Carrinho" })).findByRole("alert")).toHaveTextContent("A venda não foi gravada");
    if (width === 390) {
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.getByRole("alert")).toHaveTextContent("A venda não foi gravada");
    }
  });

  it("sem internet com a venda offline ligada: vai para a fila em centavos e milésimos", async () => {
    const user = userEvent.setup();
    setNavigatorOnline(false);
    renderSale();
    await addPao(user, 2);
    await user.keyboard("{F4}");
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(mocks.service!.posService.offline.enqueue).toHaveBeenCalled());
    expect(mocks.service!.posService.offline.enqueue.mock.calls[0]![0]).toMatchObject({
      items: [{ productId: PRODUTO_PAO, qtyMilli: 2000, unitPriceCents: 110, discountCents: 0, name: "Pão francês SINTETICO" }],
      payments: [{ method: "dinheiro", amountCents: 220 }], changeCents: 0, discountCents: 0,
    });
    expect(await screen.findByRole("status", { name: "Venda concluída" })).toHaveTextContent(/fila/u);
  });

  it("G-01: cartão aprovado na maquininha e a rede cai no envio — nada vai para a fila, a cobrança fica e a nova tentativa leva a mesma", async () => {
    const user = userEvent.setup();
    server.failures.push({ method: "POST", path: /\/api\/pos\/v2\/sales$/u, error: networkError(), once: true });
    renderSale();
    await addPao(user);
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await user.keyboard("{F4}");
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    await user.selectOptions(within(dialog).getByLabelText("Forma 1"), "credito");
    await user.click(await within(dialog).findByRole("button", { name: "Cobrar no cartão a forma 1" }));
    expect(await within(dialog).findByText("Aprovada — NSU 123456")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(server.all("POST", /\/api\/pos\/v2\/sales$/u)).toHaveLength(1));
    expect(await within(dialog).findByText(/a cobrança no cartão já foi aprovada/u)).toBeInTheDocument();
    // Nada foi para a fila; o pagamento continua aberto com a cobrança aprovada (sem "Cobrar no cartão" de novo).
    expect(mocks.service!.posService.offline.enqueue).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Pagamento" })).toBeInTheDocument();
    expect(within(dialog).getByText("Aprovada — NSU 123456")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cobrar no cartão a forma 1" })).toBeDisabled();
    // A conexão volta (uma resposta chegou): a segunda tentativa leva a MESMA venda e a MESMA cobrança.
    await act(async () => { markConnection(false); });
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(server.all("POST", /\/api\/pos\/v2\/sales$/u)).toHaveLength(2));
    const [first, second] = server.all("POST", /\/api\/pos\/v2\/sales$/u) as Array<{ arg: { clientSaleId: string; payments: Array<{ tefTransactionId?: string }> } }>;
    expect(second!.arg.clientSaleId).toBe(first!.arg.clientSaleId);
    expect(second!.arg.payments[0]!.tefTransactionId).toBe(first!.arg.payments[0]!.tefTransactionId);
    expect(second!.arg.payments[0]!.tefTransactionId).toBe(server.tef[0]!.id);
    expect(server.all("POST", /\/api\/pos\/v2\/tef\/transactions$/u)).toHaveLength(1);
    expect(await screen.findByRole("status", { name: "Venda concluída" })).toBeInTheDocument();
  });

  it("G-01: fechar o pagamento depois do cartão aprovado não perde a cobrança nem deixa cobrar de novo", async () => {
    const user = userEvent.setup();
    renderSale();
    await addPao(user);
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await user.keyboard("{F4}");
    let dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    await user.selectOptions(within(dialog).getByLabelText("Forma 1"), "credito");
    await user.click(await within(dialog).findByRole("button", { name: "Cobrar no cartão a forma 1" }));
    expect(await within(dialog).findByText("Aprovada — NSU 123456")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Voltar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Pagamento" })).toBeNull());
    await user.keyboard("{F4}");
    dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    expect(within(dialog).getByText("Aprovada — NSU 123456")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cobrar no cartão a forma 1" })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(server.all("POST", /\/api\/pos\/v2\/sales$/u)).toHaveLength(1));
    const body = server.last("POST", /\/api\/pos\/v2\/sales$/u)!.arg as { payments: Array<{ method: string; tefTransactionId?: string }> };
    expect(body.payments).toEqual([expect.objectContaining({ method: "credito", amountCents: 199, tefTransactionId: server.tef[0]!.id })]);
    expect(server.all("POST", /\/api\/pos\/v2\/tef\/transactions$/u)).toHaveLength(1);
  });

  it("G-01: venda com desconto e a rede cai no envio — não enfileira sem o desconto e diz o motivo", async () => {
    const user = userEvent.setup();
    server.failures.push({ method: "POST", path: /\/api\/pos\/v2\/sales$/u, error: networkError(), once: true });
    renderSale();
    await user.type(await screen.findByLabelText("Desconto da venda"), "0,50");
    await addPao(user);
    await screen.findByText(/R\$\s*1,49/u, { selector: "[data-testid='total-venda']" });
    await user.keyboard("{F4}");
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(server.all("POST", /\/api\/pos\/v2\/sales$/u)).toHaveLength(1));
    expect((server.last("POST", /\/api\/pos\/v2\/sales$/u)!.arg as { discountCents: number }).discountCents).toBe(50);
    expect(await within(dialog).findByText(/Desconto manual só com internet/u)).toBeInTheDocument();
    expect(mocks.service!.posService.offline.enqueue).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Pagamento" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Venda concluída" })).toBeNull();
    // A conexão volta: o desconto digitado continua valendo na prévia do servidor (não foi apagado).
    await act(async () => { markConnection(false); });
    await waitFor(() => expect(screen.getByText(/R\$\s*1,49/u, { selector: "[data-testid='total-venda']" })).toBeInTheDocument());
  });

  it("junção FIX-O8: desconto digitado ANTES de a internet cair não trava a venda sem internet (pago o total estimado, sem desconto)", async () => {
    const user = userEvent.setup();
    renderSale();
    await user.type(await screen.findByLabelText("Desconto da venda"), "0,50");
    await addPao(user);
    await screen.findByText(/R\$\s*1,49/u, { selector: "[data-testid='total-venda']" });
    // A internet cai com o carrinho na tela: o desconto fica bloqueado (campo vazio, "só com internet") e o total vira o estimado.
    await act(async () => { markConnection(true); });
    expect(await screen.findByText(/Total estimado sem internet/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Desconto da venda")).toBeDisabled();
    await user.keyboard("{Escape}{F4}");
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    expect(within(dialog).getByLabelText("Valor da forma 1")).toHaveValue("1,10");
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    // Antes (comportamento da D7): a venda ia para a fila pelo total sem desconto. A pessoa não consegue apagar o desconto escondido,
    // então recusar por "Desconto manual só com internet" travaria o caixa até a internet voltar.
    await waitFor(() => expect(mocks.service!.posService.offline.enqueue.mock.calls.length + (within(dialog).queryByText(/^Sem conexão:/u) ? 1 : 0)).toBeGreaterThan(0));
    expect(within(dialog).queryByText(/^Sem conexão:/u)).toBeNull();
    expect(mocks.service!.posService.offline.enqueue.mock.calls[0]![0]).toMatchObject({ discountCents: 0, payments: [{ method: "dinheiro", amountCents: 110 }] });
    expect(await screen.findByRole("status", { name: "Venda concluída" })).toHaveTextContent(/fila/u);
  });

  it("G-09: desconto digitado errado não vira zero — mostra como escrever e bloqueia o pagamento", async () => {
    const user = userEvent.setup();
    renderSale();
    await addPao(user);
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    const discount = screen.getByLabelText("Desconto da venda");
    for (const wrong of ["abc", "5.5", "10%"]) {
      await user.clear(discount);
      await user.type(discount, wrong);
      expect(await screen.findByText("Use vírgula: 5,50")).toBeInTheDocument();
      expect(discount).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByRole("button", { name: "Pagamento (F4)" })).toBeDisabled();
      expect(screen.getByText("Corrija o desconto antes do pagamento: use vírgula, por exemplo 5,50.")).toBeInTheDocument();
    }
    await user.keyboard("{F4}");
    expect(screen.queryByRole("dialog", { name: "Pagamento" })).toBeNull();
    // Vazio continua sendo "sem desconto" (não é erro).
    await user.clear(discount);
    await waitFor(() => expect(screen.queryByText("Use vírgula: 5,50")).toBeNull());
    expect(screen.getByRole("button", { name: "Pagamento (F4)" })).toBeEnabled();
  });

  it("G-03: cliente, vendedor e observações vão no corpo da venda", async () => {
    const user = userEvent.setup();
    server.customers = [{ id: "c1c1c1c1-0000-4000-8000-000000000101", name: "Maria Cliente SINTETICO" }];
    renderSale();
    await addPao(user);
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await user.type(screen.getByLabelText("Cliente da venda"), "Maria");
    await user.click(await screen.findByRole("button", { name: /Maria Cliente SINTETICO/u }));
    await user.type(screen.getByLabelText("Vendedor"), "Bia Vendas");
    await user.type(screen.getByLabelText("Observações da venda"), "Entregar à tarde");
    // Esc volta ao leitor (atalho do caixa) e F4 abre o pagamento.
    await user.keyboard("{Escape}{F4}");
    const dialog = await screen.findByRole("dialog", { name: "Pagamento" });
    await user.click(within(dialog).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(server.last("POST", /\/api\/pos\/v2\/sales$/u)).toBeTruthy());
    expect(server.last("POST", /\/api\/pos\/v2\/sales$/u)!.arg).toMatchObject({
      clientId: "c1c1c1c1-0000-4000-8000-000000000101", vendor: "Bia Vendas", observations: "Entregar à tarde",
    });
    // Venda concluída: o próximo carrinho começa sem cliente, vendedor e observações.
    expect(await screen.findByRole("status", { name: "Venda concluída" })).toBeInTheDocument();
    expect(screen.getByLabelText("Cliente da venda")).toHaveValue("");
    expect(screen.getByLabelText("Observações da venda")).toHaveValue("");
  });

  it("G-03: sem internet, a venda vai para a fila com o cliente, o vendedor e as observações", async () => {
    const user = userEvent.setup();
    setNavigatorOnline(false);
    renderPos(<SaleScreen terminalId={TERMINAL} shift={makeShift()} initialDetails={{ clientId: "c1c1c1c1-0000-4000-8000-000000000101", clientName: "Maria Cliente SINTETICO", vendor: "Bia Vendas", observations: "Do orçamento 12" }} />);
    await addPao(user);
    expect(screen.getByLabelText("Cliente da venda")).toHaveValue("Maria Cliente SINTETICO");
    await user.keyboard("{F4}");
    await user.click(within(await screen.findByRole("dialog", { name: "Pagamento" })).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(mocks.service!.posService.offline.enqueue).toHaveBeenCalled());
    expect(mocks.service!.posService.offline.enqueue.mock.calls[0]![0]).toMatchObject({
      clientId: "c1c1c1c1-0000-4000-8000-000000000101", vendor: "Bia Vendas", observations: "Do orçamento 12",
    });
  });

  it("sem acesso a vender: a leitura e o pagamento ficam bloqueados com o motivo", async () => {
    mocks.access.options = { denyActions: [["pos", "create"]] };
    renderSale();
    expect(await screen.findByText("Seu perfil não registra vendas no caixa.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Código de barras ou SKU" })).toBeNull();
  });

  it("acessibilidade: sem violação com itens no carrinho", async () => {
    const user = userEvent.setup();
    const { container } = renderSale();
    await addPao(user);
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await expectNoAxeViolations(container);
  });
});
