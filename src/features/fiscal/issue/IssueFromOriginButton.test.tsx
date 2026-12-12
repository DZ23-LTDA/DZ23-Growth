import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderSales } from "@/features/sales/test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { IssueFromOriginButton, type IssueFromOriginButtonProps } from "./IssueFromOriginButton";
import {
  CONTRACT_ID, CYCLE_ID, POS_ID, SALE_ID, callsTo, issueRoutes, makeIssued, makePreview, newIssueServer, type FakeIssueServer,
} from "./issue-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
let server: FakeIssueServer;

function renderButton(extra: Partial<IssueFromOriginButtonProps> = {}) {
  const props: IssueFromOriginButtonProps = {
    origin: { kind: "venda", saleId: SALE_ID },
    type: "nfe",
    label: "Emitir nota",
    ...extra,
  };
  return renderSales(<IssueFromOriginButton {...props} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  server = newIssueServer();
  routeApi(mockedApi, issueRoutes(server));
});

describe("IssueFromOriginButton (F4-I3)", () => {
  it("abre a prévia do servidor ao clicar em Emitir nota", async () => {
    const user = userEvent.setup();
    renderButton();
    await user.click(await screen.findByRole("button", { name: "Emitir nota" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText("Maria Silva Comércio")).toBeInTheDocument();
    expect(callsTo(server, "POST", /\/preview$/u)[0]?.path).toBe(`/api/sales/${SALE_ID}/fiscal-documents/preview`);
  });

  it("venda com nota viva mostra a nota e esconde o botão", async () => {
    server = newIssueServer({ documents: [makeIssued({ status: "autorizada" })] });
    routeApi(mockedApi, issueRoutes(server));
    renderButton();
    const note = await screen.findByRole("group", { name: "Nota fiscal ligada" });
    expect(within(note).getByText("NF-e nº 123 · série 1")).toBeInTheDocument();
    expect(within(note).getByText("Autorizada")).toBeInTheDocument();
    expect(within(note).getByText("Homologação — sem valor fiscal")).toBeInTheDocument();
    expect(within(note).getByRole("link", { name: "Abrir a nota" })).toHaveAttribute("href", "/dashboard/fiscal/nota-1");
    expect(screen.queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("venda mista: com a NF-e dos produtos viva, oferece a nota só dos serviços (os itens ainda sem nota), no modelo do grupo", async () => {
    const user = userEvent.setup();
    const nfe = makeIssued({ status: "autorizada" });
    server = newIssueServer({
      documents: [nfe],
      groups: [
        { group: "produto", types: ["nfe"], itemCount: 1, items: [{ itemId: "l1", description: "Mesa SINTETICA" }], live: nfe },
        { group: "servico", types: ["nfse", "nfse_nacional"], itemCount: 1, items: [{ itemId: "l2", description: "Montagem SINTETICA" }], live: null },
      ],
    });
    routeApi(mockedApi, issueRoutes(server));
    renderButton({ allowedTypes: ["nfe", "nfse", "nfse_nacional"] });
    expect(await screen.findByRole("group", { name: "Nota fiscal ligada" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Emitir nota dos produtos" })).not.toBeInTheDocument();
    const services = await screen.findByRole("button", { name: "Emitir nota dos serviços" });
    expect(screen.getByText("Serviços ainda sem nota: Montagem SINTETICA")).toBeInTheDocument();
    await user.click(services);
    const dialog = await screen.findByRole("dialog", { name: /Emitir NFS-e/u });
    expect(within(dialog).getByRole("combobox", { name: "Modelo da nota" })).toHaveValue("nfse");
    const options = within(within(dialog).getByRole("combobox", { name: "Modelo da nota" })).getAllByRole("option").map((option) => (option as HTMLOptionElement).value);
    expect(options).toEqual(["nfse", "nfse_nacional"]);
    expect((callsTo(server, "POST", /\/preview$/u)[0]?.body as { type?: string } | undefined)?.type).toBe("nfse");
  });

  it("venda mista com as duas notas vivas: nenhum botão de emitir", async () => {
    const nfe = makeIssued({ status: "autorizada" });
    const nfse = makeIssued({ id: "nota-2", type: "nfse", status: "processando", number: null, series: null, protocol: null, accessKey: null });
    server = newIssueServer({
      documents: [nfe, nfse],
      groups: [
        { group: "produto", types: ["nfe"], itemCount: 1, items: [{ itemId: "l1", description: "Mesa SINTETICA" }], live: nfe },
        { group: "servico", types: ["nfse", "nfse_nacional"], itemCount: 1, items: [{ itemId: "l2", description: "Montagem SINTETICA" }], live: nfse },
      ],
    });
    routeApi(mockedApi, issueRoutes(server));
    renderButton({ allowedTypes: ["nfe", "nfse", "nfse_nacional"] });
    expect(await screen.findAllByRole("group", { name: "Nota fiscal ligada" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /Emitir nota/u })).not.toBeInTheDocument();
  });

  it("grupo sem nenhum modelo habilitado não abre prévia: mostra o motivo, os itens e o caminho para configurar", async () => {
    server = newIssueServer({
      groups: [{ group: "produto", types: [], itemCount: 1, items: [{ itemId: "l1", description: "Mesa SINTETICA" }], live: null }],
    });
    routeApi(mockedApi, issueRoutes(server));
    renderButton();
    const notice = await screen.findByRole("note", { name: "Emissão indisponível" });
    expect(notice).toHaveTextContent("Produtos sem modelo de nota habilitado: Mesa SINTETICA");
    expect(within(notice).getByRole("link", { name: "Abrir as configurações fiscais" })).toHaveAttribute("href", "/dashboard/configuracoes/fiscal");
    expect(screen.queryByRole("button", { name: /Emitir nota/u })).not.toBeInTheDocument();
    expect(callsTo(server, "POST", /\/preview$/u)).toHaveLength(0);
  });

  it("venda mista com um grupo sem modelo: emite só o grupo que tem modelo e avisa do outro", async () => {
    server = newIssueServer({
      groups: [
        { group: "produto", types: ["nfe"], itemCount: 1, items: [{ itemId: "l1", description: "Mesa SINTETICA" }], live: null },
        { group: "servico", types: [], itemCount: 1, items: [{ itemId: "l2", description: "Montagem SINTETICA" }], live: null },
      ],
    });
    routeApi(mockedApi, issueRoutes(server));
    renderButton();
    expect(await screen.findByRole("button", { name: "Emitir nota dos produtos" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Emitir nota dos serviços" })).not.toBeInTheDocument();
    expect(screen.getByRole("note", { name: "Emissão indisponível" })).toHaveTextContent("Serviços sem modelo de nota habilitado: Montagem SINTETICA");
  });

  it("nota processando também aparece como ligada, com a situação", async () => {
    server = newIssueServer({ documents: [makeIssued({ status: "processando", number: null, series: null, protocol: null, accessKey: null })] });
    routeApi(mockedApi, issueRoutes(server));
    renderButton();
    const note = await screen.findByRole("group", { name: "Nota fiscal ligada" });
    expect(within(note).getByText("Processando…")).toBeInTheDocument();
    expect(within(note).queryByText(/nº/u)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("nota só rejeitada (sem nota viva) deixa emitir de novo e mostra a tentativa", async () => {
    server = newIssueServer({ documents: [makeIssued({ status: "rejeitada", number: null, protocol: null, accessKey: null, rejection: { code: "1", message: "Dados do destinatário inválidos." } })] });
    routeApi(mockedApi, issueRoutes(server));
    renderButton();
    expect(await screen.findByRole("button", { name: "Emitir nota" })).toBeInTheDocument();
    expect(screen.getByText("Rejeitada — veja o motivo")).toBeInTheDocument();
    expect(screen.getByText(/Dados do destinatário inválidos/u)).toBeInTheDocument();
  });

  it("sem fiscal.create não há botão; quem só vê notas vê a nota ligada", async () => {
    accessState.options = { denyActions: [["fiscal", "create"]] };
    server = newIssueServer({ documents: [makeIssued()] });
    routeApi(mockedApi, issueRoutes(server));
    renderButton();
    expect(await screen.findByRole("group", { name: "Nota fiscal ligada" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("sem fiscal.create e sem nota: nada aparece", async () => {
    accessState.options = { denyActions: [["fiscal", "create"]] };
    const { container } = renderButton();
    await waitFor(() => expect(callsTo(server, "GET", /fiscal-documents$/u)).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
  });

  it("sem fiscal.view não consulta notas nem mostra nada", async () => {
    accessState.options = { deny: ["fiscal"] };
    const { container } = renderButton();
    expect(container).toBeEmptyDOMElement();
    expect(callsTo(server, "GET", /fiscal-documents$/u)).toHaveLength(0);
  });

  it("issuable=false (venda cancelada): só mostra as notas ligadas", async () => {
    server = newIssueServer({ documents: [makeIssued({ status: "cancelada" })] });
    routeApi(mockedApi, issueRoutes(server));
    renderButton({ issuable: false });
    expect(await screen.findByText("Cancelada")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("motivo que impede emitir aparece no lugar do botão", async () => {
    renderButton({ blockedReason: "Esta venda veio do PDV: emita a nota pela venda do PDV." });
    expect(await screen.findByText(/emita a nota pela venda do PDV/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("PDV: Emitir NFC-e abre a prévia da NFC-e com consumidor não identificado", async () => {
    server = newIssueServer({
      preview: makePreview({ origin: { kind: "pdv", id: POS_ID, label: "Venda do PDV" }, type: "nfce", recipient: { partyId: null, name: null, identified: false } }),
      issued: makeIssued({ type: "nfce", origin: { kind: "pdv", id: POS_ID } }),
    });
    routeApi(mockedApi, issueRoutes(server));
    const user = userEvent.setup();
    renderButton({ origin: { kind: "pdv", posSaleId: POS_ID }, type: "nfce", label: "Emitir NFC-e", allowedTypes: ["nfce", "nfe"] });
    await user.click(await screen.findByRole("button", { name: "Emitir NFC-e" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir NFC-e/u });
    expect(await within(dialog).findByText("Consumidor não identificado")).toBeInTheDocument();
    expect(callsTo(server, "GET", /fiscal-documents$/u)[0]?.path).toBe(`/api/pos/sales/${POS_ID}/fiscal-documents`);
  });

  it("ciclo do contrato: usa a rota do ciclo (NFS-e)", async () => {
    server = newIssueServer({ preview: makePreview({ type: "nfse", origin: { kind: "contrato_ciclo", id: `${CONTRACT_ID}:${CYCLE_ID}`, label: "Contrato nº 5 — competência 2026-11" } }) });
    routeApi(mockedApi, issueRoutes(server));
    const user = userEvent.setup();
    renderButton({ origin: { kind: "contrato_ciclo", contractId: CONTRACT_ID, cycleId: CYCLE_ID }, type: "nfse", label: "Emitir nota", allowedTypes: ["nfse", "nfse_nacional", "nfe"] });
    await user.click(await screen.findByRole("button", { name: "Emitir nota" }));
    await screen.findByRole("dialog", { name: /Emitir NFS-e/u });
    expect(callsTo(server, "POST", /\/preview$/u)[0]).toMatchObject({
      path: `/api/recurring-contracts/${CONTRACT_ID}/cycles/${CYCLE_ID}/fiscal-documents/preview`, body: { type: "nfse" },
    });
  });

  it("depois de emitir, a nota aparece ligada e o botão some", async () => {
    server = newIssueServer({ issued: makeIssued({ status: "autorizada" }) });
    routeApi(mockedApi, issueRoutes(server));
    const user = userEvent.setup();
    renderButton();
    await user.click(await screen.findByRole("button", { name: "Emitir nota" }));
    await user.click(await screen.findByRole("button", { name: "Confirmar e emitir" }));
    await screen.findByRole("status", { name: "Situação da nota" });
    await user.click(screen.getByRole("button", { name: "Fechar" }));
    expect(await screen.findByRole("group", { name: "Nota fiscal ligada" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
  });

  it("axe e 390 px", async () => {
    setViewport(390);
    server = newIssueServer({ documents: [makeIssued()] });
    routeApi(mockedApi, issueRoutes(server));
    const { container } = renderButton();
    await screen.findByRole("group", { name: "Nota fiscal ligada" });
    await expectNoAxeViolations(container);
  });

  it("axe com o botão visível", async () => {
    const { container } = renderButton();
    await screen.findByRole("button", { name: "Emitir nota" });
    await expectNoAxeViolations(container);
  });
});
