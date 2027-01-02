import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { makeIssued, makePreview } from "@/features/fiscal/issue/issue-test-support";
import { callsTo, newServer, salesRoutes, type FakeSalesServer } from "./g5-fake-server";
import { makeDoc, makeSale, renderSalesPage } from "./g5-test-utils";
import { SalesDocumentDetail } from "./SalesDocumentDetail";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
let server: FakeSalesServer;

function renderDetail(id: string, extra: Partial<Parameters<typeof SalesDocumentDetail>[0]> = {}) {
  const props = { documentId: id, onOpenChange: vi.fn(), onOpenDocument: vi.fn(), onEdit: vi.fn(), ...extra };
  return { ...renderSalesPage(<SalesDocumentDetail {...props} />), props };
}

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  server = newServer({
    docs: [
      makeDoc(),
      makeSale(),
      makeDoc({ id: "pedido-1", kind: "pedido", number: 3, status: "aberto", validUntil: undefined }),
      makeDoc({ id: "orc-convertido", number: 9, status: "convertido" }),
      makeDoc({ id: "orc-desconto", number: 15, approvedDiscountBy: "gerente-1", discount: { type: "percentual", value: 1500 } }),
    ],
  });
  routeApi(mockedApi, salesRoutes(server));
});

describe("SalesDocumentDetail (F2-G5)", () => {
  it("orçamento aberto: converter, gerar pedido, enviar, editar e duplicar; sem cancelar", async () => {
    renderDetail("doc-orc-1");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    for (const name of ["Converter em venda", "Gerar pedido", "Enviar", "Editar", "Duplicar"]) {
      expect(within(panel).getByRole("button", { name })).toBeInTheDocument();
    }
    expect(within(panel).queryByRole("button", { name: /Cancelar/u })).not.toBeInTheDocument();
    expect(within(panel).getByText("Enviado")).toBeInTheDocument();
    expect(within(panel).getByText("Válido até 17/12/2026")).toBeInTheDocument();
  });

  it.each([["doc-venda-1", "Venda nº 40", "confirmada", "Cliente paga"], ["doc-venda-1", "Venda nº 40", "cancelada", "Total"]] as const)(
    "R27-D1: %s (%s) %s mostra o valor com o rótulo \"%s\"", async (id, title, status, label) => {
      server = newServer({ docs: [makeSale({ status })] });
      routeApi(mockedApi, salesRoutes(server));
      renderDetail(id);
      const panel = await screen.findByRole("dialog", { name: title });
      const items = within(panel).getByRole("region", { name: "Itens" });
      expect(items).toHaveTextContent(new RegExp(`${label}R\\$\\s90,00$`, "u"));
      if (status === "cancelada") expect(items).not.toHaveTextContent("Cliente paga");
    });

  it("orçamento convertido: só duplicar, com explicação", async () => {
    renderDetail("orc-convertido");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 9" });
    expect(within(panel).queryByRole("button", { name: "Converter em venda" })).not.toBeInTheDocument();
    expect(within(panel).getByText(/Este orçamento já virou venda ou pedido/u)).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Duplicar" })).toBeInTheDocument();
  });

  it("pedido aberto: faturar e cancelar; faturar abre a venda criada", async () => {
    const user = userEvent.setup();
    const { props } = renderDetail("pedido-1");
    const panel = await screen.findByRole("dialog", { name: "Pedido nº 3" });
    expect(within(panel).getByRole("button", { name: "Cancelar pedido" })).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Faturar pedido" }));
    await waitFor(() => expect(props.onOpenDocument).toHaveBeenCalledWith(expect.stringMatching(/^doc-venda-/u)));
  });

  it("venda: duplicar vira orçamento novo e abre a cópia", async () => {
    const user = userEvent.setup();
    const { props } = renderDetail("doc-venda-1");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
    expect(within(panel).queryByRole("button", { name: "Editar" })).not.toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Duplicar" }));
    await waitFor(() => expect(props.onOpenDocument).toHaveBeenCalledWith(expect.stringMatching(/^doc-copia-/u)));
    expect(callsTo(server, "POST", /\/duplicate$/u)[0]?.body).toMatchObject({ idempotencyKey: expect.any(String) });
  });

  it("desconto acima da alçada na conversão: mensagem 'Peça aprovação'", async () => {
    accessState.options = { denyActions: [["sales", "approve"]] };
    server.overrides.set("POST /api/sales/documents/doc-orc-1/convert", () => {
      throw apiError(403, "SALES_DISCOUNT_APPROVAL_REQUIRED", "O desconto passa do limite do seu perfil.", { maxDiscountBp: 1000 });
    });
    const user = userEvent.setup();
    renderDetail("doc-orc-1");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    await user.click(within(panel).getByRole("button", { name: "Converter em venda" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("O desconto passa do limite do seu perfil.");
    expect(alert).toHaveTextContent("Peça aprovação a quem aprova descontos (até 10 % você pode dar sozinho).");
  });

  it("duplicar sem poder aprovar o desconto: diz o que fazer e não abre cópia nenhuma", async () => {
    accessState.options = { denyActions: [["sales", "approve"]] };
    server.overrides.set("POST /api/sales/documents/orc-desconto/duplicate", () => {
      throw apiError(403, "SALES_DISCOUNT_APPROVAL_REQUIRED", "A aprovação dele não vale para a cópia.", { maxDiscountBp: 1000 });
    });
    const user = userEvent.setup();
    const { props } = renderDetail("orc-desconto");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 15" });
    await user.click(within(panel).getByRole("button", { name: "Duplicar" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("A aprovação dele não vale para a cópia.");
    expect(alert).toHaveTextContent("Peça aprovação a quem aprova descontos");
    expect(props.onOpenDocument).not.toHaveBeenCalled();
  });

  it("R27: imposto por fora: mostra preço, impostos e total antes de confirmar, e só repete com o total que a pessoa viu", async () => {
    let calls = 0;
    server.overrides.set("POST /api/sales/documents/doc-orc-1/convert", () => {
      calls += 1;
      if (calls > 1) return { data: makeSale() };
      throw apiError(409, "SALES_TOTAL_CHANGED", "Confira o total com o cliente antes de confirmar.", { agreedCents: 100_000, taxesOnTopCents: 8_610, totalCents: 108_610 });
    });
    const user = userEvent.setup();
    const { props } = renderDetail("doc-orc-1");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    await user.click(within(panel).getByRole("button", { name: "Converter em venda" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("Preço combinadoR$ 1.000,00Impostos por foraR$ 86,10Cliente pagaR$ 1.086,10");
    await user.click(within(alert).getByRole("button", { name: "Confirmar por R$ 1.086,10" }));
    await waitFor(() => expect(props.onOpenDocument).toHaveBeenCalled());
    const [first, second] = callsTo(server, "POST", /\/convert$/u);
    expect(first?.body).not.toHaveProperty("expectedTotalCents");
    expect(second?.body).toMatchObject({ expectedTotalCents: 108_610, idempotencyKey: (first?.body as { idempotencyKey: string }).idempotencyKey });
  });

  it("R27: orçamento de cliente sem tipo de comprador: a conversão pergunta, leva ao cadastro em outra aba e funciona depois da resposta", async () => {
    let answered = false;
    server.overrides.set("POST /api/sales/documents/doc-orc-1/convert", () => {
      if (answered) return { data: makeSale() };
      throw apiError(422, "PUBLIC_BUYER_UNCONFIRMED", "O cadastro deste cliente não diz se ele é particular ou órgão público.", { reasons: [] });
    });
    const user = userEvent.setup();
    const { props } = renderDetail("doc-orc-1");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    await user.click(within(panel).getByRole("button", { name: "Converter em venda" }));
    const link = within(await within(panel).findByRole("alert")).getByRole("link", { name: "Abrir o cadastro do cliente (nova aba)" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("href")).toMatch(/^\/dashboard\/contatos\?registro=.+/u);
    answered = true;
    await user.click(within(panel).getByRole("button", { name: "Converter em venda" }));
    await waitFor(() => expect(props.onOpenDocument).toHaveBeenCalled());
  });

  it("R27: o detalhe separa os impostos por fora do preço", async () => {
    server = newServer({ docs: [makeDoc({ id: "orc-imposto", number: 21, totals: { itemsCents: 100_000, discountCents: 0, freightCents: 0, otherCostsCents: 0, taxesOnTopCents: 8_610, totalCents: 108_610 } })] });
    routeApi(mockedApi, salesRoutes(server));
    renderDetail("orc-imposto");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 21" });
    expect(within(panel).getByText("Impostos por fora").nextElementSibling).toHaveTextContent("R$ 86,10");
  });

  it("R-R27-B6-04: preço do serviço sem conta exata: o aviso e o detalhe falam em ajuste de centavo, não em imposto", async () => {
    server.overrides.set("POST /api/sales/documents/doc-orc-1/convert", () => {
      throw apiError(409, "SALES_TOTAL_CHANGED", "Confira o total com o cliente antes de confirmar.", { agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199 });
    });
    const user = userEvent.setup();
    const { unmount } = renderDetail("doc-orc-1");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    await user.click(within(panel).getByRole("button", { name: "Converter em venda" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent(/Preço combinadoR\$\s32,00Ajuste de centavo da nota-R\$\s0,01Cliente pagaR\$\s31,99/u);
    expect(alert).not.toHaveTextContent("Impostos por fora");
    unmount();
    server = newServer({ docs: [makeDoc({ id: "orc-centavo", number: 22, totals: { itemsCents: 3_200, discountCents: 0, freightCents: 0, otherCostsCents: 0, taxesOnTopCents: -1, totalCents: 3_199 } })] });
    routeApi(mockedApi, salesRoutes(server));
    renderDetail("orc-centavo");
    const detalhe = await screen.findByRole("dialog", { name: "Orçamento nº 22" });
    expect(within(detalhe).getByText("Ajuste de centavo da nota").nextElementSibling).toHaveTextContent(/-R\$\s0,01/u);
    expect(within(detalhe).queryByText("Impostos por fora")).toBeNull();
  });

  it("desconto já aprovado aparece no detalhe", async () => {
    renderDetail("orc-desconto");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 15" });
    expect(within(panel).getByText(/Desconto aprovado por quem aprova vendas, só para este cliente.*duplicar pede nova aprovação/u)).toBeInTheDocument();
  });

  it("sem sales.edit: nada de editar, converter nem cancelar", async () => {
    accessState.options = { denyActions: [["sales", "edit"], ["sales", "create"]] };
    renderDetail("doc-orc-1");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    expect(within(panel).queryByRole("button", { name: "Converter em venda" })).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Editar" })).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Duplicar" })).not.toBeInTheDocument();
  });

  it("documento inexistente ou de outro vendedor (404): estado claro, sem botões", async () => {
    renderDetail("nao-existe");
    const panel = await screen.findByRole("dialog", { name: "Documento" });
    expect(await within(panel).findByText("Documento não encontrado.")).toBeInTheDocument();
  });

  it("'Editar' chama onEdit com o id", async () => {
    const user = userEvent.setup();
    const { props } = renderDetail("doc-orc-1");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    await user.click(within(panel).getByRole("button", { name: "Editar" }));
    expect(props.onEdit).toHaveBeenCalledWith("doc-orc-1");
  });
});

describe("SalesDocumentDetail — emitir nota (F4-I3)", () => {
  it("venda confirmada tem 'Emitir nota'; orçamento e pedido não", async () => {
    const { unmount } = renderDetail("doc-venda-1");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
    expect(await within(panel).findByRole("button", { name: "Emitir nota" })).toBeInTheDocument();
    expect(callsTo(server, "GET", /\/api\/sales\/doc-venda-1\/fiscal-documents$/u)).toHaveLength(1);
    unmount();
    renderDetail("doc-orc-1");
    const quote = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    await within(quote).findByText("Arroz 5 kg");
    expect(within(quote).queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
    expect(callsTo(server, "GET", /\/api\/sales\/doc-orc-1\/fiscal-documents$/u)).toHaveLength(0);
  });

  it("venda com nota viva mostra a nota ligada e esconde 'Emitir nota'", async () => {
    server.fiscalDocuments = [makeIssued({ origin: { kind: "venda", id: "doc-venda-1" } })];
    renderDetail("doc-venda-1");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
    const note = await within(panel).findByRole("group", { name: "Nota fiscal ligada" });
    expect(within(note).getByText("NF-e nº 123 · série 1")).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("venda cancelada não oferece 'Emitir nota'", async () => {
    server.docs.push(makeSale({ id: "venda-cancelada", number: 41, status: "cancelada" }));
    renderDetail("venda-cancelada");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 41" });
    await within(panel).findByText("Arroz 5 kg");
    await waitFor(() => expect(callsTo(server, "GET", /\/venda-cancelada\/fiscal-documents$/u)).toHaveLength(1));
    expect(within(panel).queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("venda que nasceu no PDV ou no contrato manda emitir pela origem", async () => {
    server.docs.push(makeSale({ id: "venda-pdv", number: 42, origin: "pdv" }));
    renderDetail("venda-pdv");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 42" });
    expect(await within(panel).findByText(/Esta venda nasceu no PDV/u)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("venda nascida de um orçamento do caixa emite por aqui, no modelo que o servidor indica", async () => {
    server.docs.push(makeSale({ id: "venda-orcamento", number: 43, origin: "pdv", sourceDocumentId: "doc-orcamento-9" }));
    server.overrides.set("GET /api/sales/venda-orcamento/fiscal-documents", () => ({ success: true, data: { documents: [], live: [], groups: [
      { group: "produto", types: ["nfce", "nfe"], itemCount: 1, items: [{ itemId: "i-1", description: "Arroz 5 kg" }], live: null }] } }));
    server.overrides.set("POST /api/sales/venda-orcamento/fiscal-documents/preview", () => ({ success: true, data: { preview: makePreview() } }));
    const user = userEvent.setup();
    renderDetail("venda-orcamento");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 43" });
    await user.click(await within(panel).findByRole("button", { name: "Emitir nota" }));
    expect(await screen.findByRole("dialog", { name: /Emitir NFC-e/u })).toBeInTheDocument();
    expect(panel).not.toHaveTextContent(/nasceu no PDV/u);
  });

  it("sem fiscal.create não há 'Emitir nota'", async () => {
    accessState.options = { denyActions: [["fiscal", "create"]] };
    renderDetail("doc-venda-1");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
    await within(panel).findByText("Arroz 5 kg");
    await waitFor(() => expect(callsTo(server, "GET", /\/doc-venda-1\/fiscal-documents$/u)).toHaveLength(1));
    expect(within(panel).queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("'Emitir nota' abre a prévia do servidor com os itens da venda pelo nome", async () => {
    server.overrides.set("POST /api/sales/doc-venda-1/fiscal-documents/preview", () => ({ success: true, data: { preview: makePreview() } }));
    const user = userEvent.setup();
    renderDetail("doc-venda-1");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
    await user.click(await within(panel).findByRole("button", { name: "Emitir nota" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    const items = await within(dialog).findByRole("list", { name: "Itens da nota" });
    expect(within(items).getByText("Arroz 5 kg")).toBeInTheDocument();
  });
});

describe("SalesDocumentDetail — venda sem nota por aqui (PEND-226)", () => {
  const MARKS = "GET /api/fiscal/v2/sale-note-marks";
  const BUTTON = "Esta venda não vai ter nota por aqui";
  const mark = (extra: Record<string, unknown> = {}) => ({
    id: "m-1", salesDocumentId: "doc-venda-1", posSaleId: null, kind: "outro_sistema", reason: "Emitida no sistema antigo", documentNumber: "987", accessKey: null,
    createdBy: "u1", createdByName: "Ana SINTETICA", createdAt: "2026-12-26T15:00:00.000Z", undoneBy: null, undoneByName: null, undoneAt: null, undoneReason: null, ...extra,
  });
  const marks = (list: () => unknown[]) => server.overrides.set(MARKS, () => ({ success: true, data: { marks: list() } }));
  const open = async (id = "doc-venda-1", number = 40) => {
    renderDetail(id);
    return screen.findByRole("dialog", { name: `Venda nº ${number}` });
  };

  it("venda cancelada depois de marcada: o histórico continua à vista, sem marcar nem desfazer", async () => {
    marks(() => [mark(), mark({ id: "m-0", reason: "Marcada antes, por engano", undoneBy: "u1", undoneByName: "Ana SINTETICA", undoneAt: "2026-12-26T16:00:00.000Z", undoneReason: "Venda errada" })]);
    server.docs.find((item) => item.id === "doc-venda-1")!.status = "cancelada";
    const panel = await open();
    const group = await within(panel).findByRole("group", { name: "Venda sem nota por aqui" });
    expect(group).toHaveTextContent(/Antes de ser cancelada, esta venda foi marcada como sem nota por aqui.*Emitida no sistema antigo.*Marcada por Ana SINTETICA/u);
    expect(within(panel).getByText("Marcações desfeitas (1)")).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Desfazer a marcação" })).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
  });

  it("marca com o porquê e o motivo; a tela passa a dizer quem marcou, quando e por quê", async () => {
    let saved: unknown[] = [];
    marks(() => saved);
    server.overrides.set("POST /api/fiscal/v2/sale-note-marks", () => { saved = [mark()]; return { success: true, data: { mark: mark() } }; });
    const user = userEvent.setup();
    const panel = await open();
    await user.click(await within(panel).findByRole("button", { name: BUTTON }));
    const dialog = await screen.findByRole("dialog", { name: "A venda 40 não vai ter nota pelo DZ23" });
    await user.click(within(dialog).getByRole("button", { name: "Marcar a venda" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Escolha por que a venda não vai ter nota pelo DZ23.");
    await user.selectOptions(within(dialog).getByLabelText("Por que não vai ter nota"), "outro_sistema");
    await user.type(within(dialog).getByLabelText("Número da nota (opcional)"), "987");
    await user.type(within(dialog).getByLabelText("Motivo"), "Emitida no sistema antigo");
    await user.click(within(dialog).getByRole("button", { name: "Marcar a venda" }));
    const section = await within(panel).findByRole("group", { name: "Venda sem nota por aqui" });
    expect(section).toHaveTextContent(/Nota emitida por outro sistema.*Emitida no sistema antigo.*Número da nota: 987.*Marcada por Ana SINTETICA em 26\/12\/2026/u);
    expect(within(panel).queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
    expect(callsTo(server, "GET", /sale-note-marks$/u)[0]?.query).toEqual({ source: "vendas", saleId: "doc-venda-1" });
    expect(callsTo(server, "POST", /sale-note-marks$/u).map((call) => call.body)).toEqual([{ source: "vendas", saleId: "doc-venda-1", kind: "outro_sistema", reason: "Emitida no sistema antigo", documentNumber: "987" }]);
  });

  it("desfaz com motivo: o botão de marcar volta e a marcação desfeita fica no histórico", async () => {
    let saved = [mark()];
    marks(() => saved);
    server.overrides.set("POST /api/fiscal/v2/sale-note-marks/m-1/undo", () => {
      saved = [mark({ undoneBy: "u2", undoneByName: "Bia SINTETICA", undoneAt: "2026-12-26T16:00:00.000Z", undoneReason: "A nota sai por aqui" })];
      return { success: true, data: { mark: saved[0] } };
    });
    const user = userEvent.setup();
    const panel = await open();
    await user.click(await within(panel).findByRole("button", { name: "Desfazer a marcação" }));
    const dialog = await screen.findByRole("dialog", { name: "Desfazer a marcação da venda 40" });
    await user.type(within(dialog).getByLabelText("Motivo"), "A nota sai por aqui");
    await user.click(within(dialog).getByRole("button", { name: "Desfazer a marcação" }));
    expect(await within(panel).findByRole("button", { name: BUTTON })).toBeInTheDocument();
    expect(callsTo(server, "POST", /\/undo$/u).map((call) => call.body)).toEqual([{ reason: "A nota sai por aqui" }]);
    await user.click(within(panel).getByText("Marcações desfeitas (1)"));
    expect(within(panel).getByRole("list", { name: "Marcações desfeitas" })).toHaveTextContent(/Emitida no sistema antigo.*Desfeita por Bia SINTETICA em 26\/12\/2026.*A nota sai por aqui/u);
  });

  it("outra pessoa marcou antes: a recusa do servidor aparece e a tela mostra a marcação que está valendo", async () => {
    let saved: unknown[] = [];
    marks(() => saved);
    server.overrides.set("POST /api/fiscal/v2/sale-note-marks", () => { saved = [mark()]; throw apiError(409, "SALE_NOTE_MARK_ALREADY_MARKED", "Esta venda já está marcada. Atualize a lista; para mudar, desfaça a marcação e marque de novo."); });
    const user = userEvent.setup();
    const panel = await open();
    await user.click(await within(panel).findByRole("button", { name: BUTTON }));
    const dialog = await screen.findByRole("dialog", { name: /A venda 40/u });
    await user.selectOptions(within(dialog).getByLabelText("Por que não vai ter nota"), "dispensada");
    await user.type(within(dialog).getByLabelText("Motivo"), "Conferido com o contador");
    await user.click(within(dialog).getByRole("button", { name: "Marcar a venda" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Esta venda já está marcada.");
    await user.click(within(dialog).getByRole("button", { name: "Voltar" }));
    expect(await within(panel).findByRole("button", { name: "Desfazer a marcação" })).toBeInTheDocument();
  });

  it("permissão: quem só vê notas lê a marcação sem botão; quem não vê notas nem consulta; quem só vê os próprios registros não vê nada", async () => {
    marks(() => [mark()]);
    accessState.options = { denyActions: [["fiscal", "approve"]] };
    const first = renderDetail("doc-venda-1");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
    expect(await within(panel).findByRole("group", { name: "Venda sem nota por aqui" })).toHaveTextContent("Emitida no sistema antigo");
    expect(within(panel).queryByRole("button", { name: "Desfazer a marcação" })).not.toBeInTheDocument();
    marks(() => []);
    first.unmount();
    const second = renderDetail("doc-venda-1");
    await waitFor(() => expect(callsTo(server, "GET", /sale-note-marks$/u)).toHaveLength(2));
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
    second.unmount();

    accessState.options = { deny: ["fiscal"] };
    const third = renderDetail("doc-venda-1");
    await within(await screen.findByRole("dialog", { name: "Venda nº 40" })).findByText("Arroz 5 kg");
    expect(callsTo(server, "GET", /sale-note-marks$/u)).toHaveLength(2);
    third.unmount();

    accessState.options = {};
    server.overrides.set(MARKS, () => { throw apiError(403, "ACCESS_OWN_ONLY", "Você só vê os seus registros."); });
    const own = await open();
    await waitFor(() => expect(callsTo(server, "GET", /sale-note-marks$/u)).toHaveLength(3));
    await within(own).findByRole("button", { name: "Emitir nota" });
    expect(within(own).queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
    expect(within(own).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("não oferece marcar com nota valendo, em processamento, venda cancelada ou orçamento; com nota só de teste, oferece", async () => {
    server.docs.push(makeSale({ id: "venda-cancelada", number: 41, status: "cancelada" }));
    for (const note of [{ legallyValid: true, environment: "producao" as const }, { status: "processando" as const }]) {
      server.fiscalDocuments = [makeIssued({ origin: { kind: "venda", id: "doc-venda-1" }, ...note })];
      const { unmount } = renderDetail("doc-venda-1");
      const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
      await within(panel).findByRole("group", { name: "Nota fiscal ligada" });
      expect(within(panel).queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
      unmount();
    }
    const before = callsTo(server, "GET", /sale-note-marks$/u).length;
    for (const [id, name] of [["venda-cancelada", "Venda nº 41"], ["doc-orc-1", "Orçamento nº 12"]] as const) {
      const { unmount } = renderDetail(id);
      const panel = await screen.findByRole("dialog", { name });
      await within(panel).findByText("Arroz 5 kg");
      expect(within(panel).queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
      unmount();
    }
    // A venda cancelada só lê o histórico das marcações; o orçamento nem consulta.
    expect(callsTo(server, "GET", /sale-note-marks$/u)).toHaveLength(before + 1);
    server.fiscalDocuments = [makeIssued({ origin: { kind: "venda", id: "doc-venda-1" } })];
    expect(await within(await open()).findByRole("button", { name: BUTTON })).toBeInTheDocument();
  });

  it("falha ao ler a marcação: diz o que houve e tenta de novo, sem oferecer marcar às cegas", async () => {
    let fail = true;
    server.overrides.set(MARKS, () => { if (fail) throw apiError(500, "INTERNAL_ERROR", "Falha SINTETICA."); return { success: true, data: { marks: [] } }; });
    const user = userEvent.setup();
    const panel = await open();
    const retry = await within(panel).findByRole("button", { name: "Tentar de novo" });
    expect(panel).toHaveTextContent("Não foi possível ver se a venda está marcada como sem nota por aqui.");
    expect(within(panel).queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
    fail = false;
    await user.click(retry);
    expect(await within(panel).findByRole("button", { name: BUTTON })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade, marcada e com histórico, em tela larga e em 390 px", async () => {
    marks(() => [mark(), mark({ id: "m-0", undoneBy: "u2", undoneByName: null, undoneAt: "2026-12-25T16:00:00.000Z", undoneReason: "Engano SINTETICO" })]);
    for (const width of [1280, 390]) {
      setViewport(width);
      const { unmount } = renderDetail("doc-venda-1");
      const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
      await within(panel).findByRole("group", { name: "Venda sem nota por aqui" });
      await expectNoAxeViolations(panel);
      unmount();
    }
    setViewport(1280);
  });
});
