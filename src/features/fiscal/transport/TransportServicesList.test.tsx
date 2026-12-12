import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { makeModels, renderFiscal } from "../test-utils";
import { TransportServicesList } from "./TransportServicesList";
import {
  INTERSTATE_GAP, PREVIEW_HASH, SERVICE_ID, SERVICE_OS_ID, callsTo, makeCte, makeService, makeTaxPreview, newTransportFake, settle, transportRoutes, type TransportFake,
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

function renderList(model: "cte" | "cteos" | "cte_simplificado" = "cte") {
  return renderFiscal(<TransportServicesList model={model} />);
}

/** Corpo e opções de cada emissão (`POST /api/fiscal/v2/documents`), na ordem das chamadas. */
const issueCalls = () => mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/documents");

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  fake = newTransportFake();
  fake.fiscal.models = makeModels("servicos", "transporte_carga");
  routeApi(mockedApi, transportRoutes(fake));
});

afterEach(() => {
  vi.useRealTimers();
});

const user = () => userEvent.setup({ advanceTimers: () => undefined });

/** Evento "comprovante de entrega registrado" da linha do tempo do servidor. */
const proofEvent = (documentId: string, sequence: number, protocol: string, occurredAt: string) => ({
  id: `ev-proof-${sequence}`, documentId, kind: "comprovante_entrega", sequence, result: "registrado", statusBefore: "autorizada", statusAfter: "autorizada",
  protocol, providerStatus: null, httpStatus: 200, errorCode: null, message: null, actorId: "pessoa-1", actorKind: "pessoa", occurredAt,
});

describe("TransportServicesList — prestações e CT-e (F4-M8a)", () => {
  it("lista a prestação com o trajeto, o valor e o estado do CT-e como o servidor diz", async () => {
    fake.fiscal.documents = [makeCte()];
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    expect(within(item).getByText("R$ 1.200,00")).toBeInTheDocument();
    expect(await within(item).findByText("Autorizada")).toBeInTheDocument();
    expect(within(item).getByRole("link", { name: /Abrir a nota CT-e nº 7/u })).toBeInTheDocument();
  });

  it("FIX-O9 (f): a nota de cada prestação vem do filtro por origem (originKind/originId), não das 100 mais recentes", async () => {
    // Mais de 100 notas de outras prestações, mais novas: a da prestação da tela continua achada pelo servidor.
    fake.fiscal.documents = [
      ...Array.from({ length: 120 }, (_, index) => makeCte({ id: `outra-${index}`, number: String(500 + index), origin: { kind: "prestacao_transporte", id: `outra-prestacao-${index}` } })),
      makeCte(),
    ];
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    expect(await within(item).findByRole("link", { name: /Abrir a nota CT-e nº 7/u })).toBeInTheDocument();
    const lists = callsTo(fake, "GET", /^\/api\/fiscal\/v2\/documents$/u).map((call) => (call.options as { query?: Record<string, unknown> } | undefined)?.query);
    expect(lists).toContainEqual(expect.objectContaining({ originKind: "prestacao_transporte", originId: SERVICE_ID }));
    expect(lists.some((query) => query?.limit === 100)).toBe(false);
  });

  it("estados: carregando, vazio com o próximo passo, erro com Tentar de novo e sem permissão", async () => {
    fake.services = [];
    const first = renderList();
    expect(screen.getByText("Carregando as prestações de transporte…")).toBeInTheDocument();
    expect(await screen.findByText("Nenhuma prestação de transporte ainda")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Nova prestação" })).toBeInTheDocument();
    first.unmount();

    let failing = true;
    fake.forced.set("GET /api/fiscal/v2/transport-services", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return { success: true, data: { items: [makeService()], total: 1 } };
    });
    renderList();
    expect(await screen.findByText("Não foi possível carregar as prestações")).toBeInTheDocument();
    failing = false;
    await user().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("listitem", { name: /Prestação GO → SP/u })).toBeInTheDocument();
  });

  it("sem permissão para ver as notas fiscais: o servidor recusa e a tela explica", async () => {
    fake.forced.set("GET /api/fiscal/v2/transport-services", () => {
      throw apiError(403, "ACCESS_ACTION_DENIED", "Seu perfil não permite.");
    });
    renderList();
    expect(await screen.findByText(/perfil de acesso não inclui as notas fiscais/u)).toBeInTheDocument();
  });

  it("prévia do CT-e mostra impostos do servidor e manda o previewHash ao confirmar", async () => {
    renderList();
    await user().click(await screen.findByRole("button", { name: "Emitir CT-e" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir CT-e/u });
    expect(await within(dialog).findByText(/ICMS/u)).toBeInTheDocument();
    // Exatamente o que o servidor mandou: 17 % sobre R$ 1.200,00 = R$ 204,00; CBS R$ 10,80; IBS (estado) R$ 1,20.
    expect(within(dialog).getByText("R$ 204,00")).toBeInTheDocument();
    expect(within(dialog).getByText(/17 %/u)).toBeInTheDocument();
    expect(within(dialog).getByText("R$ 10,80")).toBeInTheDocument();
    expect(within(dialog).getByText("R$ 1,20")).toBeInTheDocument();
    expect(within(dialog).getByText(/Regra da empresa ainda não validada pelo contador/u)).toBeInTheDocument();

    await user().click(within(dialog).getByRole("button", { name: "Confirmar e emitir" }));
    await waitFor(() => expect(issueCalls()).toHaveLength(1));
    const [, body, options] = issueCalls()[0]!;
    expect(body).toMatchObject({ type: "cte", previewHash: PREVIEW_HASH, origin: { kind: "prestacao_transporte", id: SERVICE_ID } });
    const key = (body as { idempotencyKey: string }).idempotencyKey;
    expect(key.length).toBeGreaterThanOrEqual(16);
    expect((options as { idempotencyKey?: string }).idempotencyKey).toBe(key);
    // O servidor devolveu a nota em processamento: a tela NÃO diz "autorizada".
    expect(await within(dialog).findByRole("status", { name: "Situação da nota" })).toHaveTextContent("Processando…");
    expect(within(dialog).queryByText("Autorizada")).toBeNull();
  });

  it("prévia do CT-e mostra a lacuna da alíquota interestadual e não deixa emitir", async () => {
    fake.forced.set(`POST /api/fiscal/v2/transport-services/${SERVICE_ID}/tax-preview`, () => {
      throw apiError(422, "TAX_CALCULATION_GAPS", "O cálculo recusou.", { gaps: [INTERSTATE_GAP], items: [{ itemId: null, missing: [INTERSTATE_GAP.message] }] });
    });
    renderList();
    await user().click(await screen.findByRole("button", { name: "Emitir CT-e" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir CT-e/u });
    expect(await within(dialog).findByText(/Alíquota interestadual aguardando ato oficial/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/nada a corrigir aqui/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar e emitir" })).toBeNull();
    expect(issueCalls()).toHaveLength(0);
  });

  it("prévia vencida refaz a prévia e pede a confirmação de novo, com chave nova", async () => {
    let first = true;
    fake.forced.set("POST /api/fiscal/v2/documents", () => {
      if (first) {
        first = false;
        throw apiError(409, "FISCAL_PREVIEW_STALE", "A prestação mudou depois da prévia.");
      }
      return { success: true, data: { document: makeCte({ status: "processando" }) } };
    });
    renderList();
    await user().click(await screen.findByRole("button", { name: "Emitir CT-e" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir CT-e/u });
    await user().click(await within(dialog).findByRole("button", { name: "Confirmar e emitir" }));
    await user().click(await within(dialog).findByRole("button", { name: "Abrir a prévia de novo" }));
    await waitFor(() => expect(callsTo(fake, "POST", /tax-preview$/u)).toHaveLength(2));
    await user().click(await within(dialog).findByRole("button", { name: "Confirmar e emitir" }));
    await waitFor(() => expect(issueCalls()).toHaveLength(2));
    const keys = issueCalls().map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("clique duplo em Confirmar e emitir manda uma emissão só", async () => {
    renderList();
    await user().click(await screen.findByRole("button", { name: "Emitir CT-e" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir CT-e/u });
    const confirm = await within(dialog).findByRole("button", { name: "Confirmar e emitir" });
    await user().dblClick(confirm);
    await waitFor(() => expect(issueCalls().length).toBeGreaterThan(0));
    expect(issueCalls()).toHaveLength(1);
  });

  it("CT-e autorizado oferece Comprovante de entrega, Cancelar com o prazo e Carta de correção, pelo que o emissor oferece", async () => {
    fake.fiscal.documents = [makeCte()];
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    expect(await within(item).findByRole("button", { name: "Comprovante de entrega" })).toBeInTheDocument();
    expect(await within(item).findByRole("button", { name: "Cancelar CT-e" })).toBeInTheDocument();
    expect(within(item).getByRole("button", { name: "Carta de correção" })).toBeInTheDocument();
    expect(await within(item).findByText(/Prazo para cancelar: restam 1 dia/u)).toBeInTheDocument();
    await user().click(within(item).getByRole("button", { name: "Cancelar CT-e" }));
    expect(await screen.findByRole("dialog", { name: "Cancelar nota fiscal" })).toBeInTheDocument();
  });

  it("o que o emissor não oferece para o modelo não aparece (sem cancelar, sem carta)", async () => {
    const models = makeModels("servicos", "transporte_carga");
    models.items = models.items.map((entry) => (entry.model === "cte" ? { ...entry, actions: { ...entry.actions!, cancel: false, correctionLetter: false } } : entry));
    fake.fiscal.models = models;
    fake.fiscal.documents = [makeCte()];
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    await within(item).findByRole("button", { name: "Comprovante de entrega" });
    expect(within(item).queryByRole("button", { name: "Cancelar CT-e" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Carta de correção" })).toBeNull();
  });

  it("FIX-O9 (g): comprovante de entrega segue a flag do servidor (deliveryProof false → sem o botão, mesmo no CT-e)", async () => {
    const models = makeModels("servicos", "transporte_carga");
    models.items = models.items.map((entry) => (entry.model === "cte" ? { ...entry, actions: { ...entry.actions!, deliveryProof: false, cancelDeliveryProof: false } } : entry));
    fake.fiscal.models = models;
    fake.fiscal.documents = [makeCte()];
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    await within(item).findByRole("button", { name: "Cancelar CT-e" });
    expect(within(item).queryByRole("button", { name: "Comprovante de entrega" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Cancelar comprovante de entrega" })).toBeNull();
  });

  it("FIX-O9 (g): Cancelar comprovante de entrega — escolhe o comprovante registrado (linha do tempo) e manda o protocolo dele", async () => {
    const cte = makeCte();
    fake.fiscal.documents = [cte];
    const proof = { id: "ev-proof-1", documentId: cte.id, kind: "comprovante_entrega", sequence: 1, result: "registrado", statusBefore: "autorizada", statusAfter: "autorizada",
      protocol: "152260000000444", providerStatus: null, httpStatus: 200, errorCode: null, message: null, actorId: "pessoa-1", actorKind: "pessoa", occurredAt: "2026-12-10T14:00:00.000Z" };
    fake.forced.set(`GET /api/fiscal/v2/documents/${cte.id}`, () => ({ success: true, data: { document: { ...cte, timeline: [proof] } } }));
    fake.forced.set(`POST /api/fiscal/v2/documents/${cte.id}/delivery-proof/cancel`, () => ({ success: true, data: {
      document: cte, event: { id: "ev-cancel-1" }, outcome: { status: "registrado", protocol: "152260000000555", sequence: 2, rejection: null }, replayed: false } }));
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    await user().click(await within(item).findByRole("button", { name: "Cancelar comprovante de entrega" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar comprovante de entrega" });
    expect(await within(dialog).findByText(/152260000000444/u)).toBeInTheDocument();
    await user().click(within(dialog).getByRole("button", { name: "Confirmar o cancelamento do comprovante" }));
    await waitFor(() => expect(callsTo(fake, "POST", /delivery-proof\/cancel$/u)).toHaveLength(1));
    const body = callsTo(fake, "POST", /delivery-proof\/cancel$/u)[0]!.body as { proofProtocol: string; idempotencyKey: string };
    expect(body.proofProtocol).toBe("152260000000444");
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(await within(dialog).findByText(/Cancelamento do comprovante registrado/u)).toBeInTheDocument();
  });

  it("FIX-O10 (f): com um comprovante ativo só, ele já vem escolhido e o botão confirma sem pedir escolha", async () => {
    const cte = makeCte();
    fake.fiscal.documents = [cte];
    fake.forced.set(`GET /api/fiscal/v2/documents/${cte.id}`, () => ({ success: true, data: { document: { ...cte, timeline: [proofEvent(cte.id, 1, "152260000000444", "2026-12-10T14:00:00.000Z")] } } }));
    fake.forced.set(`POST /api/fiscal/v2/documents/${cte.id}/delivery-proof/cancel`, () => ({ success: true, data: {
      document: cte, event: { id: "ev-cancel-1" }, outcome: { status: "registrado", protocol: "152260000000555", sequence: 2, rejection: null }, replayed: false } }));
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    await user().click(await within(item).findByRole("button", { name: "Cancelar comprovante de entrega" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar comprovante de entrega" });
    expect(await within(dialog).findByText(/Comprovante: protocolo 152260000000444/u)).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Comprovante a cancelar")).toBeNull();
    const confirm = within(dialog).getByRole("button", { name: "Confirmar o cancelamento do comprovante" });
    expect(confirm).toBeEnabled();
    // J1 (auditoria): confirmar de fato e conferir o protocolo do comprovante único que foi enviado.
    await user().click(confirm);
    await waitFor(() => expect(callsTo(fake, "POST", /delivery-proof\/cancel$/u)).toHaveLength(1));
    expect((callsTo(fake, "POST", /delivery-proof\/cancel$/u)[0]!.body as { proofProtocol: string }).proofProtocol).toBe("152260000000444");
  });

  it("FIX-O10 (f): com mais de um comprovante ativo nenhum vem escolhido; só confirma depois da escolha explícita", async () => {
    const cte = makeCte();
    fake.fiscal.documents = [cte];
    const timeline = [
      proofEvent(cte.id, 1, "152260000000111", "2026-12-09T10:00:00.000Z"),
      proofEvent(cte.id, 2, "152260000000222", "2026-12-10T14:00:00.000Z"),
    ];
    fake.forced.set(`GET /api/fiscal/v2/documents/${cte.id}`, () => ({ success: true, data: { document: { ...cte, timeline } } }));
    fake.forced.set(`POST /api/fiscal/v2/documents/${cte.id}/delivery-proof/cancel`, () => ({ success: true, data: {
      document: cte, event: { id: "ev-cancel-1" }, outcome: { status: "registrado", protocol: "152260000000555", sequence: 3, rejection: null }, replayed: false } }));
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    await user().click(await within(item).findByRole("button", { name: "Cancelar comprovante de entrega" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar comprovante de entrega" });
    const select = await within(dialog).findByLabelText("Comprovante a cancelar");
    expect(select).toHaveValue("");
    // Cada comprovante aparece com o protocolo e a data; nenhum é o "padrão".
    expect(within(dialog).getByRole("option", { name: /Protocolo 152260000000111 · .*09\/12\/2026/u })).toBeInTheDocument();
    expect(within(dialog).getByRole("option", { name: /Protocolo 152260000000222 · .*10\/12\/2026/u })).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Confirmar o cancelamento do comprovante" });
    expect(confirm).toBeDisabled();
    await user().click(confirm);
    expect(callsTo(fake, "POST", /delivery-proof\/cancel$/u)).toHaveLength(0);

    await user().selectOptions(select, "152260000000111");
    expect(confirm).toBeEnabled();
    await user().click(confirm);
    await waitFor(() => expect(callsTo(fake, "POST", /delivery-proof\/cancel$/u)).toHaveLength(1));
    expect((callsTo(fake, "POST", /delivery-proof\/cancel$/u)[0]!.body as { proofProtocol: string }).proofProtocol).toBe("152260000000111");
  });

  it("FIX-O10 (a): se a leitura das ações do emissor falha, avisa e oferece Tentar de novo; ao conseguir, os botões aparecem", async () => {
    fake.fiscal.documents = [makeCte()];
    let failing = true;
    fake.forced.set("GET /api/fiscal/v2/models", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return ok(fake.fiscal.models);
    });
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    const warning = await within(item).findByText(/Não foi possível saber quais ações o emissor oferece/u);
    expect(warning).toHaveTextContent("comprovante de entrega e carta de correção");
    expect(within(item).queryByRole("button", { name: "Comprovante de entrega" })).toBeNull();
    failing = false;
    await user().click(within(item).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(item).findByRole("button", { name: "Comprovante de entrega" })).toBeInTheDocument();
    expect(within(item).getByRole("button", { name: "Cancelar comprovante de entrega" })).toBeInTheDocument();
    expect(within(item).queryByText(/Não foi possível saber quais ações o emissor oferece/u)).toBeNull();
  });

  it("J1 (auditoria): no CT-e OS o aviso de falha na leitura das ações não cita comprovante de entrega (esse modelo não tem), só a carta de correção", async () => {
    fake.fiscal.models = makeModels("servicos", "transporte_passageiros");
    fake.services = [makeService({ id: SERVICE_OS_ID, kind: "pessoas_valores", osService: "transporte_pessoas", cargo: null, transportedKeys: [] })];
    fake.fiscal.documents = [makeCte({ type: "cteos", origin: { kind: "prestacao_transporte", id: SERVICE_OS_ID } })];
    fake.forced.set("GET /api/fiscal/v2/models", () => { throw apiError(500, "INTERNAL", "O servidor não respondeu."); });
    renderList("cteos");
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    const warning = await within(item).findByText(/Não foi possível saber quais ações o emissor oferece/u);
    expect(warning).toHaveTextContent("a carta de correção fica indisponível");
    expect(warning).not.toHaveTextContent(/comprovante/iu);
  });

  it("CT-e OS (modelo 67) não tem comprovante de entrega e a nota ainda em processamento só mostra o estado", async () => {
    fake.fiscal.models = makeModels("servicos", "transporte_passageiros");
    fake.services = [makeService({ id: SERVICE_OS_ID, kind: "pessoas_valores", osService: "transporte_pessoas", cargo: null, transportedKeys: [] })];
    fake.fiscal.documents = [makeCte({ type: "cteos", origin: { kind: "prestacao_transporte", id: SERVICE_OS_ID } })];
    renderList("cteos");
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    await within(item).findByText("Autorizada");
    expect(within(item).queryByRole("button", { name: "Comprovante de entrega" })).toBeNull();
  });

  it("FIX-O9 (27): enquanto a nota da prestação não foi lida, nem Editar nem Emitir aparecem", async () => {
    fake.fiscal.documents = [];
    fake.forced.set("GET /api/fiscal/v2/documents", () => new Promise(() => undefined));
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    expect(within(item).queryByRole("button", { name: "Editar prestação" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Emitir CT-e" })).toBeNull();
  });

  it("prestação com CT-e vivo não pode ser editada; sem nota, pode", async () => {
    fake.fiscal.documents = [makeCte({ status: "processando", accessKey: null })];
    const first = renderList();
    const locked = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    await within(locked).findByText("Processando…");
    expect(within(locked).queryByRole("button", { name: "Editar prestação" })).toBeNull();
    expect(within(locked).getByText(/Prestação travada/u)).toBeInTheDocument();
    expect(within(locked).queryByRole("button", { name: "Emitir CT-e" })).toBeNull();
    first.unmount();

    fake.fiscal.documents = [];
    renderList();
    const open = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    expect(await within(open).findByRole("button", { name: "Editar prestação" })).toBeInTheDocument();
  });

  it("CT-e rejeitado mostra o motivo e permite emitir de novo (a tentativa nova é do servidor)", async () => {
    fake.fiscal.documents = [makeCte({ status: "rejeitada", accessKey: null, rejection: { code: "539", message: "Rejeição: duplicidade de CT-e." } })];
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    expect(await within(item).findByText(/duplicidade de CT-e/u)).toBeInTheDocument();
    expect(within(item).getByRole("button", { name: "Emitir CT-e" })).toBeInTheDocument();
  });

  it("quem só vê não cria, não emite e não edita", async () => {
    accessState.options = { denyActions: [["fiscal", "create"], ["fiscal", "edit"], ["fiscal", "delete"]] };
    fake.fiscal.documents = [makeCte()];
    renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    await within(item).findByText("Autorizada");
    expect(screen.queryByRole("button", { name: "Nova prestação" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Comprovante de entrega" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Cancelar CT-e" })).toBeNull();
  });

  it("390 px: cartões sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    fake.fiscal.documents = [makeCte()];
    const view = renderList();
    const item = await screen.findByRole("listitem", { name: /Prestação GO → SP/u });
    await within(item).findByText("Autorizada");
    // As ações da nota (emissor e prazo de cancelamento) chegam depois: espera tudo assentar antes de medir.
    await within(item).findByText(/Prazo para cancelar/u);
    await settle();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    expect(view.container.querySelector("[class*='overflow-x']")).toBeNull();
    await expectNoAxeViolations(view.container);
  });

  it("prévia mostra o selo de simulação quando o emissor é simulado", async () => {
    fake.fiscal.models = makeModels("servicos", "transporte_carga", { provider: { id: "open_notas_br", mode: "simulador", simulated: true } });
    fake.taxPreview = makeTaxPreview();
    renderList();
    await user().click(await screen.findByRole("button", { name: "Emitir CT-e" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir CT-e/u });
    expect(await within(dialog).findByText("Simulação — sem valor fiscal")).toBeInTheDocument();
  });
});
