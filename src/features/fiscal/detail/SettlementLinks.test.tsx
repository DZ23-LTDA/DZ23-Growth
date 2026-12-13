import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { TITLE_DOC, detailRoutes, makeDetail, makeSettlementLink, newDetailFake, type DetailFake } from "./detail-test-support";
import { FiscalDocumentDetail } from "./FiscalDocumentDetail";
import { SettlementLinks } from "./SettlementLinks";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});

const mockedApi = apiMock(api);
let fake: DetailFake;

const PATH = () => `/api/fiscal/v2/documents/${fake.detail.id}/settlement-links`;
const renderBlock = () => renderFiscal(<SettlementLinks documentId={fake.detail.id} />, `/dashboard/fiscal/${fake.detail.id}`);

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  fake = newDetailFake(makeDetail());
  routeApi(mockedApi, detailRoutes(fake));
});

describe("SettlementLinks — bloco Recebimento (F4-I4, F4-H4)", () => {
  it("mostra bruto, retido por tributo, líquido esperado, recebido, diferença e a situação conferida", async () => {
    fake.settlementLinks = [makeSettlementLink()];
    renderBlock();
    const block = await screen.findByRole("region", { name: "Recebimento" });
    expect(within(block).getByRole("heading", { name: "Recebimento" })).toBeInTheDocument();
    const values = await within(block).findByRole("group", { name: "Valores do recebimento" });
    expect(values).toHaveTextContent(/Valor bruto\s*R\$\s*1\.000,00/u);
    expect(values).toHaveTextContent(/ISS retido\s*R\$\s*30,00/u);
    expect(values).toHaveTextContent(/IRRF retido\s*R\$\s*15,00/u);
    expect(within(values).queryByText(/PIS retido/u)).toBeNull();
    expect(values).toHaveTextContent(/Líquido esperado\s*R\$\s*955,00/u);
    expect(values).toHaveTextContent(/Recebido\s*R\$\s*955,00/u);
    expect(values).toHaveTextContent(/Diferença\s*R\$\s*0,00/u);
    expect(within(block).getByText("Conferido")).toBeInTheDocument();
    expect(within(block).getByText(/Recebido em 09\/12\/2026/u)).toBeInTheDocument();
    expect(within(block).getByRole("link", { name: "Ver o título no financeiro" })).toHaveAttribute("href", `/dashboard/financeiro?aba=receber&registro=${TITLE_DOC}`);
  });

  it("divergente: mostra a diferença que o servidor calculou e o motivo, sem recalcular", async () => {
    // Diferença propositalmente diferente de líquido − recebido: a tela mostra a do servidor.
    fake.settlementLinks = [makeSettlementLink({ state: "divergente", reason: "desconto_concedido", settledCents: 90000, discountCents: 5000, differenceCents: 5500 })];
    renderBlock();
    const block = await screen.findByRole("region", { name: "Recebimento" });
    await within(block).findByText("Divergente");
    expect(within(block).getByRole("group", { name: "Valores do recebimento" })).toHaveTextContent(/Diferença\s*R\$\s*55,00/u);
    expect(within(block).getByText(/Desconto concedido no recebimento/u)).toBeInTheDocument();
  });

  it("pendente: ainda não recebeu, e diz isso", async () => {
    fake.settlementLinks = [makeSettlementLink({ state: "pendente", settledCents: 0, differenceCents: 95500, settledOn: null, lastSettlementId: null })];
    renderBlock();
    const block = await screen.findByRole("region", { name: "Recebimento" });
    expect(await within(block).findByText("Pendente")).toBeInTheDocument();
    expect(within(block).getByText(/Ainda sem recebimento/u)).toBeInTheDocument();
  });

  it("retenção pendente de conferência vira aviso; nota sem título diz que não há título", async () => {
    fake.settlementLinks = [makeSettlementLink({ state: "pendente", reason: "retencao_pendente", withholdingPending: true, financeDocumentId: null, settledCents: 0, settledOn: null })];
    renderBlock();
    const block = await screen.findByRole("region", { name: "Recebimento" });
    expect(await within(block).findByText(/retenção pendente de conferência/iu)).toBeInTheDocument();
    expect(within(block).getByText(/ainda não tem título no financeiro/u)).toBeInTheDocument();
    expect(within(block).queryByRole("link")).toBeNull();
  });

  it("nota sem vínculo: explica que o título ainda não existe", async () => {
    renderBlock();
    expect(await screen.findByText(/Nenhum título do financeiro está ligado a esta nota ainda/u)).toBeInTheDocument();
  });

  it("perfil 'só os seus' (403 ACCESS_OWN_ONLY): o bloco nem aparece", async () => {
    fake.forced.set(`GET ${PATH()}`, () => { throw apiError(403, "ACCESS_OWN_ONLY", "Seu perfil vê só os seus registros."); });
    const view = renderBlock();
    // Enquanto espera o servidor o bloco mostra "Carregando"; com o 403 ele some por inteiro.
    expect(view.container.querySelector("section")).not.toBeNull();
    await waitFor(() => expect(view.container.querySelector("section")).toBeNull());
    expect(mockedApi.get.mock.calls.some((call) => call[0] === PATH())).toBe(true);
    expect(screen.queryByText(/Recebimento/u)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("versão do contrato desconhecida: aviso claro, sem valores", async () => {
    fake.forced.set(`GET ${PATH()}`, () => { throw apiError(409, "FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED", "Versão do contrato fiscal-financeiro desconhecida neste vínculo. Avise o suporte."); });
    renderBlock();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Recebimento indisponível");
    expect(alert).toHaveTextContent(/versão do vínculo com o financeiro/u);
    expect(screen.queryByRole("group", { name: "Valores do recebimento" })).toBeNull();
  });

  it("erro comum: mensagem e 'Tentar de novo'", async () => {
    const user = userEvent.setup();
    let fail = true;
    fake.forced.set(`GET ${PATH()}`, () => {
      if (fail) throw apiError(500, "INTERNAL", "Não foi possível ler o recebimento.");
      return { success: true, data: { fiscalDocumentId: fake.detail.id, links: [makeSettlementLink()] } };
    });
    renderBlock();
    expect(await screen.findByText("Não foi possível ler o recebimento.")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("group", { name: "Valores do recebimento" })).toBeInTheDocument();
  });

  it("aparece no detalhe da nota autorizada e não aparece na nota ainda sem autorização", async () => {
    fake.settlementLinks = [makeSettlementLink()];
    const view = renderFiscal(<FiscalDocumentDetail id={fake.detail.id} />, `/dashboard/fiscal/${fake.detail.id}`);
    expect(await screen.findByRole("region", { name: "Recebimento" })).toBeInTheDocument();
    view.unmount();

    vi.clearAllMocks();
    fake = newDetailFake(makeDetail({ status: "rejeitada", accessKey: null, number: null, series: null, protocol: null, authorizedAt: null }));
    routeApi(mockedApi, detailRoutes(fake));
    renderFiscal(<FiscalDocumentDetail id={fake.detail.id} />, `/dashboard/fiscal/${fake.detail.id}`);
    await screen.findByRole("heading", { name: "Dados da nota" });
    expect(screen.queryByRole("region", { name: "Recebimento" })).toBeNull();
    expect(mockedApi.get.mock.calls.some((call) => String(call[0]).endsWith("/settlement-links"))).toBe(false);
  });

  it("sem violações de acessibilidade, em tela larga e em 390 px", async () => {
    fake.settlementLinks = [makeSettlementLink({ state: "divergente", reason: "pago_a_mais", differenceCents: -500 }), makeSettlementLink({ financeDocumentId: null, withholdingPending: true, state: "pendente" })];
    const wide = renderBlock();
    await screen.findByText("Divergente");
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = renderBlock();
    await screen.findByText("Divergente");
    await expectNoAxeViolations(narrow.container);
  });
});
