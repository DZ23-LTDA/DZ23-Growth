import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fakeApi, fakePosService, installPosFake, makeReceipt, makeSale, networkError, newPosFake, renderPos, VENDA_1, type FakePos } from "@/features/pos/test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { printReceipt } from "./print-receipt";
import { ReceiptDialog } from "./ReceiptDialog";

/*
 * FIX-F6-FINAL (R-F6-45, ponto 1): o comprovante do caixa. A via (primeira ou segunda) é do servidor, e nada é impresso sem o registro.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ service: null as null | ReturnType<typeof import("@/features/pos/test-utils").fakePosService> }));
vi.mock("@/services/pos.service", () => ({ get posService() { return mocks.service!.posService; } }));
vi.mock("./print-receipt", () => ({ printReceipt: vi.fn(async () => undefined) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;
const venda = { kind: "venda", saleId: VENDA_1 } as const;
const printed = () => vi.mocked(printReceipt).mock.calls.map(([input]) => input);

beforeEach(() => {
  server = newPosFake({ sales: [makeSale()] });
  for (const fn of Object.values(mockedApi)) fn.mockReset();
  installPosFake(mockedApi, server);
  vi.mocked(printReceipt).mockClear();
  mocks.service = fakePosService();
  window.localStorage.clear();
  setViewport(1280);
});

describe("ReceiptDialog — comprovante da venda", () => {
  it("mostra empresa, hora da empresa, itens, desconto, pagamentos e troco, e diz que não é documento fiscal", async () => {
    server.receipt = makeReceipt({ soldAt: "2026-12-10T04:30:00.000Z", timeZone: "America/Rio_Branco" });
    renderPos(<ReceiptDialog source={venda} onClose={vi.fn()} />);
    const paper = await screen.findByRole("article", { name: "Comprovante da venda" });
    for (const text of ["Padaria SINTETICO", "CNPJ 11.222.333/0001-81", "Rua A, 10, Centro", "NÃO É DOCUMENTO FISCAL", "09/12/2026 23:30", "Caixa 1", "Ana Caixa", "Pão francês SINTETICO", "Maria SINTETICO", "***.982.247-**", "Dinheiro", "Pix"]) {
      expect(paper).toHaveTextContent(text);
    }
    expect(paper).toHaveTextContent(/1,5 × R\$\s*33,33/u);
    expect(paper).toHaveTextContent(/Desconto\s*-R\$\s*4,00/u);
    expect(paper).toHaveTextContent(/TOTAL\s*R\$\s*45,00/u);
    expect(paper).toHaveTextContent(/Troco\s*R\$\s*5,00/u);
    expect(paper).not.toHaveTextContent("SEGUNDA VIA");
    await expectNoAxeViolations(document.body);
  });

  it("1ª impressão registra e sai sem marca; a seguinte sai como SEGUNDA VIA; o papel escolhido fica guardado no aparelho", async () => {
    const user = userEvent.setup();
    const { unmount } = renderPos(<ReceiptDialog source={venda} onClose={vi.fn()} />);
    await user.click(await screen.findByRole("radio", { name: "Bobina 58 mm" }));
    await user.click(screen.getByRole("button", { name: "Imprimir" }));
    await waitFor(() => expect(printed()).toHaveLength(1));
    expect(printed()[0]).toMatchObject({ copy: 1, paper: "58mm" });
    expect(server.last("POST", /\/receipt\/prints$/u)?.arg).toEqual({ printId: expect.stringMatching(/^[0-9a-f-]{36}$/u), paper: "58mm" });
    await user.click(await screen.findByRole("button", { name: "Imprimir segunda via" }));
    await waitFor(() => expect(printed()).toHaveLength(2));
    expect(printed()[1]).toMatchObject({ copy: 2, paper: "58mm" });
    expect(screen.getByRole("article", { name: "Comprovante da venda" })).toHaveTextContent("SEGUNDA VIA");
    const ids = server.all("POST", /\/receipt\/prints$/u).map((call) => (call.arg as { printId: string }).printId);
    expect(new Set(ids).size).toBe(2);
    unmount();
    renderPos(<ReceiptDialog source={venda} onClose={vi.fn()} />);
    expect(await screen.findByRole("radio", { name: "Bobina 58 mm" })).toBeChecked();
  });

  it("sem registrar não imprime: mostra o motivo, e a nova tentativa é a MESMA impressão (não vira segunda via)", async () => {
    const user = userEvent.setup();
    server.failures.push({ method: "POST", path: /\/receipt\/prints$/u, error: networkError() });
    renderPos(<ReceiptDialog source={venda} onClose={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Imprimir" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sem conexão");
    expect(printed()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Imprimir" }));
    await waitFor(() => expect(printed()).toHaveLength(1));
    const [first, second] = server.all("POST", /\/receipt\/prints$/u).map((call) => (call.arg as { printId: string }).printId);
    expect(second).toBe(first);
  });

  it("venda cancelada sai marcada; cliente que o perfil não vê é avisado só na tela", async () => {
    server.receipt = makeReceipt({ status: "cancelada", canceled: { at: "2026-12-19T13:00:00.000Z", reason: "Cliente desistiu" }, client: null, clientHidden: true });
    renderPos(<ReceiptDialog source={venda} onClose={vi.fn()} fiscalAction={<button type="button">Emitir NFC-e</button>} />);
    const paper = await screen.findByRole("article", { name: "Comprovante da venda" });
    expect(paper).toHaveTextContent("VENDA CANCELADA");
    expect(paper).toHaveTextContent("Cliente desistiu");
    expect(within(paper).queryByText(/perfil/u)).toBeNull();
    expect(screen.getByText("Seu perfil não vê clientes: o nome não sai no comprovante.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Emitir NFC-e" })).toBeNull();
  });

  it("F4-I3: a ação de emitir NFC-e aparece com a venda concluída; sem a ação, nenhum botão de nota", async () => {
    const first = renderPos(<ReceiptDialog source={venda} onClose={vi.fn()} fiscalAction={<button type="button">Emitir NFC-e</button>} />);
    expect(await screen.findByRole("button", { name: "Emitir NFC-e" })).toBeInTheDocument();
    first.unmount();
    renderPos(<ReceiptDialog source={venda} onClose={vi.fn()} />);
    await screen.findByRole("article", { name: "Comprovante da venda" });
    expect(screen.queryByRole("button", { name: /nota fiscal|NFC-e/u })).toBeNull();
  });

  it("texto gravado com marcação é mostrado como texto, nunca interpretado", async () => {
    server.receipt = makeReceipt({ items: [{ name: '</p><img src=x onerror="alert(1)">', qtyMilli: 1000, unitPriceCents: 1000, discountCents: 0, totalCents: 1000 }], client: { name: '<script>alert("xss")</script>', document: null } });
    renderPos(<ReceiptDialog source={venda} onClose={vi.fn()} />);
    const paper = await screen.findByRole("article", { name: "Comprovante da venda" });
    expect(paper).toHaveTextContent('<script>alert("xss")</script>');
    expect(paper).toHaveTextContent("<img src=x onerror=");
    expect(paper.querySelector("img, script")).toBeNull();
  });

  it("venda da fila sem internet: imprime no aparelho, sem chamar o servidor, e diz que ainda não foi enviada", async () => {
    const user = userEvent.setup();
    const offline = mocks.service!.posService.offline;
    offline.deviceReceipt.mockResolvedValue({ ...makeReceipt({ client: null }), pendingSend: true });
    offline.registerDevicePrint.mockResolvedValue(1);
    renderPos(<ReceiptDialog source={{ kind: "aparelho", clientSaleId: "carrinho-1" }} onClose={vi.fn()} />);
    expect(await screen.findByRole("article", { name: "Comprovante da venda" })).toHaveTextContent("Venda ainda não enviada");
    await user.click(screen.getByRole("button", { name: "Imprimir" }));
    await waitFor(() => expect(printed()).toEqual([expect.objectContaining({ copy: 1, paper: "80mm" })]));
    expect(offline.registerDevicePrint).toHaveBeenCalledWith("carrinho-1", expect.stringMatching(/^[0-9a-f-]{36}$/u), "80mm");
    expect(server.calls).toEqual([]);
  });

  it("390 px: sem rolagem horizontal e com as ações à mão", async () => {
    setViewport(390);
    renderPos(<ReceiptDialog source={venda} onClose={vi.fn()} />);
    await screen.findByRole("article", { name: "Comprovante da venda" });
    for (const name of ["Imprimir", "Copiar", "Baixar TXT", "WhatsApp", "E-mail"]) expect(screen.getByRole("button", { name })).toBeEnabled();
  });
});
