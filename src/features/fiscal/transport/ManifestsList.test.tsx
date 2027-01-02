import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { makeModels, renderFiscal } from "../test-utils";
import type { MdfeStatusView } from "./api";
import { ManifestsList } from "./ManifestsList";
import {
  MANIFEST_ID, MDFE_DOC_ID, MDFE_PREVIEW_HASH, callsTo, makeManifest, makeMdfe, newTransportFake, settle, transportRoutes, type TransportFake,
} from "./transport-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
let fake: TransportFake;

const NOW = "2026-12-10T15:00:00.000Z";
const ABERTO: MdfeStatusView = { document: makeMdfe(), closure: { state: "aberto", protocol: null, closedAt: null }, addedDrivers: [], includedDocuments: [] };

const issueCalls = () => mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/documents");
const user = () => userEvent.setup({ advanceTimers: () => undefined });
const manifestItem = () => screen.findByRole("listitem", { name: /Manifesto GO → SP/u });

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  fake = newTransportFake();
  fake.fiscal.models = makeModels("servicos", "transporte_carga");
  fake.fiscal.documents = [makeMdfe()];
  fake.statuses.set(MDFE_DOC_ID, { ...ABERTO, closure: { ...ABERTO.closure } });
  routeApi(mockedApi, transportRoutes(fake));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ManifestsList — manifestos e MDF-e (F4-M8a)", () => {
  it("lista o manifesto com o percurso, o veículo, os condutores e o estado do MDF-e", async () => {
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    expect(await within(item).findByText("Autorizada")).toBeInTheDocument();
    expect(within(item).getByText(/ABC1D23/u)).toBeInTheDocument();
    expect(within(item).getByText(/Via MG/u)).toBeInTheDocument();
    expect(await within(item).findByText(/José da Silva/u)).toBeInTheDocument();
    expect(within(item).getByRole("link", { name: /Abrir a nota MDF-e nº 9/u })).toBeInTheDocument();
  });

  it("CPF do condutor aparece mascarado e o número inteiro nunca chega à tela", async () => {
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    expect(await within(item).findByText(/\*\*\*\.456\.789-\*\*/u)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\d{3}\.\d{3}\.\d{3}-\d{2}/u);
    expect(document.body.textContent).not.toMatch(/\d{11}/u);
  });

  it("MDF-e autorizado e aberto oferece Encerrar, Incluir condutor e Cancelar com o prazo", async () => {
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    expect(await within(item).findByRole("button", { name: "Encerrar MDF-e" })).toBeInTheDocument();
    expect(within(item).getByRole("button", { name: "Incluir condutor" })).toBeInTheDocument();
    expect(await within(item).findByRole("button", { name: "Cancelar MDF-e" })).toBeInTheDocument();
    expect(await within(item).findByText(/Prazo para cancelar: restam 1 dia/u)).toBeInTheDocument();
    // Sem carregamento posterior não há inclusão de NF-e.
    expect(within(item).queryByRole("button", { name: "Incluir NF-e" })).toBeNull();
  });

  it("cancelar MDF-e encerrado não aparece, nem encerrar nem incluir condutor", async () => {
    fake.statuses.set(MDFE_DOC_ID, { ...ABERTO, closure: { state: "encerrado", protocol: "152260000000111", closedAt: "2026-12-10T16:00:00.000Z" } });
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    expect(await within(item).findByText(/Encerrado/u)).toBeInTheDocument();
    expect(within(item).getByText(/152260000000111/u)).toBeInTheDocument();
    expect(within(item).queryByRole("button", { name: "Cancelar MDF-e" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Encerrar MDF-e" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Incluir condutor" })).toBeNull();
  });

  it("encerramento pedido e ainda sem resposta é mostrado como pendente, nunca como encerrado", async () => {
    fake.statuses.set(MDFE_DOC_ID, { ...ABERTO, closure: { state: "encerramento_pendente", protocol: null, closedAt: null } });
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    expect(await within(item).findByText(/Encerramento pedido: aguardando a autoridade/u)).toBeInTheDocument();
    expect(within(item).queryByRole("button", { name: "Encerrar MDF-e" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Cancelar MDF-e" })).toBeNull();
  });

  it("carregamento posterior oferece Incluir NF-e", async () => {
    fake.manifests = [makeManifest({ laterLoading: true, unloading: [{ cityIbge: "3550308", cteKeys: [], nfeKeys: [] }] })];
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    expect(await within(item).findByRole("button", { name: "Incluir NF-e" })).toBeInTheDocument();
  });

  it("FIX-O9 (g): encerrar, incluir condutor e incluir NF-e seguem as flags do emissor (sem a flag, sem o botão)", async () => {
    const models = makeModels("servicos", "transporte_carga");
    models.items = models.items.map((entry) => (entry.model === "mdfe" ? { ...entry, actions: { ...entry.actions!, close: false, includeDriver: false, includeDfe: false } } : entry));
    fake.fiscal.models = models;
    fake.manifests = [makeManifest({ laterLoading: true, unloading: [{ cityIbge: "3550308", cteKeys: [], nfeKeys: [] }] })];
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    expect(await within(item).findByRole("button", { name: "Cancelar MDF-e" })).toBeInTheDocument();
    // FIX-O10 (g): "Cancelar MDF-e" não depende das flags; só se afirma a ausência depois que a leitura dos modelos respondeu.
    await waitFor(() => expect(callsTo(fake, "GET", /\/fiscal\/v2\/models$/u).length).toBeGreaterThan(0));
    await settle();
    expect(within(item).queryByRole("button", { name: "Encerrar MDF-e" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Incluir condutor" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Incluir NF-e" })).toBeNull();
  });

  it("FIX-O10 (a): se a leitura das ações do emissor falha, avisa e oferece Tentar de novo; ao conseguir, os botões aparecem", async () => {
    fake.manifests = [makeManifest({ laterLoading: true, unloading: [{ cityIbge: "3550308", cteKeys: [], nfeKeys: [] }] })];
    let failing = true;
    fake.forced.set("GET /api/fiscal/v2/models", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return ok(fake.fiscal.models);
    });
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    const warning = await within(item).findByText(/Não foi possível saber quais ações o emissor oferece/u);
    expect(warning).toHaveTextContent("encerrar, incluir condutor e incluir NF-e");
    expect(within(item).queryByRole("button", { name: "Encerrar MDF-e" })).toBeNull();
    failing = false;
    await user().click(within(item).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(item).findByRole("button", { name: "Encerrar MDF-e" })).toBeInTheDocument();
    expect(within(item).getByRole("button", { name: "Incluir condutor" })).toBeInTheDocument();
    expect(within(item).getByRole("button", { name: "Incluir NF-e" })).toBeInTheDocument();
    expect(within(item).queryByText(/Não foi possível saber quais ações o emissor oferece/u)).toBeNull();
  });

  it("FIX-O10 (b): quando não consegue ler o MDF-e do manifesto, o aviso diz que emitir e editar ficam indisponíveis", async () => {
    fake.forced.set("GET /api/fiscal/v2/documents", () => {
      throw apiError(500, "INTERNAL", "O servidor não respondeu.");
    });
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    const warning = await within(item).findByText(/Não foi possível ler o MDF-e deste manifesto agora/u);
    expect(warning).toHaveTextContent("emitir e editar ficam indisponíveis até conseguir");
    expect(within(item).queryByRole("button", { name: "Editar manifesto" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Emitir MDF-e" })).toBeNull();
  });

  it("MDF-e em processamento só mostra o estado do servidor, sem ações de evento", async () => {
    fake.fiscal.documents = [makeMdfe({ status: "processando", accessKey: null, number: null, protocol: null })];
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    expect(await within(item).findByText("Processando…")).toBeInTheDocument();
    expect(within(item).queryByRole("button", { name: "Encerrar MDF-e" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Emitir MDF-e" })).toBeNull();
  });

  it("emitir MDF-e abre a prévia do servidor (sem tributo) e confirma com o previewHash", async () => {
    fake.fiscal.documents = [];
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    await user().click(await within(item).findByRole("button", { name: "Emitir MDF-e" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir MDF-e/u });
    expect(await within(dialog).findByText(/sem tributo/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/ABC1D23/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/\*\*\*\.456\.789-\*\*/u)).toBeInTheDocument();
    await user().click(within(dialog).getByRole("button", { name: "Confirmar e emitir" }));
    await waitFor(() => expect(issueCalls()).toHaveLength(1));
    const [, body, options] = issueCalls()[0]!;
    expect(body).toMatchObject({ type: "mdfe", previewHash: MDFE_PREVIEW_HASH, origin: { kind: "manifesto", id: MANIFEST_ID } });
    expect((options as { idempotencyKey?: string }).idempotencyKey).toBe((body as { idempotencyKey: string }).idempotencyKey);
    expect(await within(dialog).findByRole("status", { name: "Situação da nota" })).toHaveTextContent("Processando…");
  });

  it("R-27-25: MDF-e que a trava não deixa sair mostra o aviso do servidor na prévia", async () => {
    const notice = "Este documento (MDF-e) não vai sair pelo DZ23: a data da operação é 31/12/2026, a nota sairia em 04/01/2027. Fale com o seu contador.";
    fake.fiscal.documents = [];
    fake.manifestWarnings = [notice];
    renderFiscal(<ManifestsList />);
    await user().click(await within(await manifestItem()).findByRole("button", { name: "Emitir MDF-e" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir MDF-e/u });
    expect(within(await within(dialog).findByRole("list", { name: "Avisos" })).getByText(notice)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirmar e emitir" })).toBeDisabled();
  });

  it("FIX-O9 (27): enquanto o MDF-e do manifesto não foi lido, nem Editar nem Emitir aparecem", async () => {
    fake.fiscal.documents = [];
    fake.forced.set("GET /api/fiscal/v2/documents", () => new Promise(() => undefined));
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    expect(within(item).queryByRole("button", { name: "Editar manifesto" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Emitir MDF-e" })).toBeNull();
  });

  it("manifesto com MDF-e vivo não pode ser editado", async () => {
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    await within(item).findByText("Autorizada");
    expect(within(item).queryByRole("button", { name: "Editar manifesto" })).toBeNull();
    expect(within(item).getByText(/Manifesto travado/u)).toBeInTheDocument();
  });

  it("faixa Manifestos abertos mostra a quantidade do servidor", async () => {
    fake.openAlerts = [
      { manifestId: MANIFEST_ID, documentId: MDFE_DOC_ID, alertDate: "2026-12-10", openDays: 3, authorizedAt: "2026-12-07T10:00:00.000Z", accessKey: null },
      { manifestId: "eeeeeeee-0000-4000-8000-000000000009", documentId: "aaaaaaaa-1111-4000-8000-000000000009", alertDate: "2026-12-10", openDays: 5, authorizedAt: "2026-12-05T10:00:00.000Z", accessKey: null },
      { manifestId: MANIFEST_ID, documentId: MDFE_DOC_ID, alertDate: "2026-12-09", openDays: 2, authorizedAt: "2026-12-07T10:00:00.000Z", accessKey: null },
    ];
    renderFiscal(<ManifestsList />);
    const banner = await screen.findByRole("status", { name: "Manifestos abertos" });
    expect(banner).toHaveTextContent("2 manifestos abertos");
    expect(banner).toHaveTextContent("há 5 dias");
  });

  it("sem alerta, a faixa de manifestos abertos não aparece", async () => {
    renderFiscal(<ManifestsList />);
    await manifestItem();
    expect(screen.queryByRole("status", { name: "Manifestos abertos" })).toBeNull();
  });

  it("estados: vazio com o próximo passo, erro com Tentar de novo e sem permissão", async () => {
    fake.manifests = [];
    const first = renderFiscal(<ManifestsList />);
    expect(await screen.findByText("Nenhum manifesto ainda")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Novo manifesto" })).toBeInTheDocument();
    first.unmount();

    let failing = true;
    fake.forced.set("GET /api/fiscal/v2/manifests", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return { success: true, data: { items: [makeManifest()], total: 1 } };
    });
    const second = renderFiscal(<ManifestsList />);
    expect(await screen.findByText("Não foi possível carregar os manifestos")).toBeInTheDocument();
    failing = false;
    await user().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await manifestItem()).toBeInTheDocument();
    second.unmount();

    fake.forced.set("GET /api/fiscal/v2/manifests", () => {
      throw apiError(403, "ACCESS_ACTION_DENIED", "Seu perfil não permite.");
    });
    renderFiscal(<ManifestsList />);
    expect(await screen.findByText(/perfil de acesso não inclui as notas fiscais/u)).toBeInTheDocument();
  });

  it("quem só vê não cria, não emite e não dispara eventos", async () => {
    accessState.options = { denyActions: [["fiscal", "create"], ["fiscal", "edit"], ["fiscal", "delete"]] };
    renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    await within(item).findByText("Autorizada");
    expect(screen.queryByRole("button", { name: "Novo manifesto" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Encerrar MDF-e" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Cancelar MDF-e" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Incluir condutor" })).toBeNull();
  });

  it("390 px: cartões sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    fake.openAlerts = [{ manifestId: MANIFEST_ID, documentId: MDFE_DOC_ID, alertDate: "2026-12-10", openDays: 3, authorizedAt: "2026-12-07T10:00:00.000Z", accessKey: null }];
    const view = renderFiscal(<ManifestsList />);
    const item = await manifestItem();
    await within(item).findByRole("button", { name: "Encerrar MDF-e" });
    await within(item).findByRole("button", { name: "Cancelar MDF-e" });
    await settle();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    expect(view.container.querySelector("[class*='overflow-x']")).toBeNull();
    await expectNoAxeViolations(view.container);
  });
});
