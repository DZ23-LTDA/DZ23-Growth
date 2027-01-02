import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { triggerDownload } from "../download";
import { ESTABLISHMENT_ID, makePreview } from "../issue/issue-test-support";
import { renderFiscal } from "../test-utils";
import {
  ACCESS_KEY, NOW, detailRoutes, makeCancellation, makeDelivery, makeDetail, makeEvent, makeProcessing, newDetailFake, type DetailFake,
} from "./detail-test-support";
import { FiscalDocumentDetail } from "./FiscalDocumentDetail";

import type { FiscalDocumentDetailData } from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("../download", () => ({ triggerDownload: vi.fn() }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);
let fake: DetailFake;

interface RenderOptions {
  access?: FakeAccessOptions;
  doc?: FiscalDocumentDetailData;
  setup?: (server: DetailFake) => void;
}

function renderDetail({ access = {}, doc = makeDetail(), setup }: RenderOptions = {}) {
  mocks.access.options = access;
  fake = newDetailFake(doc);
  setup?.(fake);
  routeApi(mockedApi, detailRoutes(fake));
  return renderFiscal(<FiscalDocumentDetail id={fake.detail.id} />, `/dashboard/fiscal/${fake.detail.id}`);
}

const button = (name: string | RegExp) => screen.queryByRole("button", { name });
const formattedKey = ACCESS_KEY.replace(/(\d{4})(?=\d)/gu, "$1 ");
/** O título da nota (modelo, número e série); as telas de estado têm só o título "Nota fiscal". */
const heading = () => screen.findByRole("heading", { level: 1, name: /NF-e|NFS-e|CT-e|MDF-e/u });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("FiscalDocumentDetail — cabeçalho e dados (F4-I2)", () => {
  it("autorizada mostra número, série, chave, protocolo e data de autorização", async () => {
    renderDetail();
    expect(await heading()).toHaveTextContent("NF-e nº 123 · série 1");
    const data = await screen.findByRole("region", { name: "Dados da nota" });
    expect(within(data).getByText("Autorizada")).toBeInTheDocument();
    expect(within(data).getByText(formattedKey)).toBeInTheDocument();
    expect(within(data).getByText("135260000000123")).toBeInTheDocument();
    expect(within(data).getByText("09/12/2026 12:00")).toBeInTheDocument();
    // Nome do cliente e do estabelecimento vêm dos cadastros, que chegam logo depois da nota.
    expect(await within(data).findByText("Padaria Sol")).toBeInTheDocument();
    expect(await within(data).findByText("Matriz")).toBeInTheDocument();
  });

  it("copiar a chave copia só os 44 dígitos", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDetail();
    const copy = await screen.findByRole("button", { name: "Copiar a chave de acesso" });
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(copy);
    expect(write).toHaveBeenCalledWith(ACCESS_KEY);
    expect(await screen.findByText("Chave copiada.")).toBeInTheDocument();
  });

  it("não mostra protocolo nem chave enquanto processando", async () => {
    renderDetail({ doc: makeProcessing() });
    expect(await heading()).toHaveTextContent("NF-e — aguardando número");
    const data = await screen.findByRole("region", { name: "Dados da nota" });
    expect(within(data).getByText("Processando…")).toBeInTheDocument();
    expect(within(data).queryByText("Chave de acesso")).toBeNull();
    expect(within(data).queryByText(/Protocolo/u)).toBeNull();
    expect(within(data).queryByText("Autorizada em")).toBeNull();
    expect(screen.queryByRole("button", { name: /Copiar a chave/u })).toBeNull();
  });

  it("selo de simulação e de homologação ficam visíveis; produção não tem selo", async () => {
    const first = renderDetail({ doc: makeDetail({ environment: "simulacao", legallyValid: false }) });
    expect(await screen.findAllByText("Simulação — sem valor fiscal")).not.toHaveLength(0);
    first.unmount();
    const second = renderDetail({ doc: makeDetail({ environment: "homologacao", legallyValid: false }) });
    expect(await screen.findAllByText("Homologação — sem valor fiscal")).not.toHaveLength(0);
    second.unmount();
    renderDetail({ doc: makeDetail({ environment: "producao" }) });
    await heading();
    expect(screen.queryByText(/sem valor fiscal/u)).toBeNull();
  });

  it("mostra os valores do servidor: nota, retenções e líquido esperado", async () => {
    renderDetail({ doc: makeDetail({ totals: { documentCents: 150_000, withheldCents: 4_650, expectedNetCents: 145_350 } }) });
    const values = await screen.findByRole("region", { name: "Valores" });
    expect(within(values).getByText("Valor da nota").nextSibling).toHaveTextContent(/R\$\s*1\.500,00/u);
    expect(within(values).getByText("Retenções").nextSibling).toHaveTextContent(/R\$\s*46,50/u);
    expect(within(values).getByText("Líquido esperado").nextSibling).toHaveTextContent(/R\$\s*1\.453,50/u);
  });

  it("CBS e IBS por fora: valor sem eles e o total que o cliente paga (R27-D2)", async () => {
    renderDetail({ doc: makeDetail({ totals: { documentCents: 100_000, withheldCents: 0, expectedNetCents: 108_610, payableCents: 108_610 } }) });
    const values = await screen.findByRole("region", { name: "Valores" });
    expect(within(values).getByText("Valor sem CBS e IBS").nextSibling).toHaveTextContent(/1\.000,00/u);
    expect(within(values).getByText("Total que o cliente paga").nextSibling).toHaveTextContent(/1\.086,10/u);
    expect(within(values).queryByText("Valor da nota")).toBeNull();
  });

  it("sem retenção não mostra a linha de retenções", async () => {
    renderDetail();
    const values = await screen.findByRole("region", { name: "Valores" });
    expect(within(values).queryByText("Retenções")).toBeNull();
  });

  it("F4-102: valor da autoridade diferente aparece ao lado do valor do DZ23 e pode ser marcado como conferido", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    const divergence = { field: "vISSQN" as const, dz23Cents: 3_000, authorityCents: 3_002, detectedAt: NOW, reviewedAt: null, reviewedBy: null };
    const doc = makeDetail({ type: "nfse", authorityDivergences: [divergence] });
    renderDetail({ doc, setup: (server) => {
      server.forced.set(`POST /api/fiscal/v2/documents/${doc.id}/authority-divergences/review`, () => {
        server.detail = { ...doc, authorityDivergences: [{ ...divergence, reviewedAt: NOW, reviewedBy: "pessoa-1" }] };
        return ok({ authorityDivergences: server.detail.authorityDivergences });
      });
    } });
    const region = await screen.findByRole("region", { name: "Valor da nota diferente na prefeitura" });
    expect(within(region).getByRole("row", { name: /Valor do ISS R\$\s*30,00 R\$\s*30,02/u })).toBeInTheDocument();
    expect(region).toHaveTextContent("O DZ23 não mudou a nota nem o financeiro");
    await user.click(within(region).getByRole("button", { name: "Marcar como conferida" }));
    expect(await within(region).findByText("Conferida em 10/12/2026 12:00.")).toBeInTheDocument();
    expect(within(region).queryByRole("button")).toBeNull();
  });

  it("F4-102: sem diferença nada aparece; quem só vê as notas não marca como conferida", async () => {
    const same = renderDetail();
    await heading();
    expect(screen.queryByRole("region", { name: /diferente/u })).toBeNull();
    same.unmount();
    renderDetail({ access: { denyActions: [["fiscal", "edit"]] }, doc: makeDetail({ type: "nfse_nacional", authorityDivergences: [{ field: "vBC", dz23Cents: 1, authorityCents: 2, detectedAt: NOW, reviewedAt: null, reviewedBy: null }] }) });
    const region = await screen.findByRole("region", { name: "Valor da nota diferente na SEFIN nacional" });
    expect(within(region).queryByRole("button")).toBeNull();
  });

  it("a venda de origem é um link para a venda", async () => {
    renderDetail({ doc: makeDetail({ origin: { kind: "venda", id: "aaaaaaaa-0000-4000-8000-0000000000aa" } }) });
    const link = await screen.findByRole("link", { name: "Abrir a venda de origem" });
    expect(link).toHaveAttribute("href", "/dashboard/vendas?documento=aaaaaaaa-0000-4000-8000-0000000000aa");
  });

  it("origem sem tela própria aparece só como texto, sem link", async () => {
    renderDetail({ doc: makeDetail({ origin: { kind: "manual", id: "bbbbbbbb-0000-4000-8000-0000000000bb" } }) });
    const data = await screen.findByRole("region", { name: "Dados da nota" });
    expect(within(data).getByText("Emissão manual")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /origem/u })).toBeNull();
  });

  it("nova tentativa depois de rejeição diz que substitui a anterior", async () => {
    renderDetail({ doc: makeDetail({ attempt: 2, replacesReference: "REF000001" }) });
    expect(await screen.findByText(/Tentativa nº 2/u)).toHaveTextContent("REF000001");
  });

  it("não inventa vínculo com o recebimento enquanto o servidor não entrega", async () => {
    renderDetail();
    await heading();
    expect(screen.queryByText(/conferido/u)).toBeNull();
    expect(screen.queryByText(/divergente/u)).toBeNull();
  });

  it("mostra a linha do tempo com os envios por e-mail", async () => {
    renderDetail({ setup: (server) => {
      server.detail = makeDetail({ timeline: [makeEvent({ kind: "emissao" })] });
      server.deliveries = [makeDelivery()];
    } });
    const timeline = await screen.findByRole("list", { name: "Linha do tempo" });
    await waitFor(() => expect(within(timeline).getAllByRole("listitem")).toHaveLength(2));
    expect(within(timeline).getByText("E-mail ao cliente")).toBeInTheDocument();
  });
});

describe("FiscalDocumentDetail — ações por estado e permissão (F4-I2)", () => {
  it("autorizada, com todas as permissões: XML, PDF, e-mail, carta, cancelar — e nenhum botão de devolver ou complementar", async () => {
    renderDetail();
    await screen.findByRole("button", { name: "Baixar XML" });
    expect(button("Baixar PDF")).toBeInTheDocument();
    expect(button("Reenviar por e-mail")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Carta de correção" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Cancelar nota" })).toBeInTheDocument();
    expect(button("Reconsultar")).toBeNull();
    // Depende da E4 do servidor, que ainda não existe: nada de botão que não funciona.
    expect(button(/Devolver/u)).toBeNull();
    expect(button(/Complementar/u)).toBeNull();
    expect(screen.queryByRole("link", { name: /Devolver|Complementar/u })).toBeNull();
  });

  it("CC-e não aparece em NFS-e: as capacidades do modelo (do emissor do estabelecimento) dizem que não tem carta", async () => {
    renderDetail({ doc: makeDetail({ type: "nfse" }) });
    await screen.findByRole("button", { name: "Cancelar nota" });
    await waitFor(() => expect(mockedApi.get.mock.calls.some((call) => call[0] === "/api/fiscal/v2/models")).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(button("Carta de correção")).toBeNull();
    // A tela não "descobre" a carta chamando a prévia vazia.
    expect(mockedApi.post.mock.calls.some((call) => String(call[0]).endsWith("/correction-letters/preview"))).toBe(false);
  });

  it("as capacidades são pedidas para o estabelecimento da nota (ponte por modelo e por estabelecimento)", async () => {
    renderDetail();
    await screen.findByRole("button", { name: "Carta de correção" });
    const call = mockedApi.get.mock.calls.find((item) => item[0] === "/api/fiscal/v2/models");
    expect((call?.[1] as { query?: Record<string, unknown> } | undefined)?.query).toEqual({ establishmentId: fake.detail.establishmentId });
  });

  it("sem fiscal.delete não há botão Cancelar (nem a leitura do prazo)", async () => {
    renderDetail({ access: { denyActions: [["fiscal", "delete"]] } });
    await screen.findByRole("button", { name: "Baixar XML" });
    expect(button("Cancelar nota")).toBeNull();
    expect(mockedApi.get.mock.calls.some((call) => String(call[0]).endsWith("/cancellation"))).toBe(false);
  });

  it("sem fiscal.edit não há Reenviar, Reconsultar nem Carta de correção; baixar continua", async () => {
    renderDetail({ doc: makeDetail({ status: "situacao_incerta" }), access: { denyActions: [["fiscal", "edit"]] } });
    await heading();
    expect(button("Reconsultar")).toBeNull();
    expect(button("Reenviar por e-mail")).toBeNull();
    expect(button("Carta de correção")).toBeNull();
    expect(mockedApi.post.mock.calls.some((call) => String(call[0]).endsWith("/correction-letters/preview"))).toBe(false);
    expect(mockedApi.get.mock.calls.some((call) => call[0] === "/api/fiscal/v2/models")).toBe(false);
  });

  it("Cancelar mostra o prazo restante e abre o diálogo de cancelamento", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDetail();
    const cancel = await screen.findByRole("button", { name: "Cancelar nota" });
    expect(await screen.findByText(/Prazo para cancelar: restam 5 dias/u)).toBeInTheDocument();
    await user.click(cancel);
    expect(await screen.findByRole("dialog", { name: "Cancelar nota fiscal" })).toBeInTheDocument();
  });

  it("prazo vencido: em vez do botão, o motivo do servidor", async () => {
    renderDetail({ setup: (server) => {
      server.cancellation = makeCancellation({ allowed: false, reason: "O prazo para cancelar esta NF-e terminou. Peça a devolução ao cliente.", code: "FISCAL_CANCEL_DEADLINE_PASSED" });
    } });
    expect(await screen.findByText("O prazo para cancelar esta NF-e terminou. Peça a devolução ao cliente.")).toBeInTheDocument();
    expect(button("Cancelar nota")).toBeNull();
  });

  it("cancelamento pendente aparece como Cancelamento em andamento e some o botão Cancelar", async () => {
    renderDetail({ doc: makeDetail({ status: "cancelamento_pendente" }) });
    const data = await screen.findByRole("region", { name: "Dados da nota" });
    expect(within(data).getByText("Cancelamento em andamento")).toBeInTheDocument();
    expect(await screen.findByRole("status", { name: "Situação do cancelamento" })).toHaveTextContent(/confirma com a autoridade/u);
    expect(button("Cancelar nota")).toBeNull();
    expect(button("Reconsultar")).toBeInTheDocument();
    expect(button("Baixar XML")).toBeInTheDocument();
  });

  it("cancelada mostra quando foi cancelada e não oferece mais ações de emissão", async () => {
    renderDetail({ doc: makeDetail({ status: "cancelada", cancelledAt: "2026-12-10T12:00:00.000Z" }) });
    const data = await screen.findByRole("region", { name: "Dados da nota" });
    expect(within(data).getByText("Cancelada")).toBeInTheDocument();
    expect(within(data).getByText("Cancelada em")).toBeInTheDocument();
    expect(within(data).getByText("10/12/2026 09:00")).toBeInTheDocument();
    expect(button("Cancelar nota")).toBeNull();
    expect(button("Reenviar por e-mail")).toBeNull();
    expect(button("Carta de correção")).toBeNull();
  });

  it("rejeitada mostra o motivo inteiro e Corrigir e reenviar abre a prévia da emissão", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    const rejected = makeDetail({
      status: "rejeitada", accessKey: null, protocol: null, authorizedAt: null, number: null, series: null,
      origin: { kind: "venda", id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      rejection: { code: "539", message: "Rejeição 539: duplicidade de NF-e, com diferença na chave de acesso." },
    });
    renderDetail({ doc: rejected, setup: (server) => {
      server.forced.set("POST /api/sales/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/fiscal-documents/preview", () => ok({ preview: makePreview() }));
      server.forced.set(`GET /api/establishments/${ESTABLISHMENT_ID}`, () => ok({ establishment: { id: ESTABLISHMENT_ID, name: "Matriz", cnpj: "11222333000181", isHeadOffice: true } }));
    } });
    const reason = await screen.findByRole("alert");
    expect(reason).toHaveTextContent("Rejeição 539: duplicidade de NF-e, com diferença na chave de acesso.");
    expect(reason).toHaveTextContent("539");
    expect(button("Cancelar nota")).toBeNull();
    expect(button("Baixar XML")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Corrigir e reenviar" }));
    expect(await screen.findByRole("dialog", { name: /Emitir NF-e/u })).toBeInTheDocument();
    expect(await screen.findByText("Maria Silva Comércio")).toBeInTheDocument();
  });

  it("cupom recusado por atraso mostra os passos e as fontes que o servidor mandou", async () => {
    vi.useRealTimers();
    const lateReceipt = { canReissue: false, title: "Este cupom precisa do contador", steps: ["Não achamos norma SINTETICA.", "Leve ao contador."], sources: [{ label: "Ajuste SINTETICO", url: "https://www.confaz.fazenda.gov.br/x" }] };
    const { container } = renderDetail({ doc: makeDetail({ type: "nfce", status: "rejeitada", rejection: { code: "704", message: "Emissão atrasada." }, lateReceipt }) });
    const guide = await screen.findByRole("region", { name: "Este cupom precisa do contador" });
    expect(within(guide).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Não achamos norma SINTETICA.", "Leve ao contador."]);
    expect(within(guide).getByRole("link", { name: "Ajuste SINTETICO" })).toHaveAttribute("href", "https://www.confaz.fazenda.gov.br/x");
    expect(button("Corrigir e reenviar")).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("cupom recusado por atraso com a emissão aberta mantém o botão de emitir de novo", async () => {
    const lateReceipt = { canReissue: true, title: "Cupom recusado por chegar atrasado", steps: ["Emita de novo."], sources: [] };
    renderDetail({ doc: makeDetail({ type: "nfce", status: "rejeitada", rejection: { code: "704", message: "Emissão atrasada." }, lateReceipt }) });
    expect(await screen.findByRole("region", { name: "Cupom recusado por chegar atrasado" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Corrigir e reenviar" })).toBeInTheDocument();
  });

  it("rejeitada de origem sem emissão por aqui manda corrigir na operação de origem", async () => {
    renderDetail({ doc: makeDetail({ status: "rejeitada", origin: { kind: "manual", id: "cccccccc-0000-4000-8000-0000000000cc" }, rejection: { code: "1", message: "Dado inválido." } }) });
    expect(await screen.findByText(/Corrija o que o emissor recusou na operação de origem/u)).toBeInTheDocument();
    expect(button("Corrigir e reenviar")).toBeNull();
  });

  it("sem fiscal.create não há Corrigir e reenviar", async () => {
    renderDetail({ doc: makeDetail({ status: "rejeitada", rejection: { code: "1", message: "Dado inválido." } }), access: { denyActions: [["fiscal", "create"]] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Dado inválido.");
    expect(button("Corrigir e reenviar")).toBeNull();
  });

  it("Reconsultar pede ao servidor e avisa o resultado", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDetail({ doc: makeDetail({ status: "situacao_incerta", protocol: null, authorizedAt: null }) });
    await user.click(await screen.findByRole("button", { name: "Reconsultar" }));
    await waitFor(() => expect(mockedApi.post.mock.calls.some((call) => String(call[0]).endsWith("/refresh"))).toBe(true));
    expect(await screen.findByText("Situação conferida com o emissor.")).toBeInTheDocument();
  });

  it("Baixar XML e Baixar PDF usam o link assinado do servidor", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Baixar XML" }));
    await waitFor(() => expect(triggerDownload).toHaveBeenCalledTimes(1));
    expect(vi.mocked(triggerDownload).mock.calls[0]).toEqual(["https://armazenamento.exemplo/arq-xml?assinado=1", `${ACCESS_KEY}.xml`]);
    await user.click(screen.getByRole("button", { name: "Baixar PDF" }));
    await waitFor(() => expect(triggerDownload).toHaveBeenCalledTimes(2));
    expect(vi.mocked(triggerDownload).mock.calls[1]![1]).toBe(`${ACCESS_KEY}.pdf`);
  });

  it("arquivo ainda não guardado: avisa em vez de oferecer um botão que não funciona", async () => {
    renderDetail({ setup: (server) => { server.files = []; } });
    expect(await screen.findByText(/Os arquivos desta nota ainda estão sendo guardados/u)).toBeInTheDocument();
    expect(button("Baixar XML")).toBeNull();
    expect(button("Baixar PDF")).toBeNull();
  });

  it("Reenviar por e-mail abre o diálogo de envio", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Reenviar por e-mail" }));
    expect(await screen.findByRole("dialog", { name: "Reenviar por e-mail" })).toBeInTheDocument();
  });

  it("Carta de correção abre o diálogo da carta", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Carta de correção" }));
    expect(await screen.findByRole("dialog", { name: "Carta de correção" })).toBeInTheDocument();
  });

  it("CT-e autorizado também tem carta; MDF-e, que o servidor diz que não tem, não mostra", async () => {
    const first = renderDetail({ doc: makeDetail({ type: "cte" }) });
    expect(await screen.findByRole("button", { name: "Carta de correção" })).toBeInTheDocument();
    first.unmount();
    renderDetail({ doc: makeDetail({ type: "mdfe" }) });
    await screen.findByRole("button", { name: "Cancelar nota" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(button("Carta de correção")).toBeNull();
    expect(mockedApi.post.mock.calls.some((call) => String(call[0]).endsWith("/correction-letters/preview"))).toBe(false);
  });

  it("resposta sem o cálculo: mostra uma frase em português, nunca o texto técnico da falha", async () => {
    renderDetail({ setup: (server) => { (server as { calculation?: unknown }).calculation = undefined; } });
    const section = await screen.findByRole("region", { name: "Impostos da nota" });
    expect(await within(section).findByText("Não foi possível carregar os impostos")).toBeInTheDocument();
    expect(section).toHaveTextContent("Não foi possível concluir. Tente de novo em instantes.");
    expect(section).not.toHaveTextContent(/undefined|snapshot/iu);
  });

  it("impostos por item e totais com a fonte de cada alíquota, como o servidor leu do snapshot (nada calculado aqui)", async () => {
    renderDetail();
    const section = await screen.findByRole("region", { name: "Impostos da nota" });
    const table = await within(section).findByRole("table", { name: /Impostos por item/u });
    const row = within(table).getByText("ICMS").closest("tr") as HTMLElement;
    expect(row).toHaveTextContent("R$ 150,00");
    expect(row).toHaveTextContent("18 %");
    // 150,00 × 18% seria 27,00: a tela mostra 27,01 porque é o valor gravado pelo servidor.
    expect(row).toHaveTextContent("R$ 27,01");
    expect(row).toHaveTextContent("Lei Complementar nº 87/1996, art. 13");
    // FIX-O13 (item 6): a descrição do item, nunca o id interno.
    expect(within(section).getByText("Cadeira SINTETICA · CFOP 5102")).toBeInTheDocument();
    expect(section).not.toHaveTextContent("3f1c9d2e-7b4a-4c1d-9e2f-0a1b2c3d4e5f");
    expect(mockedApi.get.mock.calls.some((call) => call[0] === `/api/fiscal/v2/documents/${fake.detail.id}/calculation`)).toBe(true);
  });

  it("cálculo antigo sem a descrição do item mostra 'Item 1', nunca o id interno (FIX-O13)", async () => {
    renderDetail({ setup: (server) => { server.calculation = { ...server.calculation, items: server.calculation.items.map((entry) => ({ ...entry, description: null })) }; } });
    const section = await screen.findByRole("region", { name: "Impostos da nota" });
    expect(await within(section).findByText("Item 1 · CFOP 5102")).toBeInTheDocument();
    expect(section).not.toHaveTextContent("3f1c9d2e-7b4a-4c1d-9e2f-0a1b2c3d4e5f");
  });

  it("nota cancelada mostra o protocolo do cancelamento quando o servidor informa", async () => {
    renderDetail({ doc: makeDetail({ status: "cancelada", cancelledAt: "2026-12-10T12:00:00.000Z", cancellationProtocol: "135260000009999" }) });
    expect(await screen.findByText("Protocolo do cancelamento")).toBeInTheDocument();
    expect(screen.getByText("135260000009999")).toBeInTheDocument();
  });
});

describe("FiscalDocumentDetail — estados da tela (F4-I2)", () => {
  it("carregando", async () => {
    mocks.access.options = {};
    fake = newDetailFake(makeDetail());
    routeApi(mockedApi, { ...detailRoutes(fake), get: () => new Promise(() => undefined) });
    renderFiscal(<FiscalDocumentDetail id={fake.detail.id} />);
    expect(await screen.findByText("Carregando a nota fiscal…")).toBeInTheDocument();
  });

  it("nota não encontrada: diz o que fazer e leva de volta à lista", async () => {
    renderDetail({ setup: (server) => {
      server.forced.set(`GET /api/fiscal/v2/documents/${server.detail.id}`, () => { throw apiError(404, "FISCAL_DOCUMENT_NOT_FOUND", "Nota fiscal não encontrada nesta empresa. Confira a lista de notas."); });
    } });
    expect(await screen.findByRole("heading", { name: "Nota fiscal não encontrada" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Voltar para as notas fiscais" })).toHaveAttribute("href", "/dashboard/fiscal");
  });

  it("erro do servidor: mostra o motivo e Tentar de novo", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDetail({ setup: (server) => {
      server.forced.set(`GET /api/fiscal/v2/documents/${server.detail.id}`, () => { throw apiError(500, "INTERNAL", "O servidor falhou ao ler a nota."); });
    } });
    expect(await screen.findByText("O servidor falhou ao ler a nota.")).toBeInTheDocument();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await heading()).toHaveTextContent("NF-e nº 123");
  });

  it("sem permissão de ver notas fiscais: estado de sem permissão e nenhuma chamada ao servidor", async () => {
    renderDetail({ access: { denyActions: [["fiscal", "view"]] } });
    expect(await screen.findByText(/O seu perfil de acesso não inclui as notas fiscais/u)).toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });

  it("o servidor nega (403): mostra o estado de sem permissão", async () => {
    renderDetail({ setup: (server) => {
      server.forced.set(`GET /api/fiscal/v2/documents/${server.detail.id}`, () => { throw apiError(403, "ACCESS_OWN_ONLY", "Esta nota é de outra pessoa."); });
    } });
    expect(await screen.findByText(/O seu perfil de acesso não inclui as notas fiscais/u)).toBeInTheDocument();
  });

  it("390 px não rola na horizontal", async () => {
    setViewport(390);
    const { container } = renderDetail({ doc: makeDetail({ timeline: [makeEvent()] }) });
    await heading();
    expect(container.querySelector('[class*="overflow-x"]')).toBeNull();
    for (const wide of container.querySelectorAll("dd, p, h1")) expect(wide.className).not.toMatch(/whitespace-nowrap/u);
    expect(screen.getByRole("region", { name: "Dados da nota" })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade (autorizada, 1280 e 390 px)", async () => {
    // Relógio real: com a data falsa o `esperarReactOcioso` do axe não espera as consultas que ainda chegam.
    vi.useRealTimers();
    const { container } = renderDetail({ doc: makeDetail({ timeline: [makeEvent(), makeEvent({ kind: "cce", sequence: 1 })] }) });
    await screen.findByRole("button", { name: "Cancelar nota" });
    await expectNoAxeViolations(container);
    setViewport(390);
    await expectNoAxeViolations(container);
  });

  it("sem violações de acessibilidade (rejeitada e cancelamento pendente)", async () => {
    vi.useRealTimers();
    const first = renderDetail({ doc: makeDetail({ status: "rejeitada", rejection: { code: "1", message: "Dado inválido." } }) });
    await screen.findByRole("alert");
    await expectNoAxeViolations(first.container);
    first.unmount();
    const second = renderDetail({ doc: makeDetail({ status: "cancelamento_pendente" }) });
    await screen.findByRole("status", { name: "Situação do cancelamento" });
    await expectNoAxeViolations(second.container);
  });

  it("sem violações de acessibilidade (valor da autoridade diferente)", async () => {
    vi.useRealTimers();
    const { container } = renderDetail({ doc: makeDetail({ authorityDivergences: [{ field: "vBC", dz23Cents: 1, authorityCents: 2, detectedAt: NOW, reviewedAt: null, reviewedBy: null }] }) });
    await screen.findByRole("button", { name: "Marcar como conferida" });
    await expectNoAxeViolations(container);
  });
});

describe("detalhe da nota — regras do código (F4-I2)", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.(ts|tsx)$/u.test(name) && !/\.test\.tsx?$/u.test(name) && !/-test-support\.ts$/u.test(name) ? [path] : [];
    });
  const sources = [...files(join(process.cwd(), "src/features/fiscal/detail")), join(process.cwd(), "src/pages/FiscalDocumentPage.tsx")];

  it("não calcula imposto no navegador, não deixa lixo", () => {
    expect(sources.length).toBeGreaterThan(8);
    for (const path of sources) {
      const text = readFileSync(path, "utf8");
      expect(text, path).not.toMatch(/fiscal-math/u);
      expect(text, path).not.toMatch(/console\.log|TODO|FIXME|debugger/u);
      expect(text, path).not.toMatch(/\.(toFixed|toPrecision)\(/u);
    }
  });
});
