import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ServiceOrderDetail } from "./ServiceOrderDetail";
import {
  BILL_HASH, CONTENT_HASH, NEW_HASH, ORDER_ID, SALE_ID, installFake, makeBilling, makeOrder, makePreview, newFake, renderOs,
  type FakeServiceOrders, type OsApiMock,
} from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;

function renderDetail(access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  return renderOs(<ServiceOrderDetail id={ORDER_ID} />, `/dashboard/ordens-de-servico/${ORDER_ID}`);
}

const posts = (suffix: string) => fake.bodies.filter((call) => call.method === "POST" && call.path.endsWith(suffix));

/** Foto sintética com o tamanho dito (sem alocar megabytes de verdade). */
function photo(size: number, name = "foto-SINTETICO.jpg"): File {
  const file = new File(["x"], name, { type: "image/jpeg" });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  mocks.access.options = {};
  fake = newFake();
  installFake(mockedApi, fake);
});

describe("ServiceOrderDetail — ordem de serviço (F5-E5)", () => {
  it("totais vêm do servidor", async () => {
    renderDetail();
    expect(await screen.findByRole("heading", { level: 1, name: "OS-000001" })).toBeInTheDocument();
    const table = await screen.findByRole("table", { name: "Itens da ordem de serviço" });
    // 2 × R$ 50,00 = R$ 100,00 na conta do navegador; o servidor disse R$ 99,99, e é ele que a tela mostra.
    expect(within(table).getByText("R$ 99,99")).toBeInTheDocument();
    expect(within(table).queryByText("R$ 100,00")).toBeNull();
    // Total da OS: o do servidor (a soma das linhas daria R$ 249,99).
    expect(screen.getByText("R$ 313,37")).toBeInTheDocument();
    expect(screen.queryByText("R$ 249,99")).toBeNull();
    expect(screen.getByText("Maria Souza")).toBeInTheDocument();
  });

  // F5-J2-FIX: na empresa que NÃO exige aceite, "Concluir OS" mandava em_execucao → concluida, que o servidor (e o gatilho do
  // banco) recusam — a OS ficava presa em execução, com a peça reservada e sem poder faturar. A saída válida passa pelo
  // aguardando_aceite (que, sem exigência de aceite, conclui sem assinatura): os dois passos, cada um com a versão nova.
  it("sem exigência de aceite, \"Concluir OS\" passa por aguardando aceite e conclui (as transições que o servidor aceita)", async () => {
    const user = userEvent.setup();
    fake = newFake({ orders: [makeOrder({ status: "em_execucao", acceptanceRequired: false })] });
    installFake(mockedApi, fake);
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Concluir OS" }));
    await waitFor(() => expect(posts("/transition")).toHaveLength(2));
    const [first, second] = posts("/transition").map((call) => call.body as { to: string; expectedVersion: number });
    expect(first!.to).toBe("aguardando_aceite");
    expect(second!.to).toBe("concluida");
    expect(second!.expectedVersion).toBe(first!.expectedVersion + 1);
  });

  // F5-J2D (triagem I1): se o segundo passo falha (sem saldo da peça, conflito de versão, rede), a OS fica em aguardando_aceite.
  // A tela tem de continuar oferecendo "Concluir OS" ali, e o clique manda só o passo que falta, com a versão atual.
  it("se o segundo passo falha, a OS fica em aguardando aceite e continua concluível com uma transição só", async () => {
    const user = userEvent.setup();
    fake = newFake({ orders: [makeOrder({ status: "em_execucao", acceptanceRequired: false, version: 7 })] });
    installFake(mockedApi, fake);
    const path = `POST /api/service-orders/${ORDER_ID}/transition`;
    fake.forced.set(path, () => {
      const last = fake.bodies[fake.bodies.length - 1]!.body as { to: string };
      if (last.to === "concluida") throw apiError(409, "INVENTORY_INSUFFICIENT_BALANCE", "Saldo SINTETICO insuficiente da peça.");
      const order = fake.orders[0]!;
      fake.orders = [{ ...order, status: "aguardando_aceite", version: order.version + 1 }];
      return { success: true, data: { order: fake.orders[0], replayed: false } };
    });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Concluir OS" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Concluir OS/u);
    fake.forced.delete(path);
    const again = await screen.findByRole("button", { name: "Concluir OS" });
    await waitFor(() => expect(screen.getByText(/Aguardando aceite/iu)).toBeInTheDocument());
    const before = posts("/transition").length;
    await user.click(again);
    await waitFor(() => expect(posts("/transition")).toHaveLength(before + 1));
    expect(posts("/transition").at(-1)!.body).toMatchObject({ to: "concluida", expectedVersion: 8 });
  });

  // JUNCAO-O11 (TRIAGEM-J2BE T3): conflito de versão no segundo passo não manda repetir o clique com a versão vencida — só atualizar.
  it("conflito de versão no segundo passo: o aviso manda atualizar a página e não manda clicar de novo em Concluir OS", async () => {
    const user = userEvent.setup();
    fake = newFake({ orders: [makeOrder({ status: "em_execucao", acceptanceRequired: false, version: 7 })] });
    installFake(mockedApi, fake);
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/transition`, () => {
      const last = fake.bodies[fake.bodies.length - 1]!.body as { to: string };
      if (last.to === "concluida") throw apiError(409, "SERVICE_ORDER_CONCURRENT_UPDATE", "Outra pessoa alterou esta ordem de serviço agora há pouco.");
      const order = fake.orders[0]!;
      fake.orders = [{ ...order, status: "aguardando_aceite", version: order.version + 1 }];
      return { success: true, data: { order: fake.orders[0], replayed: false } };
    });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Concluir OS" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Atualize a página/u);
    expect(alert).not.toHaveTextContent(/clique em Concluir OS/u);
  });

  it("OS em aguardando aceite sem exigência de aceite mostra Concluir OS e Voltar para execução", async () => {
    const user = userEvent.setup();
    fake.orders = [makeOrder({ status: "aguardando_aceite", acceptanceRequired: false, acceptance: null, version: 4 })];
    renderDetail();
    const conclude = await screen.findByRole("button", { name: "Concluir OS" });
    expect(screen.getByRole("button", { name: "Voltar para execução" })).toBeInTheDocument();
    await user.click(conclude);
    await waitFor(() => expect(posts("/transition")).toHaveLength(1));
    expect(posts("/transition")[0]!.body).toMatchObject({ to: "concluida", expectedVersion: 4 });
  });

  it("OS em aguardando aceite COM exigência de aceite continua sem Concluir OS (o aceite é que conclui)", async () => {
    fake.orders = [makeOrder({ status: "aguardando_aceite", acceptanceRequired: true, acceptance: null })];
    renderDetail();
    expect(await screen.findByRole("button", { name: "Registrar aceite do cliente" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Concluir OS" })).toBeNull();
    expect(screen.getByRole("button", { name: "Voltar para execução" })).toBeInTheDocument();
  });

  it("aceite manda o hash do conteúdo mostrado", async () => {
    const user = userEvent.setup();
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Registrar aceite do cliente" }));
    const dialog = await screen.findByRole("dialog", { name: "Aceite do cliente" });
    // O resumo que o cliente vê é o do servidor (número, itens e total).
    expect(await within(dialog).findByText("R$ 313,37")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("radio", { name: "Digitar nome como aceite" }));
    await user.type(within(dialog).getByLabelText("Nome de quem aceita"), "Maria Souza");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar aceite" }));
    await waitFor(() => expect(posts("/acceptance")).toHaveLength(1));
    const sent = posts("/acceptance")[0]!.body as Record<string, unknown>;
    expect(sent.contentSha256).toBe(CONTENT_HASH);
    expect(sent.signerName).toBe("Maria Souza");
    expect(typeof sent.idempotencyKey === "string" && sent.idempotencyKey.length >= 16).toBe(true);
    expect(sent).not.toHaveProperty("signaturePngBase64");
  });

  it("resumo que mudou depois de mostrado pede nova conferência e manda o hash novo", async () => {
    const user = userEvent.setup();
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Registrar aceite do cliente" }));
    const dialog = await screen.findByRole("dialog", { name: "Aceite do cliente" });
    await within(dialog).findByText("R$ 313,37");
    await user.click(within(dialog).getByRole("radio", { name: "Digitar nome como aceite" }));
    await user.type(within(dialog).getByLabelText("Nome de quem aceita"), "Maria Souza");
    // Outra pessoa mexeu na OS: o servidor recusa o hash velho.
    let refused = true;
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/acceptance`, () => {
      if (refused) throw apiError(409, "SERVICE_ORDER_CONTENT_CHANGED", "A ordem de serviço mudou depois do resumo mostrado ao cliente. Mostre o resumo de novo.");
      return { success: true, data: { order: makeOrder({ status: "concluida" }), replayed: false } };
    });
    await user.click(within(dialog).getByRole("button", { name: "Confirmar aceite" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A ordem de serviço mudou depois do resumo");
    refused = false;
    fake.preview = makePreview({ contentSha256: NEW_HASH });
    await user.click(within(dialog).getByRole("button", { name: "Ver o resumo de novo" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Confirmar aceite" })).toBeEnabled());
    await user.click(within(dialog).getByRole("button", { name: "Confirmar aceite" }));
    await waitFor(() => expect(posts("/acceptance")).toHaveLength(2));
    expect((posts("/acceptance")[1]!.body as Record<string, unknown>).contentSha256).toBe(NEW_HASH);
  });

  it("assinatura tem alternativa por teclado", async () => {
    const user = userEvent.setup();
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Registrar aceite do cliente" }));
    const dialog = await screen.findByRole("dialog", { name: "Aceite do cliente" });
    await within(dialog).findByText("R$ 313,37");
    // O traço é o padrão, mas sem traço não dá para confirmar, e a alternativa por teclado está a um Tab do campo.
    const sign = within(dialog).getByRole("radio", { name: "Assinar na tela" });
    const typed = within(dialog).getByRole("radio", { name: "Digitar nome como aceite" });
    expect(sign).toBeChecked();
    await user.type(within(dialog).getByLabelText("Nome de quem aceita"), "Maria Souza");
    expect(within(dialog).getByRole("button", { name: "Confirmar aceite" })).toBeDisabled();
    typed.focus();
    await user.keyboard(" ");
    expect(typed).toBeChecked();
    expect(within(dialog).queryByLabelText("Área para assinar com o dedo ou o mouse")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Confirmar aceite" })).toBeEnabled();
  });

  it("técnico não vê Faturar", async () => {
    fake.orders = [makeOrder({ status: "concluida", acceptance: null })];
    renderDetail({ denyActions: [["service_orders", "approve"]] });
    await screen.findByRole("heading", { level: 1, name: "OS-000001" });
    expect(screen.queryByRole("button", { name: "Faturar" })).toBeNull();
    expect(screen.queryByText(/Faturar/u)).toBeNull();
  });

  it("quem pode aprovar vê Faturar, com a prévia do servidor e o previewHash na confirmação", async () => {
    const user = userEvent.setup();
    fake.orders = [makeOrder({ status: "concluida" })];
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Faturar" }));
    const dialog = await screen.findByRole("dialog", { name: "Faturar a ordem de serviço" });
    expect(await within(dialog).findByText("R$ 313,37")).toBeInTheDocument();
    // Parcelas estimadas pelo servidor (a tela não divide o total).
    expect(within(dialog).getByText("R$ 156,69")).toBeInTheDocument();
    expect(within(dialog).getByText("R$ 156,68")).toBeInTheDocument();
    expect(within(dialog).getByText(/estimadas/iu)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Confirmar faturamento" }));
    await waitFor(() => expect(posts("/billing")).toHaveLength(1));
    const sent = posts("/billing")[0]!.body as Record<string, unknown>;
    expect(sent.previewHash).toBe(BILL_HASH);
    expect(typeof sent.idempotencyKey === "string" && sent.idempotencyKey.length >= 16).toBe(true);
    const link = await within(dialog).findByRole("link", { name: /Ver a venda/u });
    expect(link).toHaveAttribute("href", `/dashboard/vendas?documento=${SALE_ID}`);
  });

  it("item de serviço sem catálogo: mostra o erro do servidor no faturamento", async () => {
    const user = userEvent.setup();
    fake.orders = [makeOrder({ status: "concluida" })];
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/billing`, () => {
      throw apiError(422, "SERVICE_ORDER_BILLING_ITEM_WITHOUT_PRODUCT", "Um serviço da ordem de serviço não está ligado a um serviço do catálogo, e a venda (e a nota) precisam dele. Cadastre a OS com o serviço do catálogo.");
    });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Faturar" }));
    const dialog = await screen.findByRole("dialog", { name: "Faturar a ordem de serviço" });
    await user.click(await within(dialog).findByRole("button", { name: "Confirmar faturamento" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("não está ligado a um serviço do catálogo");
  });

  it("OS cancelada não oferece Faturar e diz para abrir outra OS", async () => {
    fake.orders = [makeOrder({ status: "cancelada", cancelReason: "Cliente desistiu" })];
    renderDetail();
    await screen.findByRole("heading", { level: 1, name: "OS-000001" });
    expect(screen.queryByRole("button", { name: "Faturar" })).toBeNull();
    expect(screen.getByText(/Abra outra OS/u)).toBeInTheDocument();
    expect(screen.getByText(/Cliente desistiu/u)).toBeInTheDocument();
  });

  it("o servidor recusa a prévia de OS cancelada (SERVICE_ORDER_NOT_BILLABLE): a mensagem aparece com 'Abra outra OS'", async () => {
    const user = userEvent.setup();
    fake.orders = [makeOrder({ status: "concluida" })];
    fake.forced.set(`GET /api/service-orders/${ORDER_ID}/billing/preview`, () => {
      throw apiError(409, "SERVICE_ORDER_NOT_BILLABLE", "Só a ordem de serviço concluída é faturada. Conclua a OS (ou, se foi cancelada, abra outra) e tente de novo.");
    });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Faturar" }));
    const dialog = await screen.findByRole("dialog", { name: "Faturar a ordem de serviço" });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Só a ordem de serviço concluída é faturada");
    expect(within(dialog).getByText(/Abra outra OS/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar faturamento" })).toBeNull();
  });

  it("OS faturada mostra o link para a venda e a nota", async () => {
    fake.orders = [makeOrder({ status: "faturada" })];
    fake.billing = makeBilling({ status: "faturada", billedSale: { id: SALE_ID, number: 41, status: "confirmada", totalCents: 31337 } });
    renderDetail();
    const link = await screen.findByRole("link", { name: /Ver a venda 41 e a nota/u });
    expect(link).toHaveAttribute("href", `/dashboard/vendas?documento=${SALE_ID}`);
  });

  it("foto acima de 10 MiB avisa antes de enviar", async () => {
    const user = userEvent.setup();
    renderDetail();
    const input = await screen.findByLabelText("Tirar ou escolher foto");
    expect(input).toHaveAttribute("accept", "image/*");
    expect(input).toHaveAttribute("capture", "environment");
    await user.upload(input, photo(10 * 1024 * 1024 + 1));
    expect(await screen.findByRole("alert")).toHaveTextContent(/10 MiB/u);
    expect(posts("/photos")).toHaveLength(0);
  });

  it("foto dentro do limite é enviada em base64 e aparece na lista", async () => {
    const user = userEvent.setup();
    renderDetail();
    await user.upload(await screen.findByLabelText("Tirar ou escolher foto"), photo(2048));
    await waitFor(() => expect(posts("/photos")).toHaveLength(1));
    const sent = posts("/photos")[0]!.body as Record<string, unknown>;
    expect(sent.mimeType).toBe("image/jpeg");
    expect(typeof sent.contentBase64).toBe("string");
    expect(await screen.findByRole("list", { name: "Fotos da ordem de serviço" })).toBeInTheDocument();
  });

  it("390 px sem rolagem horizontal", async () => {
    setViewport(390);
    renderDetail();
    const list = await screen.findByRole("list", { name: "Itens da ordem de serviço" });
    expect(screen.queryByRole("table")).toBeNull();
    const card = within(list).getByRole("article", { name: "Cabo flat 14 pol." });
    expect(within(card).getByText("R$ 99,99")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Registrar aceite do cliente" })).toBeInTheDocument();
  });

  it("sem permissão para ver, mostra o estado de acesso negado; erro do servidor tem 'Tentar de novo'", async () => {
    const forbidden = renderDetail({ deny: ["service_orders"] });
    expect(await screen.findByText(/não inclui as ordens de serviço/u)).toBeInTheDocument();
    forbidden.unmount();

    fake.forced.set(`GET /api/service-orders/${ORDER_ID}`, () => { throw apiError(500, "INTERNAL", "Falha SINTETICA."); });
    renderDetail();
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("OS inexistente mostra 'não encontrada' com o caminho de volta", async () => {
    fake.orders = [];
    renderDetail();
    expect(await screen.findByRole("heading", { name: "Ordem de serviço não encontrada" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Voltar para as ordens de serviço" })).toHaveAttribute("href", "/dashboard/ordens-de-servico");
  });

  it("cancelar a OS pede o motivo e manda a versão", async () => {
    const user = userEvent.setup();
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Cancelar OS" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar a ordem de serviço" });
    expect(within(dialog).getByRole("button", { name: "Cancelar a OS" })).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Motivo do cancelamento"), "Cliente desistiu do conserto");
    await user.click(within(dialog).getByRole("button", { name: "Cancelar a OS" }));
    await waitFor(() => expect(posts("/cancel")).toHaveLength(1));
    expect(posts("/cancel")[0]!.body).toMatchObject({ reason: "Cliente desistiu do conserto", expectedVersion: 3 });
  });

  it("Iniciar execução muda o estado com a versão da tela", async () => {
    const user = userEvent.setup();
    fake.orders = [makeOrder({ status: "aberta", version: 5 })];
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Iniciar execução" }));
    await waitFor(() => expect(posts("/transition")).toHaveLength(1));
    expect(posts("/transition")[0]!.body).toMatchObject({ to: "em_execucao", expectedVersion: 5 });
  });

  it("a linha do tempo mostra os eventos do servidor", async () => {
    renderDetail();
    const timeline = await screen.findByRole("list", { name: "Linha do tempo da ordem de serviço" });
    expect(within(timeline).getAllByRole("listitem")).toHaveLength(2);
  });

  it("G-06: voltar para a execução duas vezes com o mesmo motivo: o campo abre vazio e cada envio leva chave nova", async () => {
    const user = userEvent.setup();
    fake.orders = [makeOrder({ status: "aguardando_aceite", version: 3 })];
    renderDetail();
    const reason = "Faltou trocar o cabo flat";
    const goBack = async () => {
      await user.click(await screen.findByRole("button", { name: "Voltar para execução" }));
      const dialog = await screen.findByRole("dialog", { name: "Voltar para a execução" });
      expect(within(dialog).getByLabelText("Motivo")).toHaveValue("");
      await user.type(within(dialog).getByLabelText("Motivo"), reason);
      await user.click(within(dialog).getByRole("button", { name: "Voltar para execução" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    await goBack();
    await user.click(await screen.findByRole("button", { name: "Aguardar aceite" }));
    await waitFor(() => expect(posts("/transition")).toHaveLength(2));
    await goBack();
    await waitFor(() => expect(posts("/transition")).toHaveLength(3));
    const sent = posts("/transition").map((call) => call.body as { to: string; reason?: string; expectedVersion: number; idempotencyKey: string });
    expect(sent.map((body) => body.to)).toEqual(["em_execucao", "aguardando_aceite", "em_execucao"]);
    expect(sent[0]!.reason).toBe(reason);
    expect(sent[2]!.reason).toBe(reason);
    expect(sent[2]!.expectedVersion).toBe(5);
    expect(sent[2]!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey);
  });

  it("P-b: o detalhe mostra o nome do técnico, nunca o id", async () => {
    const view = renderDetail();
    const summary = await screen.findByRole("region", { name: "Resumo" });
    expect(within(summary).getByText("Lucas Pereira")).toBeInTheDocument();
    expect(within(summary).queryByText("membro-tecnico-lucas")).toBeNull();
    view.unmount();

    fake.orders = [makeOrder({ technicianMemberId: "aaaaaaaa-1111-4000-8000-000000000077", technicianName: undefined })];
    const unnamed = renderDetail();
    const second = await screen.findByRole("region", { name: "Resumo" });
    expect(within(second).queryByText(/aaaaaaaa-1111/u)).toBeNull();
    expect(within(second).getByText("Nome do técnico indisponível")).toBeInTheDocument();
    unnamed.unmount();

    fake.orders = [makeOrder({ technicianMemberId: null, technicianName: null })];
    renderDetail();
    const third = await screen.findByRole("region", { name: "Resumo" });
    expect(within(third).getByText("Sem técnico")).toBeInTheDocument();
  });

  it("G-19: falha ao buscar a venda da OS faturada mostra o erro e 'Tentar de novo', não 'Procurando' para sempre", async () => {
    const user = userEvent.setup();
    fake.orders = [makeOrder({ status: "faturada" })];
    let failing = true;
    fake.forced.set(`GET /api/service-orders/${ORDER_ID}/billing/preview`, () => {
      if (failing) throw apiError(500, "INTERNAL", "Falha SINTETICA.");
      return { success: true, data: makeBilling({ status: "faturada", billedSale: { id: SALE_ID, number: 41, status: "confirmada", totalCents: 31337 } }) };
    });
    renderDetail();
    const section = await screen.findByRole("region", { name: "Faturamento" });
    expect(await within(section).findByText(/Não foi possível encontrar a venda desta OS/u)).toBeInTheDocument();
    expect(within(section).queryByText(/Procurando a venda/u)).toBeNull();
    failing = false;
    await user.click(within(section).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(section).findByRole("link", { name: /Ver a venda 41 e a nota/u })).toBeInTheDocument();
  });

  it("P-c: o detalhe tem o painel das peças no estoque", async () => {
    renderDetail();
    expect(await screen.findByRole("region", { name: "Peças no estoque" })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade em tela larga, estreita e nos diálogos", async () => {
    const user = userEvent.setup();
    const wide = renderDetail();
    await screen.findByRole("table", { name: "Itens da ordem de serviço" });
    await expectNoAxeViolations(wide.container);
    await user.click(screen.getByRole("button", { name: "Registrar aceite do cliente" }));
    const dialog = await screen.findByRole("dialog", { name: "Aceite do cliente" });
    await within(dialog).findByText("R$ 313,37");
    await expectNoAxeViolations(document.body);
    fireEvent.keyDown(dialog, { key: "Escape" });
    wide.unmount();

    setViewport(390);
    const narrow = renderDetail();
    await screen.findByRole("list", { name: "Itens da ordem de serviço" });
    await expectNoAxeViolations(narrow.container);
  });
});
