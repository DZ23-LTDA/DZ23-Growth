import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { fiscalRoutes, newFake, renderFiscal, type FakeFiscal } from "../test-utils";
import { LegacyDocumentsSection } from "./LegacyDocumentsSection";
import { makeLegacyDocument } from "./legacy-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions }, download: vi.fn() }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("../download", () => ({ triggerDownload: mocks.download }));

const mockedApi = apiMock(api);
let fake: FakeFiscal;

const legacyGets = () => mockedApi.get.mock.calls.filter((call) => call[0] === "/api/fiscal/documents");

function renderSection() {
  return renderFiscal(<LegacyDocumentsSection />, "/dashboard/fiscal");
}

const summary = () => screen.findByText(/^Notas do sistema anterior \(/u);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newFake({ documents: [] });
  routeApi(mockedApi, fiscalRoutes(fake));
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:nota-antiga"), revokeObjectURL: vi.fn() }));
});

describe("LegacyDocumentsSection — notas do sistema anterior (F4-L1, telas)", () => {
  it("lista só as notas do emissor antigo (as do caminho novo já aparecem nas abas), com número, chave, data, valor e situação", async () => {
    const user = userEvent.setup();
    fake.legacyDocuments = [
      makeLegacyDocument({ id: "cccccccc-0000-4000-8000-0000000000a1", providerResponse: { status: "autorizado", numero: "4521", serie: "2", chave_nfe: "35261211222333000181550020000045211000000011", valor_total: 1250.5 } }),
      makeLegacyDocument({ providerId: "open_notas_br", providerResponse: {} }),
      makeLegacyDocument({ type: "nfse", status: "cancelado", providerResponse: { status: "cancelado" }, cancelledAt: "2026-06-20T10:00:00.000Z" }),
    ];
    renderSection();
    await user.click(await summary());
    expect(screen.getByText("Notas do sistema anterior (2)")).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Notas do sistema anterior" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first).toHaveTextContent("NF-e");
    expect(first).toHaveTextContent("Nº 4521 · série 2");
    expect(first).toHaveTextContent("35261211222333000181550020000045211000000011");
    expect(first).toHaveTextContent("12/06/2026");
    expect(first).toHaveTextContent("R$ 1.250,50");
    expect(first).toHaveTextContent("Autorizada");
    expect(second).toHaveTextContent("NFS-e");
    expect(second).toHaveTextContent("Cancelada");
    expect(second).toHaveTextContent("Aguardando número");
    expect(second).toHaveTextContent("—");
  });

  it("some quando não há nenhuma nota do sistema anterior (nada de aba vazia nem aviso)", async () => {
    fake.legacyDocuments = [makeLegacyDocument({ providerId: "open_notas_br" })];
    const view = renderSection();
    await waitFor(() => expect(legacyGets()).toHaveLength(1));
    await waitFor(() => expect(view.container).toBeEmptyDOMElement());
    expect(screen.queryByText(/sistema anterior/u)).toBeNull();
  });

  it("avisa que são só de consulta e que o cancelamento é feito no portal do emissor", async () => {
    const user = userEvent.setup();
    fake.legacyDocuments = [makeLegacyDocument()];
    renderSection();
    await user.click(await summary());
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent("Estas notas foram emitidas pelo sistema anterior. Aqui você só consulta e baixa os arquivos.");
    expect(note).toHaveTextContent("O cancelamento dessas notas é feito no portal do emissor.");
    expect(screen.queryByRole("button", { name: /Cancelar|Emitir|Corrigir/u })).toBeNull();
  });

  it("baixa o XML e o PDF pela API antiga de leitura, com o nome do arquivo pela chave", async () => {
    const user = userEvent.setup();
    const doc = makeLegacyDocument({ providerResponse: { status: "autorizado", numero: "9", chave_nfe: "35261211222333000181550020000000091000000019" } });
    fake.legacyDocuments = [doc];
    const base = fiscalRoutes(fake);
    routeApi(mockedApi, { ...base, get: (path, arg) => (path.includes("/artifacts/") ? new Blob(["conteudo"]) : base.get!(path, arg)) });
    renderSection();
    await user.click(await summary());
    await user.click(screen.getByRole("button", { name: /Baixar XML/u }));
    await waitFor(() => expect(mocks.download).toHaveBeenCalledWith("blob:nota-antiga", "35261211222333000181550020000000091000000019.xml"));
    const call = mockedApi.get.mock.calls.find((entry) => entry[0] === `/api/fiscal/documents/${doc.id}/artifacts/xml`);
    expect(call?.[1]).toMatchObject({ responseType: "blob" });
    await user.click(screen.getByRole("button", { name: /Baixar PDF/u }));
    await waitFor(() => expect(mocks.download).toHaveBeenCalledWith("blob:nota-antiga", "35261211222333000181550020000000091000000019.pdf"));
    expect(mockedApi.get.mock.calls.some((entry) => entry[0] === `/api/fiscal/documents/${doc.id}/artifacts/danfe`)).toBe(true);
  });

  it("falha ao baixar: mostra a mensagem e deixa tentar de novo", async () => {
    const user = userEvent.setup();
    fake.legacyDocuments = [makeLegacyDocument()];
    const base = fiscalRoutes(fake);
    let fail = true;
    routeApi(mockedApi, { ...base, get: (path, arg) => {
      if (path.includes("/artifacts/")) {
        if (fail) throw apiError(409, "FISCAL_PROVIDER_ARTIFACT_UNSUPPORTED", "O emissor não oferece o download desta nota.");
        return new Blob(["x"]);
      }
      return base.get!(path, arg);
    } });
    renderSection();
    await user.click(await summary());
    await user.click(screen.getByRole("button", { name: /Baixar XML/u }));
    expect(await screen.findByRole("alert")).toHaveTextContent("O emissor não oferece o download desta nota.");
    fail = false;
    await user.click(screen.getByRole("button", { name: /Baixar XML/u }));
    await waitFor(() => expect(mocks.download).toHaveBeenCalledTimes(1));
  });

  it("erro ao ler a lista: mensagem curta e 'Tentar de novo' (nunca finge que não há notas)", async () => {
    const user = userEvent.setup();
    let fail = true;
    fake.overrides.set("GET /api/fiscal/documents", () => {
      if (fail) throw apiError(500, "INTERNAL", "Falha ao ler as notas do sistema anterior.");
      return { success: true, data: [makeLegacyDocument()] };
    });
    renderSection();
    expect(await screen.findByText("Falha ao ler as notas do sistema anterior.")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await summary()).toBeInTheDocument();
  });

  it("sem permissão para ver notas fiscais: não aparece e não pergunta nada ao servidor", async () => {
    mocks.access.options = { deny: ["fiscal"] };
    fake.legacyDocuments = [makeLegacyDocument()];
    const view = renderSection();
    expect(view.container).toBeEmptyDOMElement();
    expect(legacyGets()).toHaveLength(0);
  });

  it("FIX-O9 (d): pede só as antigas (?legacy=true) em páginas de 50 e oferece Carregar mais até o fim (cursor do servidor)", async () => {
    const user = userEvent.setup();
    fake.legacyDocuments = Array.from({ length: 60 }, () => makeLegacyDocument());
    renderSection();
    await user.click(await summary());
    const list = screen.getByRole("list", { name: "Notas do sistema anterior" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(50);
    expect((legacyGets()[0]?.[1] as { query?: Record<string, unknown> } | undefined)?.query).toEqual({ legacy: "true", limit: 50 });
    await user.click(screen.getByRole("button", { name: "Carregar mais notas do sistema anterior" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(60));
    expect((legacyGets()[1]?.[1] as { query?: Record<string, unknown> } | undefined)?.query).toEqual({ legacy: "true", limit: 50, cursor: expect.any(String) });
    expect(screen.queryByRole("button", { name: "Carregar mais notas do sistema anterior" })).toBeNull();
    expect(screen.queryByText(/O servidor devolveu o máximo/u)).toBeNull();
  });

  it("sem violações de acessibilidade, em 1280 e em 390 px", async () => {
    const user = userEvent.setup();
    fake.legacyDocuments = [makeLegacyDocument(), makeLegacyDocument({ status: "erro_autorizacao" })];
    const view = renderSection();
    await user.click(await summary());
    await expectNoAxeViolations(view.container);
    setViewport(390);
    await expectNoAxeViolations(view.container);
  });
});
