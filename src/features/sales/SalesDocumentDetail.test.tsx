import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, routeApi } from "@/test/parties";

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
    expect(alert).toHaveTextContent("Preço combinadoR$ 1.000,00Impostos por foraR$ 86,10Total a cobrarR$ 1.086,10");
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
    expect(alert).toHaveTextContent(/Preço combinadoR\$\s32,00Ajuste de centavo da nota-R\$\s0,01Total a cobrarR\$\s31,99/u);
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
    expect(within(panel).getByText("Desconto aprovado por quem aprova vendas.")).toBeInTheDocument();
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
