import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderSales } from "@/features/sales/test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { IssuePreviewDialog, type IssuePreviewDialogProps } from "./IssuePreviewDialog";
import {
  POS_ID, SALE_ID, callsTo, gapsError, holdIssue, issueRoutes, makeIssued, makePreview, newIssueServer, type FakeIssueServer,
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

function renderDialog(extra: Partial<IssuePreviewDialogProps> = {}) {
  const props: IssuePreviewDialogProps = {
    open: true,
    onOpenChange: vi.fn(),
    origin: { kind: "venda", saleId: SALE_ID },
    type: "nfe",
    itemLabels: { l1: "Arroz 5 kg" },
    ...extra,
  };
  return { ...renderSales(<IssuePreviewDialog {...props} />), props };
}

const confirmButton = () => screen.findByRole("button", { name: "Confirmar e emitir" });

/** Chave de idempotência que foi no cabeçalho (3º argumento do `api.post`) de cada emissão. */
const headerKeys = () =>
  mockedApi.post.mock.calls
    .filter((call) => /\/fiscal-documents$/u.test(String(call[0])))
    .map((call) => (call[2] as { idempotencyKey?: string } | undefined)?.idempotencyKey);

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  server = newIssueServer();
  routeApi(mockedApi, issueRoutes(server));
});

afterEach(() => {
  vi.useRealTimers();
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/u.test(name) && !/\.test\.tsx?$/u.test(name) ? [path] : [];
  });
}

describe("IssuePreviewDialog: CBS e IBS por fora (R27-D2)", () => {
  it.each([1280, 390])("em %i px o total é o que o cliente paga, e o valor sem CBS e IBS aparece com esse nome", async (width) => {
    setViewport(width);
    const base = makePreview();
    server = newIssueServer({ preview: makePreview({ preview: { ...base.preview, totals: { ...base.preview.totals, documentCents: 100_000, taxesOnTopCents: 8_610, payableCents: 108_610, expectedNetCents: 108_610, cbs: { baseCents: 82_000, amountCents: 8_528 }, ibs_uf: { baseCents: 82_000, amountCents: 41 }, ibs_mun: { baseCents: 82_000, amountCents: 41 } } } }) });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog();
    const totals = await screen.findByRole("group", { name: "Totais da nota" });
    expect(within(totals).getByText("Valor sem CBS e IBS").nextSibling).toHaveTextContent(/1\.000,00/u);
    expect(within(totals).getByText("Total que o cliente paga").nextSibling).toHaveTextContent(/1\.086,10/u);
    expect(within(totals).queryByText("Valor da nota")).not.toBeInTheDocument();
    await expectNoAxeViolations(totals);
  });
});

describe("IssuePreviewDialog — prévia (F4-I3)", () => {
  it("prévia mostra impostos do servidor e nada é calculado no navegador", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText("Maria Silva Comércio")).toBeInTheDocument();
    expect(within(dialog).getByText("Arroz 5 kg")).toBeInTheDocument();
    expect(within(dialog).getByText(/CFOP 5102/u)).toBeInTheDocument();
    // Exatamente o que o servidor mandou: ICMS 18 % sobre R$ 30,00 = R$ 5,40; PIS 1,65 % = R$ 0,50.
    const items = within(dialog).getByRole("list", { name: "Itens da nota" });
    expect(within(items).getByText(/ICMS/u)).toBeInTheDocument();
    expect(within(items).getByText(/18 %/u)).toBeInTheDocument();
    expect(within(items).getByText(/R\$\s*5,40/u)).toBeInTheDocument();
    expect(within(items).getByText(/1,65 %/u)).toBeInTheDocument();
    expect(within(items).getByText(/R\$\s*0,50/u)).toBeInTheDocument();
    expect(within(items).getByText(/Lei nº 10\.637\/2002, art\. 2º/u)).toBeInTheDocument();
    const totals = within(dialog).getByRole("group", { name: "Totais da nota" });
    expect(within(totals).getByText("Valor da nota")).toBeInTheDocument();
    expect(within(totals).getByText("Líquido esperado")).toBeInTheDocument();
    expect(within(totals).getAllByText(/R\$\s*30,00/u).length).toBeGreaterThanOrEqual(2);
    // Nada foi enviado: só a prévia foi pedida.
    expect(callsTo(server, "POST", /\/fiscal-documents$/u)).toHaveLength(0);
    expect(callsTo(server, "POST", /\/fiscal-documents\/preview$/u)).toHaveLength(1);
    expect(callsTo(server, "POST", /\/preview$/u)[0]?.body).toEqual({ type: "nfe" });

    // O front não importa a matemática fiscal do servidor.
    const offenders = sourceFiles(join(process.cwd(), "src")).filter((file) => /from\s+["'][^"']*fiscal-math/u.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("mostra retenção e o líquido esperado que vieram do servidor", async () => {
    const preview = makePreview();
    preview.preview.totals = { ...preview.preview.totals, withheldCents: 450, expectedNetCents: 2550 };
    server = newIssueServer({ preview });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog();
    const totals = await screen.findByRole("group", { name: "Totais da nota" });
    expect(within(totals).getByText("Retenções")).toBeInTheDocument();
    expect(within(totals).getByText(/R\$\s*4,50/u)).toBeInTheDocument();
    expect(within(totals).getByText(/R\$\s*25,50/u)).toBeInTheDocument();
  });

  it("regra pendente de fonte e regra da empresa sem validação aparecem explicadas", async () => {
    const preview = makePreview();
    preview.preview.items[0]!.taxes[0]!.source = {
      kind: "empresa", status: "configurada_empresa", act: "Regra da empresa", article: null, url: null, validatedBy: null, label: "Regra da empresa",
    };
    preview.preview.warnings = ["Regra(s) da empresa ainda não validada(s) pelo contador: Regra da empresa (PEND-31)."];
    server = newIssueServer({ preview });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText(/ainda não validada pelo contador/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/PEND-31/u)).toBeInTheDocument();
  });

  it("lacuna impede confirmar e leva ao cadastro certo", async () => {
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents/preview`, () => {
      throw gapsError([
        { code: "PRODUCT_FISCAL_DATA_MISSING", itemId: "l1", field: "ncm", message: "Produto Arroz 5 kg sem NCM: informe o NCM no cadastro do produto.", link: "/dashboard/produtos?registro=prod-1" },
        { code: "CUSTOMER_FISCAL_DATA_MISSING", itemId: null, field: "address", message: "Cliente sem endereço: complete o cadastro.", link: "/dashboard/contatos?registro=party-1" },
        { code: "TAX_RULE_PENDING_OFFICIAL_SOURCE", itemId: "l1", message: "A alíquota oficial da CBS de 2027 ainda não foi publicada." },
      ]);
    });
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    const list = await within(dialog).findByRole("list", { name: "O que falta para emitir" });
    const product = within(list).getByRole("link", { name: /Produto Arroz 5 kg sem NCM/u });
    expect(product).toHaveAttribute("href", "/dashboard/produtos?registro=prod-1");
    expect(within(list).getByRole("link", { name: /Cliente sem endereço/u })).toHaveAttribute("href", "/dashboard/contatos?registro=party-1");
    // Sem cadastro a corrigir: o texto explica que depende do ato oficial e não oferece link.
    const pending = within(list).getByText(/ainda não foi publicada/u).closest("li")!;
    expect(within(pending as HTMLElement).queryByRole("link")).not.toBeInTheDocument();
    expect(within(pending as HTMLElement).getByText(/Aguardando o ato oficial/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirmar e emitir" })).not.toBeInTheDocument();
    expect(callsTo(server, "POST", /\/fiscal-documents$/u)).toHaveLength(0);
    // Ir ao cadastro fecha a prévia (a pessoa corrige e abre de novo).
    await user.click(product);
  });

  it("lacuna de imposto da prévia (422 do cálculo) também lista o que falta, com link para as configurações quando existe", async () => {
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents/preview`, () => {
      throw gapsError([{ code: "TAX_SETUP_MISSING", itemId: null, message: "Configure a alíquota interna de ICMS para SP." }], "TAX_CALCULATION_GAPS");
    });
    renderDialog();
    const list = await screen.findByRole("list", { name: "O que falta para emitir" });
    expect(within(list).getByRole("link", { name: /Configure a alíquota interna de ICMS para SP/u })).toHaveAttribute("href", "/dashboard/configuracoes?section=empresa");
  });

  it("sem permissão no servidor (403) diz que o perfil não permite emitir", async () => {
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents/preview`, () => {
      throw apiError(403, "ACCESS_ACTION_DENIED", "negado");
    });
    renderDialog();
    expect(await screen.findByText(/Seu perfil não permite emitir notas fiscais/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirmar e emitir" })).not.toBeInTheDocument();
  });

  it("outro erro do servidor mostra a mensagem e deixa tentar de novo", async () => {
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents/preview`, () => {
      throw apiError(409, "SALE_NOT_CONFIRMED", "Só a venda confirmada emite nota.");
    });
    renderDialog();
    expect(await screen.findByText("Só a venda confirmada emite nota.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirmar e emitir" })).not.toBeInTheDocument();
  });
});

describe("IssuePreviewDialog — remoção de certificado pendente (FIX-O8 item 7)", () => {
  const PENDING = "A remoção do certificado A1 deste estabelecimento foi pedida e ainda não terminou no emissor fiscal. Nada foi enviado; conclua a remoção em Configurações fiscais (remova de novo) ou envie outro certificado.";
  const pending = () => apiError(422, "FISCAL_PROVIDER_REJECTED", PENDING, { providerCode: "CERTIFICADO_REMOCAO_PENDENTE" });

  it("ao confirmar: mostra a mensagem do servidor e o caminho para concluir a remoção", async () => {
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents`, () => { throw pending(); });
    const user = userEvent.setup();
    renderDialog();
    await user.click(await confirmButton());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(PENDING);
    expect(within(alert).getByRole("link", { name: "Concluir a remoção do certificado" })).toHaveAttribute("href", "/dashboard/configuracoes/fiscal#certificado");
  });

  it("ao abrir a prévia (erro de leitura): o mesmo caminho aparece junto da mensagem", async () => {
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents/preview`, () => { throw pending(); });
    renderDialog();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(PENDING);
    expect(within(alert).getByRole("link", { name: "Concluir a remoção do certificado" })).toBeInTheDocument();
  });
});

describe("IssuePreviewDialog — emissão (F4-I3)", () => {
  it("clique duplo manda uma requisição com a mesma chave", async () => {
    holdIssue(server);
    const user = userEvent.setup();
    renderDialog();
    const button = await confirmButton();
    await user.dblClick(button);
    await user.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    await act(async () => server.hold.release());
    await waitFor(() => expect(callsTo(server, "POST", /\/fiscal-documents$/u)).toHaveLength(1));
    const call = callsTo(server, "POST", /\/fiscal-documents$/u)[0]!;
    const body = call.body as { type: string; previewHash: string; idempotencyKey: string };
    expect(body.type).toBe("nfe");
    expect(body.previewHash).toBe("a".repeat(64));
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(headerKeys()).toEqual([body.idempotencyKey]);
  });

  it("falha de rede depois de enviar: tentar de novo usa a MESMA chave", async () => {
    let attempt = 0;
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents`, () => {
      attempt += 1;
      if (attempt === 1) throw apiError(503, "FISCAL_PROVIDER_UNAVAILABLE", "O emissor fiscal não respondeu.");
      return { success: true, data: { document: server.issued } };
    });
    const user = userEvent.setup();
    renderDialog();
    await user.click(await confirmButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(/não respondeu/u);
    await user.click(screen.getByRole("button", { name: "Confirmar e emitir" }));
    await waitFor(() => expect(callsTo(server, "POST", /\/fiscal-documents$/u)).toHaveLength(2));
    const [first, second] = callsTo(server, "POST", /\/fiscal-documents$/u);
    const keys = headerKeys();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[0]).toBe((first!.body as { idempotencyKey: string }).idempotencyKey);
    expect((second!.body as { idempotencyKey: string }).idempotencyKey).toBe(keys[0]);
    expect((second!.body as { previewHash: string }).previewHash).toBe((first!.body as { previewHash: string }).previewHash);
  });

  it("prévia velha (409) pede a prévia de novo e a nova prévia usa outra chave", async () => {
    let attempt = 0;
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents`, () => {
      attempt += 1;
      if (attempt === 1) throw apiError(409, "FISCAL_PREVIEW_STALE", "A operação mudou depois da prévia dos impostos.");
      return { success: true, data: { document: server.issued } };
    });
    const user = userEvent.setup();
    renderDialog();
    await user.click(await confirmButton());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/A operação mudou depois da prévia/u);
    await user.click(within(alert).getByRole("button", { name: "Abrir a prévia de novo" }));
    await waitFor(() => expect(callsTo(server, "POST", /\/preview$/u)).toHaveLength(2));
    await user.click(await confirmButton());
    await waitFor(() => expect(callsTo(server, "POST", /\/fiscal-documents$/u)).toHaveLength(2));
    const [first, second] = callsTo(server, "POST", /\/fiscal-documents$/u);
    const keys = headerKeys();
    expect(keys[1]).not.toBe(keys[0]);
    expect((second!.body as { idempotencyKey: string }).idempotencyKey).toBe(keys[1]);
  });

  it("nota já viva: mostra o aviso do servidor e orienta a abrir a nota existente", async () => {
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents`, () => {
      throw apiError(409, "FISCAL_DOCUMENT_ALREADY_ISSUED", "Esta operação já tem uma nota fiscal em andamento ou autorizada.");
    });
    const user = userEvent.setup();
    renderDialog();
    await user.click(await confirmButton());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/já tem uma nota fiscal/u);
    expect(alert).toHaveTextContent(/a nota existente aparece na operação/u);
  });

  it("acompanha o estado: consulta a cada 2 s até 60 s e depois diz que continua consultando", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server = newIssueServer({
      issued: makeIssued({ status: "processando", number: null, series: null, accessKey: null, protocol: null, authorizedAt: null }),
      polls: [
        makeIssued({ status: "processando", number: null, protocol: null, accessKey: null }),
        makeIssued({ status: "processando", number: null, protocol: null, accessKey: null }),
        makeIssued({ status: "autorizada" }),
      ],
    });
    routeApi(mockedApi, issueRoutes(server));
    const user = userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
    renderDialog();
    await user.click(await confirmButton());
    const status = await screen.findByRole("status", { name: "Situação da nota" });
    expect(within(status).getByText("Processando…")).toBeInTheDocument();
    // Enquanto processa não há chave nem protocolo.
    expect(screen.queryByText(/Protocolo/u)).not.toBeInTheDocument();
    const polls = () => callsTo(server, "GET", /\/api\/fiscal\/v2\/documents\/nota-1$/u).length;
    expect(polls()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(polls()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(polls()).toBe(2);
    expect(within(screen.getByRole("status", { name: "Situação da nota" })).getByText("Processando…")).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(polls()).toBe(3);
    const done = screen.getByRole("status", { name: "Situação da nota" });
    expect(within(done).getByText("Autorizada")).toBeInTheDocument();
    expect(within(done).getByText(/Protocolo/u)).toBeInTheDocument();
    // Situação final: acabou a consulta.
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(polls()).toBe(3);
  });

  it("passados 60 s ainda processando: diz que continuamos consultando e segue consultando", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const processing = makeIssued({ status: "processando", number: null, protocol: null, accessKey: null, authorizedAt: null });
    server = newIssueServer({ issued: processing, polls: [processing] });
    routeApi(mockedApi, issueRoutes(server));
    const user = userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
    renderDialog();
    await user.click(await confirmButton());
    await screen.findByRole("status", { name: "Situação da nota" });
    expect(screen.queryByText(/continuamos consultando/u)).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(59_000); });
    expect(screen.queryByText(/continuamos consultando/u)).not.toBeInTheDocument();
    const before = callsTo(server, "GET", /\/api\/fiscal\/v2\/documents\/nota-1$/u).length;
    expect(before).toBeGreaterThanOrEqual(28);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.getByText(/continuamos consultando/u)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(callsTo(server, "GET", /\/api\/fiscal\/v2\/documents\/nota-1$/u).length).toBeGreaterThan(before);
  });

  it("nota rejeitada mostra o motivo e leva à nota", async () => {
    server = newIssueServer({
      issued: makeIssued({ status: "rejeitada", number: null, protocol: null, accessKey: null, authorizedAt: null, rejection: { code: "539", message: "Duplicidade de NF-e com diferença na chave de acesso." } }),
    });
    routeApi(mockedApi, issueRoutes(server));
    const user = userEvent.setup();
    renderDialog();
    await user.click(await confirmButton());
    const status = await screen.findByRole("status", { name: "Situação da nota" });
    expect(within(status).getByText("Rejeitada — veja o motivo")).toBeInTheDocument();
    expect(within(status).getByText(/Duplicidade de NF-e/u)).toBeInTheDocument();
    expect(within(status).getByRole("link", { name: "Abrir a nota" })).toHaveAttribute("href", "/dashboard/fiscal/nota-1");
  });
});

describe("IssuePreviewDialog — selos, ambiente e emissor (F4-I3)", () => {
  it("ambiente, emissor e estabelecimento vêm da PRÓPRIA prévia do servidor: a tela não busca em outras rotas", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText("Homologação — sem valor fiscal")).toBeInTheDocument();
    expect(within(dialog).getByText("Emissor: Emissor fiscal (open_notas_br)")).toBeInTheDocument();
    expect(within(dialog).getByText("Matriz · CNPJ 11.222.333/0001-81")).toBeInTheDocument();
    expect(callsTo(server, "GET", /\/regime$|\/api\/establishments\/|\/api\/fiscal\/v2\/models/u)).toHaveLength(0);
  });

  it("a descrição de cada item é a que o servidor manda na prévia", async () => {
    server = newIssueServer({ preview: makePreview({ preview: { ...makePreview().preview, items: makePreview().preview.items.map((item) => ({ ...item, description: "Feijão SINTETICO 1 kg" })) } }) });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog({ itemLabels: {} });
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText("Feijão SINTETICO 1 kg")).toBeInTheDocument();
  });

  it("emissor escolhido pela ponte por modelo (Focus) aparece como o servidor disse", async () => {
    server = newIssueServer({ preview: makePreview({ issuer: { id: "focus_nfe", label: "Focus NFe (ponte)", environment: "homologacao", simulated: false, available: true, message: null } }) });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText("Emissor: Focus NFe (ponte)")).toBeInTheDocument();
  });

  it("emissor indisponível: o aviso do servidor aparece antes de confirmar", async () => {
    server = newIssueServer({ preview: makePreview({ issuer: { id: "open_notas_br", label: "Emissor fiscal (open_notas_br)", environment: "homologacao", simulated: false, available: false,
      message: "O Emissor fiscal (open_notas_br) está desligado neste servidor. Nada será enviado; peça ao administrador para ligar o emissor." } }) });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText(/está desligado neste servidor/u)).toBeInTheDocument();
  });

  it("R-27-25: nota que a trava vai recusar mostra o aviso e não oferece a confirmação", async () => {
    const notice = "Este documento (NF-e) não vai sair pelo DZ23: a data da operação é 31/12/2026, a nota sairia em 04/01/2027. Fale com o seu contador.";
    const open = makePreview();
    server = newIssueServer({ preview: { ...open, blocked: true, preview: { ...open.preview, warnings: [notice] } } });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText(notice)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirmar e emitir" })).toBeDisabled();
  });

  it("emissor em simulação mostra o selo 'Simulação — sem valor fiscal'", async () => {
    server = newIssueServer({ preview: makePreview({ environment: "simulacao", issuer: { id: "open_notas_br", label: "Emissor fiscal (open_notas_br)", environment: "simulacao", simulated: true, available: true, message: null } }) });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText("Simulação — sem valor fiscal")).toBeInTheDocument();
  });

  it("produção: sem selo de 'sem valor fiscal' e com o aviso de que a nota vale", async () => {
    server = newIssueServer({ preview: makePreview({ environment: "producao" }) });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText("Produção — nota com valor fiscal")).toBeInTheDocument();
    expect(within(dialog).queryByText(/sem valor fiscal/u)).not.toBeInTheDocument();
  });

  it("servidor sem ambiente/emissor/estabelecimento na prévia: diz que serão confirmados ao emitir (nada inventado)", async () => {
    server = newIssueServer({ preview: makePreview({ environment: null, issuer: null, establishment: null }) });
    routeApi(mockedApi, issueRoutes(server));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    expect(await within(dialog).findByText(/Ambiente: será confirmado ao emitir/u)).toBeInTheDocument();
    expect(within(dialog).getByText("Emissor: será confirmado ao emitir")).toBeInTheDocument();
    expect(within(dialog).getByText("será confirmado ao emitir")).toBeInTheDocument();
  });
  it("nota emitida em simulação ou homologação leva o selo na resposta", async () => {
    server = newIssueServer({ issued: makeIssued({ environment: "simulacao", legallyValid: false }) });
    routeApi(mockedApi, issueRoutes(server));
    const user = userEvent.setup();
    renderDialog();
    await user.click(await confirmButton());
    const status = await screen.findByRole("status", { name: "Situação da nota" });
    expect(within(status).getByText("Simulação — sem valor fiscal")).toBeInTheDocument();
  });
});

describe("IssuePreviewDialog — NFC-e no PDV e escolha do modelo (F4-I3)", () => {
  it("NFC-e no PDV com consumidor não identificado", async () => {
    server = newIssueServer({
      preview: makePreview({
        origin: { kind: "pdv", id: POS_ID, label: "Venda do PDV" },
        type: "nfce",
        recipient: { partyId: null, name: null, identified: false },
      }),
      issued: makeIssued({ type: "nfce", origin: { kind: "pdv", id: POS_ID } }),
    });
    routeApi(mockedApi, issueRoutes(server));
    const user = userEvent.setup();
    renderDialog({ origin: { kind: "pdv", posSaleId: POS_ID }, type: "nfce" });
    const dialog = await screen.findByRole("dialog", { name: /Emitir NFC-e/u });
    expect(await within(dialog).findByText("Consumidor não identificado")).toBeInTheDocument();
    expect(callsTo(server, "POST", /\/preview$/u)[0]).toMatchObject({ path: `/api/pos/sales/${POS_ID}/fiscal-documents/preview`, body: { type: "nfce" } });
    await user.click(within(dialog).getByRole("button", { name: "Confirmar e emitir" }));
    await waitFor(() => expect(callsTo(server, "POST", /\/api\/pos\/sales\/[^/]+\/fiscal-documents$/u)).toHaveLength(1));
    expect(callsTo(server, "POST", /\/fiscal-documents$/u)[0]?.body).toMatchObject({ type: "nfce" });
  });

  it("trocar o modelo pede outra prévia e gera outra chave", async () => {
    const user = userEvent.setup();
    renderDialog({ allowedTypes: ["nfe", "nfse", "nfse_nacional"] });
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    await within(dialog).findByText("Maria Silva Comércio");
    await user.selectOptions(within(dialog).getByLabelText("Modelo da nota"), "nfse");
    await waitFor(() => expect(callsTo(server, "POST", /\/preview$/u)).toHaveLength(2));
    expect(callsTo(server, "POST", /\/preview$/u)[1]?.body).toEqual({ type: "nfse" });
    expect(await screen.findByRole("dialog", { name: /Emitir NFS-e/u })).toBeInTheDocument();
  });
});

describe("IssuePreviewDialog — acessibilidade e 390 px (F4-I3)", () => {
  it("sem violação de acessibilidade (axe)", async () => {
    const { container } = renderDialog();
    await screen.findByText("Maria Silva Comércio");
    await expectNoAxeViolations(container);
  });

  it("390 px: cartões sem tabela e sem rolagem lateral; axe sem violação", async () => {
    setViewport(390);
    const { container } = renderDialog();
    const dialog = await screen.findByRole("dialog", { name: /Emitir NF-e/u });
    await within(dialog).findByText("Maria Silva Comércio");
    expect(dialog.querySelector("table")).toBeNull();
    const lateral = [...dialog.querySelectorAll("*")].filter((element) => !element.closest("button") && /overflow-x|whitespace-nowrap|min-w-\[/u.test(element.getAttribute("class") ?? ""));
    expect(lateral).toEqual([]);
    await expectNoAxeViolations(container);
  });

  it("a lista de lacunas também passa no axe", async () => {
    server.overrides.set(`POST /api/sales/${SALE_ID}/fiscal-documents/preview`, () => {
      throw gapsError([{ code: "PRODUCT_FISCAL_DATA_MISSING", itemId: "l1", message: "Produto Arroz sem NCM.", link: "/dashboard/produtos?registro=p1" }]);
    });
    const { container } = renderDialog();
    await screen.findByRole("list", { name: "O que falta para emitir" });
    await expectNoAxeViolations(container);
  });
});
