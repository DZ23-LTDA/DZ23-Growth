import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { ESTABLISHMENT_ID, makePreview } from "../issue/issue-test-support";
import { renderFiscal } from "../test-utils";
import { NOW, detailRoutes, makeDetail, newDetailFake, type DetailFake } from "./detail-test-support";
import { FiscalDocumentDetail } from "./FiscalDocumentDetail";

import type { FiscalDocumentDetailData } from "./api";

/*
 * F4-E5 — o que a tela mostra da contingência e da situação incerta (só o que o emissor/SEFAZ informou):
 *   - "Em contingência": NFC-e → "Emitida em contingência — será enviada à SEFAZ"; os outros modelos dizem que a SEFAZ ainda
 *     vai autorizar pelo caminho normal; a reconsulta continua e nada é emitido de novo;
 *   - "Situação incerta — consultando": não emita de novo; o DZ23 reconsulta;
 *   - "Não enviada" que o emissor disse não ter recebido: reenviar a MESMA nota (mesma referência e conteúdo).
 */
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

function renderDetail(doc: FiscalDocumentDetailData, setup?: (server: DetailFake) => void) {
  fake = newDetailFake(doc);
  setup?.(fake);
  routeApi(mockedApi, detailRoutes(fake));
  return renderFiscal(<FiscalDocumentDetail id={fake.detail.id} />, `/dashboard/fiscal/${fake.detail.id}`);
}

const pending = { accessKey: null, protocol: null, authorizedAt: null } as const;
const situation = () => screen.findByRole("status", { name: "Situação da emissão" });
const button = (name: string | RegExp) => screen.queryByRole("button", { name });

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

describe("FiscalDocumentDetail — contingência e situação incerta (F4-E5)", () => {
  it("NFC-e em contingência: \"Emitida em contingência — será enviada à SEFAZ\", reconsulta e nada de reemitir ou cancelar", async () => {
    const { container } = renderDetail(makeDetail({ type: "nfce", status: "em_contingencia", ...pending }));
    const data = await screen.findByRole("region", { name: "Dados da nota" });
    expect(within(data).getByText("Em contingência")).toBeInTheDocument();
    expect(await situation()).toHaveTextContent("Emitida em contingência — será enviada à SEFAZ");
    expect(await situation()).toHaveTextContent(/Não emita de novo/u);
    expect(button("Reconsultar")).toBeInTheDocument();
    expect(button(/reenviar/u)).toBeNull();
    expect(button("Cancelar nota")).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("outro modelo em contingência: aguardando a autorização normal da SEFAZ, sem a frase da NFC-e", async () => {
    renderDetail(makeDetail({ type: "mdfe", status: "em_contingencia", ...pending }));
    const notice = await situation();
    expect(notice).toHaveTextContent("Emitida em contingência pelo emissor");
    expect(notice).toHaveTextContent(/autorização normal da SEFAZ/u);
    expect(notice).not.toHaveTextContent("será enviada à SEFAZ");
  });

  it("situação incerta: \"Situação incerta — consultando\" e o aviso de não emitir de novo", async () => {
    renderDetail(makeDetail({ status: "situacao_incerta", ...pending }));
    const data = await screen.findByRole("region", { name: "Dados da nota" });
    expect(within(data).getByText("Situação incerta — consultando")).toBeInTheDocument();
    expect(await situation()).toHaveTextContent(/Não emita de novo/u);
    expect(await situation()).toHaveTextContent(/mesma referência/u);
    expect(button("Reconsultar")).toBeInTheDocument();
    expect(button(/reenviar/u)).toBeNull();
  });

  it("não enviada que o emissor disse não ter recebido: Reenviar a mesma nota abre a prévia", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDetail(makeDetail({
      status: "erro_envio", ...pending, number: null, series: null, sameReferenceResend: true,
      origin: { kind: "venda", id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      rejection: { code: "nao_localizada", message: "O emissor não tem documento com esta referência: o envio não chegou." },
    }), (server) => {
      server.forced.set("POST /api/sales/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/fiscal-documents/preview", () => ok({ preview: makePreview() }));
      server.forced.set(`GET /api/establishments/${ESTABLISHMENT_ID}`, () => ok({ establishment: { id: ESTABLISHMENT_ID, name: "Matriz", cnpj: "11222333000181", isHeadOffice: true } }));
    });
    expect(await situation()).toHaveTextContent(/mesma referência e o mesmo conteúdo/u);
    expect(button("Corrigir e reenviar")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Reenviar a mesma nota" }));
    expect(await screen.findByRole("dialog", { name: /Emitir NF-e/u })).toBeInTheDocument();
  });

  it("não enviada por outro motivo: diz o que a pessoa faz e o que o DZ23 confere antes de mandar", async () => {
    renderDetail(makeDetail({
      status: "erro_envio", ...pending, sameReferenceResend: false, origin: { kind: "venda", id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      rejection: { code: "CERTIFICADO_INVALIDO", message: "Não saiu do emissor." },
    }));
    expect(await screen.findByRole("button", { name: "Corrigir e reenviar" })).toBeInTheDocument();
    expect(await situation()).toHaveTextContent(/Esta nota não saiu/u);
    expect(await situation()).toHaveTextContent(/corrija o que for preciso e emita de novo/u);
    expect(await situation()).toHaveTextContent(/pergunta ao emissor se ele recebeu/u);
  });

  it("autorizada não mostra aviso de contingência nem de incerteza", async () => {
    renderDetail(makeDetail());
    await screen.findByRole("region", { name: "Dados da nota" });
    expect(screen.queryByRole("status", { name: "Situação da emissão" })).toBeNull();
  });
});

/** Catálogo de modelos do servidor com a contingência que o emissor oferece na NF-e (o resto da resposta não importa aqui). */
const modelsWith = (contingency: Array<"svc" | "epec" | "offline">) => () => ok({
  branch: null, subtype: null, primary: ["nfe"], more: [], notice: null, provider: { id: "open_notas_br", mode: "simulador", simulated: true },
  items: [{
    model: "nfe", label: "NF-e", engine: "open_notas_br", availability: "disponivel", placement: "principal",
    issuer: { id: "open_notas_br", label: "open_notas_br", simulated: true },
    actions: { cancel: true, correctionLetter: true, voidNumbers: true, pdf: true, eventXml: true }, capabilities: { contingency },
  }],
});

describe("FiscalDocumentDetail — contingência indisponível com o motivo (REQ-F4-119)", () => {
  it("390 px: nota esperando a SEFAZ num emissor sem contingência no modelo → diz que não há contingência e por quê", async () => {
    setViewport(390);
    const { container } = renderDetail(makeDetail({ status: "situacao_incerta", ...pending }), (server) => {
      server.forced.set("GET /api/fiscal/v2/models", modelsWith([]));
    });
    const notice = await situation();
    await within(notice).findByText(/Contingência indisponível/u);
    expect(notice).toHaveTextContent("o emissor open_notas_br não oferece emissão em contingência para NF-e");
    expect(notice).toHaveTextContent(/espera ela voltar/u);
    expect(button(/reenviar/u)).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("processando sem contingência no emissor: o aviso aparece sozinho, sem o texto da incerteza", async () => {
    renderDetail(makeDetail({ status: "processando", ...pending }), (server) => {
      server.forced.set("GET /api/fiscal/v2/models", modelsWith([]));
    });
    const notice = await situation();
    await within(notice).findByText(/Contingência indisponível/u);
    expect(notice).not.toHaveTextContent(/não confirmou se a nota saiu/u);
  });

  it("emissor com contingência no modelo, ou nota autorizada: nada de \"contingência indisponível\"", async () => {
    renderDetail(makeDetail({ status: "situacao_incerta", ...pending }), (server) => {
      server.forced.set("GET /api/fiscal/v2/models", modelsWith(["svc", "epec"]));
    });
    expect(await situation()).toHaveTextContent(/Não emita de novo/u);
    expect(mockedApi.get).toHaveBeenCalledWith("/api/fiscal/v2/models", expect.anything());
    expect(screen.queryByText(/Contingência indisponível/u)).toBeNull();
  });
});