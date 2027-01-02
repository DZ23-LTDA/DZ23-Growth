import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { FiscalPage } from "@/pages/FiscalPage";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { apiError, fiscalRoutes, makeBuyers, newFake, renderFiscal, type FakeFiscal } from "../test-utils";
import { buyersTexts } from "./texts";

import type { BuyerToIdentify } from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

/** R27 (REV-B6, achado 5): a faixa e a lista dos clientes que falta identificar antes da virada. Dados SINTETICOS. */
const mocked = apiMock(api);
const PATH = "/api/fiscal/v2/alerts/buyers-to-identify";
const OPEN = "/dashboard/fiscal?pendencia=tipo-de-comprador";
const REGION = "Clientes sem tipo de comprador";
const buyer = (n: number, extra: Partial<BuyerToIdentify> = {}): BuyerToIdentify => ({ partyId: `66666666-0000-4000-8000-${String(n).padStart(12, "0")}`, name: `Hospital ${n} SINTETICO`, situation: "sem_resposta", contracts: 0, quotes: 0, serviceOrders: 0, waitingCharges: [], ...extra });
const BUYERS = [buyer(1, { contracts: 2, quotes: 1 }), buyer(2, { serviceOrders: 1 }), buyer(3, { name: "Prefeitura SINTETICO", situation: "orgao_publico", contracts: 1 })];
let server: FakeFiscal;

function serve(partial: Partial<FakeFiscal> = {}, patch: (path: string, body: unknown) => unknown = () => { throw new Error("PATCH inesperado"); }) {
  server = newFake({ buyers: makeBuyers(BUYERS), ...partial });
  routeApi(mocked, { ...fiscalRoutes(server), patch });
}

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
});

describe("textos", () => {
  it("antes da virada diz o prazo; depois, que a venda e a cobrança esperam; órgão público não promete data", () => {
    expect(buyersTexts(makeBuyers([buyer(1)]))).toEqual({ title: "1 cliente com CNPJ sem tipo de comprador",
      detail: "Responda antes de 01/01/2027: dessa data em diante, a venda e a cobrança do contrato dele esperam saber se é particular ou órgão público." });
    expect(buyersTexts(makeBuyers([buyer(1), buyer(2)], { started: true })).detail).toBe("A venda e a cobrança do contrato deles esperam a resposta: é particular ou órgão público?");
    expect(buyersTexts(makeBuyers([BUYERS[2]!]))).toEqual({ title: "1 órgão público com contrato, orçamento ou ordem de serviço em aberto",
      detail: "De 01/01/2027 em diante, a venda para ele é recusada, até o DZ23 calcular a redução das compras públicas." });
  });
});

describe("faixa e lista", () => {
  it("a faixa conta e abre a lista, com o que cada cliente tem em aberto", async () => {
    const user = userEvent.setup();
    serve();
    renderFiscal(<FiscalPage />, "/dashboard/fiscal");
    const region = await screen.findByRole("region", { name: REGION });
    expect(region).toHaveTextContent("2 clientes com CNPJ sem tipo de comprador");
    await user.click(within(region).getByRole("button", { name: "Ver os clientes" }));
    const rows = within(await screen.findByRole("list", { name: REGION })).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("Em aberto: 2 contratos · 1 orçamento ou pedido");
    expect(rows[1]).toHaveTextContent("Em aberto: 1 ordem de serviço");
    expect(within(rows[2]!).queryByRole("combobox")).toBeNull();
    expect(rows[2]).toHaveTextContent("Órgão público.");
    expect(within(rows[0]!).getByRole("link", { name: "Hospital 1 SINTETICO" })).toHaveAttribute("href", `/dashboard/contatos?registro=${BUYERS[0]!.partyId}`);
    expect(screen.queryByRole("tab", { name: "Todas" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Voltar para as notas" }));
    expect(await screen.findByRole("tab", { name: "Todas" })).toBeInTheDocument();
  });

  it("responder na linha grava no cadastro, só o tipo, e o cliente sai da lista", async () => {
    const user = userEvent.setup();
    const patches: Array<[string, unknown]> = [];
    serve({}, (path, body) => {
      patches.push([path, body]);
      server.buyers = makeBuyers(BUYERS.slice(1));
      return { success: true, data: { id: BUYERS[0]!.partyId, kind: "pj", name: BUYERS[0]!.name, buyerType: "particular" } };
    });
    renderFiscal(<FiscalPage />, OPEN);
    const save = await screen.findByRole("button", { name: "Salvar o tipo de comprador de Hospital 1 SINTETICO" });
    expect(save).toBeDisabled();
    await user.selectOptions(screen.getByRole("combobox", { name: "Tipo de comprador de Hospital 1 SINTETICO" }), "particular");
    await user.click(save);
    await waitFor(() => expect(screen.queryByText("Hospital 1 SINTETICO")).toBeNull());
    expect(patches).toEqual([[`/api/parties/${BUYERS[0]!.partyId}`, { buyerType: "particular" }]]);
    expect(await screen.findByRole("region", { name: REGION })).toHaveTextContent("1 cliente com CNPJ sem tipo de comprador");
  });

  it("R-R27-B6-06: antes de responder, a linha diz o vencimento da cobrança que esperou; a pessoa muda a data, que vai antes da resposta", async () => {
    const user = userEvent.setup();
    const sent: Array<[string, unknown]> = [];
    const waiting = { contractId: "77777777-0000-4000-8000-000000000001", contractNumber: 7, competence: "2027-01", originalDueDate: "2027-01-10", dueDate: "2027-01-25" };
    serve({ buyers: makeBuyers([buyer(1, { contracts: 1, waitingCharges: [waiting] })], { started: true, today: "2027-01-20" }) }, (path, body) => { sent.push([path, body]); return { success: true, data: { id: BUYERS[0]!.partyId } }; });
    let refuse = true;
    mocked.post.mockImplementation(async (path: string, body: unknown) => {
      if (refuse) throw apiError(422, "CONTRACT_DUE_DATE_INVALID", "Escolha um vencimento de hoje em diante.");
      sent.push([path, body]);
      return { success: true, data: { dueDate: "2027-02-05" } };
    });
    renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByText("A cobrança de 01/2027 do contrato nº 7 sairá com vencimento em 25/01/2027 se você responder hoje, no lugar de 10/01/2027, sem multa nem juros pela espera.")).toBeInTheDocument();
    const date = screen.getByLabelText("Vencimento da cobrança do contrato nº 7");
    expect(date).toHaveValue("2027-01-25");
    fireEvent.change(date, { target: { value: "2027-02-05" } });
    await user.selectOptions(screen.getByRole("combobox", { name: "Tipo de comprador de Hospital 1 SINTETICO" }), "particular");
    const save = screen.getByRole("button", { name: "Salvar o tipo de comprador de Hospital 1 SINTETICO" });
    await user.click(save);
    expect(await screen.findByRole("alert")).toHaveTextContent("Escolha um vencimento de hoje em diante.");
    expect(sent).toEqual([]);
    refuse = false;
    await user.click(save);
    await waitFor(() => expect(sent).toEqual([
      [`/api/sales/contracts/${waiting.contractId}/waiting-charge/due-date`, { competence: "2027-01", dueDate: "2027-02-05" }], [`/api/parties/${BUYERS[0]!.partyId}`, { buyerType: "particular" }],
    ]));
  });

  it("falha ao gravar: a linha diz e a escolha fica", async () => {
    const user = userEvent.setup();
    serve({}, () => { throw apiError(500, "INTERNAL", "Falhou."); });
    renderFiscal(<FiscalPage />, OPEN);
    const select = await screen.findByRole("combobox", { name: "Tipo de comprador de Hospital 1 SINTETICO" });
    await user.selectOptions(select, "municipio");
    await user.click(screen.getByRole("button", { name: "Salvar o tipo de comprador de Hospital 1 SINTETICO" }));
    await screen.findByRole("alert");
    expect(select).toHaveAttribute("aria-invalid", "true");
    expect(select).toHaveValue("municipio");
  });

  it("quem não edita clientes não recebe o campo; quem não vê notas não gera o pedido; perfil restrito lê o motivo", async () => {
    accessState.options = { denyActions: [["customers", "edit"]] };
    serve();
    const first = renderFiscal(<FiscalPage />, OPEN);
    expect((await screen.findAllByText("Peça a quem cuida dos cadastros para responder o tipo de comprador."))).toHaveLength(2);
    expect(screen.queryByRole("combobox")).toBeNull();
    first.unmount();
    accessState.options = {};
    serve({ buyers: makeBuyers([], { restricted: true }) });
    const second = renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByText(/o seu perfil vê só os próprios registros/u)).toBeInTheDocument();
    second.unmount();
    accessState.options = { deny: ["fiscal"] };
    serve();
    renderFiscal(<FiscalPage />, OPEN);
    await waitFor(() => expect(screen.queryByRole("region", { name: REGION })).toBeNull());
    expect(server.calls.filter((call) => call.path === PATH)).toHaveLength(0);
  });

  it("em 390 px e em tela larga, sem falha de acessibilidade; vazia, diz que ninguém falta", async () => {
    for (const width of [390, 1280]) {
      setViewport(width);
      serve();
      const view = renderFiscal(<FiscalPage />, OPEN);
      await screen.findByRole("list", { name: REGION });
      await expectNoAxeViolations(view.container);
      view.unmount();
    }
    serve({ buyers: null });
    renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByText("Nenhum cliente falta responder")).toBeInTheDocument();
  });
});
