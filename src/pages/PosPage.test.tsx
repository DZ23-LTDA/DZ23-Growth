import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connection } from "@/features/pos/offline/device";
import {
  PRODUTO_PAO,
  catalogItem,
  SHIFT,
  TERMINAL,
  apiError,
  fakeApi,
  fakePosService,
  installPosFake,
  makeClosingPreview,
  makeDetail,
  makeSettings,
  makeShift,
  newPosFake,
  renderPos,
  setNavigatorOnline,
  type FakePos,
} from "@/features/pos/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { PosPage } from "./PosPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions }, service: null as null | ReturnType<typeof import("@/features/pos/test-utils").fakePosService> }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("@/services/pos.service", () => ({
  get posService() {
    return mocks.service!.posService;
  },
}));
vi.mock("@/features/modules/ModuleOffGate", () => ({ ModuleOffGate: ({ children }: { children: unknown }) => children }));
vi.mock("@/components/pos/PosFiscalTab", () => ({ PosFiscalTab: () => <p>Aba fiscal do caixa</p> }));
// A aba Avançado (serviço antigo) é trocada por dois botões que entregam um orçamento e uma venda suspensa SINTETICO.
const legacy = vi.hoisted(() => ({
  quote: {
    id: "orc-0012", number: "0012", createdAt: "2026-12-19T09:00:00.000Z", validUntil: "2026-12-29", clientId: "c1c1c1c1-0000-4000-8000-000000000101",
    clientName: "Maria Cliente SINTETICO", vendor: "Bia Vendas", notes: "Entregar à tarde", discount: 0, total: 1.1, status: "aberto" as const,
    items: [{ productId: "c3c3c3c3-0000-4000-8000-000000000003", name: "Pão francês SINTETICO", unitPrice: 1.1, quantity: 1 }],
  },
  suspended: [{ productId: "c3c3c3c3-0000-4000-8000-000000000003", name: "Pão francês SINTETICO", unitPrice: 1.1, quantity: 2, discount: 0.2 }],
}));
vi.mock("@/components/pos/PosAdvancedTab", () => ({
  PosAdvancedTab: (props: { onResumeSale?: (items: typeof legacy.suspended, discount: number, vendor?: string) => void; onConvertQuote?: (quote: typeof legacy.quote) => void }) => (
    <div>
      <p>Aba avançada do caixa</p>
      <button type="button" onClick={() => props.onConvertQuote?.(legacy.quote)}>Converter orçamento SINTETICO</button>
      <button type="button" onClick={() => props.onResumeSale?.(legacy.suspended, 0, "Bia Vendas")}>Retomar venda suspensa SINTETICO</button>
    </div>
  ),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;
const LAST_SHIFT_KEY = `dz23-pdv:ultimo-turno:empresa-a:${TERMINAL}`;

describe("PosPage — caixa com turno, venda rápida, fechamento e pendências (F5-D7)", () => {
  beforeEach(() => {
    server = newPosFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
    mocks.access.options = {};
    mocks.service = fakePosService();
    connection.reset();
    window.localStorage.clear();
    setViewport(1280);
  });

  afterEach(() => {
    connection.reset();
    setNavigatorOnline(true);
  });

  it("barra do turno com terminal, operador e abertura; guarda o turno e o catálogo para a venda offline", async () => {
    renderPos(<PosPage />);
    const bar = await screen.findByRole("region", { name: "Turno do caixa" });
    expect(within(bar).getByText("Caixa 1")).toBeInTheDocument();
    expect(within(bar).getByText(/Ana Caixa/u)).toBeInTheDocument();
    expect(within(bar).getByText(/19\/12\/2026/u)).toBeInTheDocument();
    await waitFor(() => expect(mocks.service!.posService.offline.rememberShift).toHaveBeenCalledWith({
      terminalId: TERMINAL, shiftId: SHIFT, openedAt: "2026-12-19T11:00:00.000Z", operatorUserId: "usuario-1", operatorName: "Ana Caixa",
    }));
    await waitFor(() => expect(mocks.service!.posService.offline.saveCatalog).toHaveBeenCalled());
    const catalog = mocks.service!.posService.offline.saveCatalog.mock.calls.at(-1)![0] as Array<{ id: string; priceCents: number }>;
    expect(catalog).toContainEqual(expect.objectContaining({ id: PRODUTO_PAO, priceCents: 110 }));
  });

  it("FIX-F6-FINAL (ponto 2): ao abrir o caixa com internet, guarda o turno, SÓ ENTÃO dá o sinal que registra o aparelho, e guarda o cabeçalho do comprovante", async () => {
    const { offline } = mocks.service!.posService;
    let saved: () => void = () => undefined;
    offline.rememberShift.mockImplementation(() => new Promise<undefined>((resolve) => { saved = () => resolve(undefined); }));
    renderPos(<PosPage />);
    await waitFor(() => expect(offline.rememberShift).toHaveBeenCalled());
    expect(offline.heartbeat).not.toHaveBeenCalled();
    saved();
    await waitFor(() => expect(offline.heartbeat).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(offline.rememberReceiptHeader).toHaveBeenCalledWith(TERMINAL));
  });

  it("FIX-F6-FINAL (ponto 2): o servidor recusou o registro — o caixa diz por quê, na hora em que ainda há internet", async () => {
    mocks.service!.posService.offline.heartbeat.mockRejectedValue(apiError(409, "POS_DEVICE_DEACTIVATED", "Este aparelho foi desativado por um gerente."));
    renderPos(<PosPage />);
    expect(await screen.findByText("Este aparelho não vende sem internet: Este aparelho foi desativado por um gerente.")).toBeInTheDocument();
  });

  it("aviso do cartão e do Pix: aparece com o caixa funcionando, some no Entendi e volta no dia seguinte", async () => {
    const aviso = (day: string) => [{ uf: "GO", day, message: "TEXTO DO SERVIDOR: entram em 01/02/2027.", source: { label: "Norma SINTETICA", url: "https://exemplo.invalid/norma" } }];
    const user = userEvent.setup();
    const region = { name: "Cartão e Pix na nota" };
    server.paymentNotices = aviso("2027-01-02");
    const first = renderPos(<PosPage />);
    const strip = await screen.findByRole("region", region);
    expect(strip).toHaveTextContent("TEXTO DO SERVIDOR: entram em 01/02/2027.");
    expect(within(strip).getByRole("link", { name: "Fonte oficial: Norma SINTETICA" })).toHaveAttribute("href", "https://exemplo.invalid/norma");
    expect(await screen.findByRole("region", { name: "Turno do caixa" })).toBeInTheDocument();
    await expectNoAxeViolations(strip);
    await user.click(within(strip).getByRole("button", { name: "Entendi" }));
    expect(screen.queryByRole("region", region)).toBeNull();
    first.unmount();

    const sameDay = renderPos(<PosPage />);
    await screen.findByRole("region", { name: "Turno do caixa" });
    await waitFor(() => expect(mockedApi.get.mock.calls.filter((call) => call[0] === "/api/pos/v2/settings").length).toBeGreaterThan(1));
    expect(screen.queryByRole("region", region)).toBeNull();
    sameDay.unmount();

    server.paymentNotices = aviso("2027-01-03");
    renderPos(<PosPage />);
    expect(await screen.findByRole("region", region)).toBeInTheDocument();
  });

  it("não existe interruptor manual de offline", async () => {
    renderPos(<PosPage />);
    await screen.findByRole("region", { name: "Turno do caixa" });
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /offline|sem internet/iu })).toBeNull();
    expect(screen.queryByText(/Operação offline/u)).toBeNull();
  });

  it("selo offline mostra o número da fila", async () => {
    setNavigatorOnline(false);
    mocks.service!.summary.pending = 3;
    renderPos(<PosPage />);
    expect(await screen.findByText("Sem internet — 3 vendas na fila")).toBeInTheDocument();
  });

  it("em fechamento a venda fica parada e Cancelar fechamento volta", async () => {
    const user = userEvent.setup();
    server.current = makeShift({ status: "fechando" });
    renderPos(<PosPage />);
    expect(await screen.findByText("Caixa em fechamento — vendas paradas")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Código de barras ou SKU" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancelar fechamento" }));
    await waitFor(() => expect(server.last("POST", /\/cancel-closing$/u)).toBeTruthy());
    expect(await screen.findByRole("textbox", { name: "Código de barras ou SKU" })).toBeInTheDocument();
    expect(screen.queryByText("Caixa em fechamento — vendas paradas")).toBeNull();
  });

  it("Iniciar fechamento passa o turno para 'fechando' com uma chave", async () => {
    const user = userEvent.setup();
    renderPos(<PosPage />);
    await user.click(await screen.findByRole("button", { name: "Iniciar fechamento" }));
    await waitFor(() => expect(server.last("POST", /\/start-closing$/u)).toBeTruthy());
    expect(String((server.last("POST", /\/start-closing$/u)!.arg as { idempotencyKey: string }).idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByText("Caixa em fechamento — vendas paradas")).toBeInTheDocument();
  });

  it("operador sem approve não vê Reabrir, Forçar nem Aceitar divergência", async () => {
    const user = userEvent.setup();
    mocks.access.options = { denyActions: [["pos", "approve"]] };
    server.current = null;
    window.localStorage.setItem(LAST_SHIFT_KEY, SHIFT);
    server.details[SHIFT] = makeDetail(makeShift({ status: "divergente", closingSeq: 1, closedAt: "2026-12-19T20:00:00.000Z" }));
    const first = renderPos(<PosPage />);
    expect(await screen.findByRole("region", { name: "Último turno deste caixa" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reabrir o turno" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Aceitar a divergência" })).toBeNull();
    first.unmount();

    // Em fechamento, com a guarda acusando aparelho com fila: quem não aprova não vê "Forçar fechamento".
    server.current = makeShift({ status: "fechando" });
    server.closingPreview = makeClosingPreview(makeShift({ status: "fechando" }), { guard: { allowed: false, devices: [{ deviceId: "d4d4d4d4-0000-4000-8000-000000000005", pendingCount: 2, lastHeartbeatAt: null, oldestSoldAt: null }] } });
    const second = renderPos(<PosPage />);
    await user.click(await screen.findByRole("button", { name: "Contar e fechar" }));
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    await within(dialog).findByRole("alert");
    expect(within(dialog).queryByRole("button", { name: "Forçar fechamento" })).toBeNull();
    second.unmount();

    // Quem aprova vê as três ações.
    mocks.access.options = {};
    server.current = null;
    renderPos(<PosPage />);
    expect(await screen.findByRole("button", { name: "Reabrir o turno" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aceitar a divergência" })).toBeInTheDocument();
  });

  it("sem turno aberto: mostra Abrir turno; quem não cria não abre", async () => {
    server.current = null;
    const first = renderPos(<PosPage />);
    expect(await screen.findByRole("form", { name: "Abrir turno" })).toBeInTheDocument();
    first.unmount();
    mocks.access.options = { denyActions: [["pos", "create"]] };
    renderPos(<PosPage />);
    expect(await screen.findByText("Seu perfil não abre turno no caixa.")).toBeInTheDocument();
  });

  it("sair com vendas na fila mostra o aviso", async () => {
    const user = userEvent.setup();
    mocks.service!.summary.pending = 2;
    renderPos(<PosPage />);
    await user.click(await screen.findByRole("button", { name: "Sair deste aparelho" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Sair deste aparelho" });
    expect(within(dialog).getByText(/Há 2 vendas sem enviar neste aparelho; elas ficam aqui até alguém da empresa entrar e enviar\./u)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Sair assim mesmo" }));
    await waitFor(() => expect(mocks.service!.posService.offline.logout).toHaveBeenCalled());
  });

  it("sem acesso ao caixa: estado sem permissão", async () => {
    mocks.access.options = { deny: ["pos"] };
    renderPos(<PosPage />);
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalledWith("/api/pos/v2/terminals", expect.anything());
  });

  it("abas do caixa: vendas, turno, pendências, cartões, fiscal, avançado e terminais (sem item novo no menu)", async () => {
    renderPos(<PosPage />);
    const tabs = await screen.findByRole("tablist", { name: "Abas do caixa" });
    for (const name of ["Venda", "Vendas do turno", "Turno", "Pendências", "Cartões", "Fiscal", "Avançado", "Terminais"]) {
      expect(within(tabs).getByRole("tab", { name })).toBeInTheDocument();
    }
  });

  it("390 px sem rolagem horizontal", async () => {
    setViewport(390);
    renderPos(<PosPage />);
    const tabs = await screen.findByRole("tablist", { name: "Abas do caixa" });
    expect(tabs.className).toMatch(/\bflex-wrap\b/u);
    expect(tabs.className).not.toMatch(/\bmin-w-max\b/u);
    // O carrinho vira gaveta inferior com botão grande; nada de tabela larga na venda.
    expect(await screen.findByRole("button", { name: /Ver carrinho/u })).toBeInTheDocument();
    expect(document.querySelector("table")).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/min-w-\[(?:[5-9]\d\d|\d{4,})px\]/u);
  });

  it("G-04 + G-03: orçamento convertido leva cliente, vendedor e observações; vendido como veio, é marcado com a venda", async () => {
    const user = userEvent.setup();
    renderPos(<PosPage />, "/dashboard/caixa?aba=avancado");
    await user.click(await screen.findByRole("button", { name: "Converter orçamento SINTETICO" }));
    const origin = await screen.findByRole("region", { name: "Origem da venda" });
    expect(within(origin).getByText(/Orçamento 0012/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Cliente da venda")).toHaveValue("Maria Cliente SINTETICO");
    expect(screen.getByLabelText("Vendedor")).toHaveValue("Bia Vendas");
    expect(screen.getByLabelText("Observações da venda")).toHaveValue("Entregar à tarde");
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await user.keyboard("{F4}");
    await user.click(within(await screen.findByRole("dialog", { name: "Pagamento" })).getByRole("button", { name: "Finalizar venda" }));
    await waitFor(() => expect(server.last("POST", /\/api\/pos\/v2\/sales$/u)).toBeTruthy());
    expect(server.last("POST", /\/api\/pos\/v2\/sales$/u)!.arg).toMatchObject({ clientId: legacy.quote.clientId, vendor: "Bia Vendas", observations: "Entregar à tarde" });
    await waitFor(() => expect(server.last("PATCH", /\/api\/pos\/advanced\/quotes\/orc-0012$/u)?.arg).toEqual({ status: "convertido", convertedSaleId: server.sales[0]!.id }));
  });

  it("G-04: orçamento convertido e o carrinho trocado por outra coisa — a venda NÃO marca o orçamento", async () => {
    const user = userEvent.setup();
    renderPos(<PosPage />, "/dashboard/caixa?aba=avancado");
    await user.click(await screen.findByRole("button", { name: "Converter orçamento SINTETICO" }));
    await screen.findByRole("region", { name: "Origem da venda" });
    await user.click(await screen.findByRole("button", { name: "Remover Pão francês SINTETICO" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Origem da venda" })).toBeNull());
    await user.type(screen.getByRole("textbox", { name: "Código de barras ou SKU" }), "QJO{Enter}");
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await user.keyboard("{F4}");
    await user.click(within(await screen.findByRole("dialog", { name: "Pagamento" })).getByRole("button", { name: "Finalizar venda" }));
    expect(await screen.findByRole("status", { name: "Venda concluída" })).toBeInTheDocument();
    expect(server.all("PATCH", /\/api\/pos\/advanced\/quotes\//u)).toHaveLength(0);
  });

  it("G-04: \"Não converter\" desfaz o vínculo e limpa o carrinho que veio do orçamento", async () => {
    const user = userEvent.setup();
    renderPos(<PosPage />, "/dashboard/caixa?aba=avancado");
    await user.click(await screen.findByRole("button", { name: "Converter orçamento SINTETICO" }));
    const origin = await screen.findByRole("region", { name: "Origem da venda" });
    await user.click(within(origin).getByRole("button", { name: "Não converter" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Origem da venda" })).toBeNull());
    expect(screen.queryByRole("list", { name: "Itens do carrinho" })).toBeNull();
    expect(screen.getByLabelText("Cliente da venda")).toHaveValue("");
    await user.type(screen.getByRole("textbox", { name: "Código de barras ou SKU" }), "PAO{Enter}");
    await screen.findByText(/R\$\s*1,99/u, { selector: "[data-testid='total-venda']" });
    await user.keyboard("{F4}");
    await user.click(within(await screen.findByRole("dialog", { name: "Pagamento" })).getByRole("button", { name: "Finalizar venda" }));
    expect(await screen.findByRole("status", { name: "Venda concluída" })).toBeInTheDocument();
    expect(server.all("PATCH", /\/api\/pos\/advanced\/quotes\//u)).toHaveLength(0);
  });

  it("G-13 + G-03: venda suspensa retomada leva o vendedor e avisa do desconto por item que não foi levado", async () => {
    const user = userEvent.setup();
    renderPos(<PosPage />, "/dashboard/caixa?aba=avancado");
    await user.click(await screen.findByRole("button", { name: "Retomar venda suspensa SINTETICO" }));
    expect(await screen.findByText(/o desconto por item de 1 item não foi levado/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Vendedor")).toHaveValue("Bia Vendas");
  });

  it("G-05 + P-D7-a: o resumo do turno mostra os números do servidor (inclusive acima de 200 vendas)", async () => {
    server.current = makeShift({ summary: { salesCount: 250, canceledCount: 3, totalSoldCents: 1234567, averageTicketCents: 4938 } });
    renderPos(<PosPage />);
    const summary = await screen.findByRole("region", { name: "Resumo do turno" });
    expect(within(summary).getByText("250 vendas")).toBeInTheDocument();
    expect(within(summary).getByText("3 canceladas")).toBeInTheDocument();
    expect(within(summary).getByText(/R\$\s*12\.345,67/u)).toBeInTheDocument();
    expect(within(summary).getByText(/R\$\s*49,38/u)).toBeInTheDocument();
    // A contagem não vem da lista (que para em 200): nada de "Vendas no turno" calculado pela lista.
    expect(screen.queryByText(/Vendas no turno/u)).toBeNull();
  });

  it("G-11: o aparelho não guardou o turno — aviso discreto de que a venda sem internet não vai funcionar", async () => {
    mocks.service!.posService.offline.rememberShift.mockRejectedValue(new Error("QuotaExceededError"));
    renderPos(<PosPage />);
    expect(await screen.findByText("Este aparelho não conseguiu guardar o turno: a venda sem internet não vai funcionar nele.")).toBeInTheDocument();
  });

  it("G-11: o aparelho não guardou o catálogo — o mesmo aviso, para o catálogo", async () => {
    mocks.service!.posService.offline.saveCatalog.mockRejectedValue(new Error("QuotaExceededError"));
    renderPos(<PosPage />);
    expect(await screen.findByText("Este aparelho não conseguiu guardar o catálogo: a venda sem internet não vai funcionar nele.")).toBeInTheDocument();
  });

  it("G-11: sair do aparelho com erro mostra o motivo e o botão volta", async () => {
    const user = userEvent.setup();
    mocks.service!.posService.offline.logout.mockRejectedValue(new Error("Falha ao apagar o catálogo SINTETICO"));
    renderPos(<PosPage />);
    await user.click(await screen.findByRole("button", { name: "Sair deste aparelho" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Sair deste aparelho" });
    await user.click(within(dialog).getByRole("button", { name: "Sair assim mesmo" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Falha ao apagar o catálogo SINTETICO");
    expect(within(dialog).getByRole("button", { name: "Sair assim mesmo" })).toBeEnabled();
  });

  it("P-D7-c: o leitor usa o formato de etiqueta salvo em Configurações › Caixa (peso em gramas)", async () => {
    const user = userEvent.setup();
    server.settings = makeSettings({ scaleLabelFormat: { kind: "peso", codeStart: 1, codeLength: 5, valueStart: 7, valueLength: 5 } });
    server.catalog.push(catalogItem({ id: "c3c3c3c3-0000-4000-8000-000000000123", name: "Queijo a granel SINTETICO", sku: "00123", gtin: "7890000000123", unit: "KG", salePriceCents: 5000 }));
    renderPos(<PosPage />);
    await screen.findByRole("button", { name: /Queijo a granel SINTETICO/u });
    await waitFor(() => expect(server.last("GET", /\/api\/pos\/v2\/settings$/u)).toBeTruthy());
    // 2 00123 0 00750 8: com o formato "peso", 00750 são 750 g (no padrão "preço" seriam R$ 7,50).
    await user.type(screen.getByRole("textbox", { name: "Código de barras ou SKU" }), "2001230007508{Enter}");
    await waitFor(() => expect(server.last("POST", /\/api\/pos\/v2\/sales\/preview$/u)?.arg).toMatchObject({
      items: [{ productId: "c3c3c3c3-0000-4000-8000-000000000123", qtyMilli: 750, unitPriceCents: 5000 }],
    }));
  });

  it("acessibilidade: sem violação", async () => {
    const { container } = renderPos(<PosPage />);
    await screen.findByRole("region", { name: "Turno do caixa" });
    await screen.findByRole("textbox", { name: "Código de barras ou SKU" });
    await expectNoAxeViolations(container);
  });
});
