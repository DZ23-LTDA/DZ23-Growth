import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";
import { countersOf, fiscalRoutes, makeDoc, newFake, renderFiscal, type FakeFiscal } from "@/features/fiscal/test-utils";

import { FiscalNotesCard } from "./FiscalNotesCard";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mocked = apiMock(api);
let fake: FakeFiscal;

const callsTo = (path: string) => fake.calls.filter((call) => call.path === path);

function serve(partial: Partial<FakeFiscal> = {}) {
  fake = newFake(partial);
  routeApi(mocked, fiscalRoutes(fake));
}

function mount(phase: "F3" | "F4" = "F4") {
  return renderFiscal(<FiscalNotesCard phase={phase} />, "/dashboard");
}

const card = () => screen.findByRole("article", { name: /Notas fiscais/u });

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
});

describe("Início — cartão Notas fiscais (F4-I7)", () => {
  it("mostra pendentes, rejeitadas e a manifestar com os números do servidor", async () => {
    serve({
      documents: [makeDoc({ status: "processando" }), makeDoc({ status: "enviando" }), makeDoc({ status: "rejeitada" }), makeDoc({ status: "autorizada" })],
      receivedCounters: { toManifest: 4, dueIn7Days: 2 },
    });
    mount();
    const notas = await card();
    expect(await within(notas).findByText("Pendentes")).toBeInTheDocument();
    expect(within(notas).getByRole("group", { name: "Pendentes" })).toHaveTextContent("2");
    expect(within(notas).getByRole("group", { name: "Rejeitadas" })).toHaveTextContent("1");
    expect(within(notas).getByRole("group", { name: "A manifestar" })).toHaveTextContent("4");
    expect(within(notas).getByText("2 vencem em 7 dias")).toBeInTheDocument();
    expect(within(notas).getByText(/De onde veio: /u)).toBeInTheDocument();
    // O navegador só pede os contadores: uma nota por pedido, nada é somado na tela.
    expect(callsTo("/api/fiscal/v2/documents")[0]!.query).toMatchObject({ limit: 1, offset: 0 });
    expect(callsTo("/api/fiscal/v2/received")[0]!.query).toMatchObject({ limit: 1, offset: 0 });
    expect(within(notas).getByRole("link", { name: "Abrir Notas fiscais" })).toHaveAttribute("href", "/dashboard/fiscal");
    // F4-I4: a linha "A manifestar" leva à aba Recebidas, já filtrada (antes caía na lista de emitidas).
    expect(within(notas).getByRole("link", { name: "Ver as notas a manifestar" })).toHaveAttribute("href", "/dashboard/fiscal?aba=recebidas&filtro=a_manifestar");
  });

  it("antes da F4 não aparece e não pergunta nada ao servidor", async () => {
    serve();
    const { container } = mount("F3");
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(fake.calls).toHaveLength(0);
  });

  it("quem não vê notas fiscais não vê o cartão nem gera pedido", async () => {
    accessState.options = { deny: ["fiscal"] };
    serve();
    const { container } = mount();
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(fake.calls).toHaveLength(0);
  });

  it("sem acesso às notas recebidas, a linha 'A manifestar' não existe e as recebidas não são pedidas", async () => {
    accessState.options = { deny: ["fiscal_received"] };
    serve({ receivedCounters: { toManifest: 9, dueIn7Days: 9 } });
    mount();
    const notas = await card();
    await within(notas).findByRole("group", { name: "Pendentes" });
    expect(within(notas).queryByRole("group", { name: "A manifestar" })).toBeNull();
    expect(callsTo("/api/fiscal/v2/received")).toHaveLength(0);
  });

  it("simulação e homologação levam o selo fixo; produção não", async () => {
    serve({ documents: [makeDoc({ status: "processando", environment: "simulacao" })], counters: { ...countersOf([makeDoc({ status: "processando" })]), environment: "simulacao" } });
    const first = mount();
    expect(await within(await card()).findByText("Simulação — sem valor fiscal")).toBeInTheDocument();
    first.unmount();
    serve({ documents: [makeDoc()], counters: { ...countersOf([makeDoc()]), environment: "homologacao" } });
    const second = mount();
    expect(await within(await card()).findByText("Homologação — sem valor fiscal")).toBeInTheDocument();
    second.unmount();
    serve({ documents: [makeDoc()], counters: { ...countersOf([makeDoc()]), environment: "producao" } });
    mount();
    const notas = await card();
    await within(notas).findByRole("group", { name: "Pendentes" });
    expect(within(notas).queryByText(/sem valor fiscal/u)).toBeNull();
  });

  it("carregando: mostra o estado de espera, nunca zero", async () => {
    serve();
    routeApi(mocked, { get: () => new Promise(() => undefined) });
    mount();
    const notas = await card();
    expect(within(notas).getAllByRole("status", { name: "Carregando valor" }).length).toBeGreaterThan(0);
    expect(within(notas).queryByText("0")).toBeNull();
  });

  it("vazio: sem nota nenhuma, diz o passo seguinte e leva às vendas (só para quem emite)", async () => {
    serve({ documents: [], counters: { ...countersOf([]), environment: null } });
    mount();
    const notas = await card();
    expect(await within(notas).findByText("Nenhuma nota emitida ainda. Emita a primeira a partir de uma venda.")).toBeInTheDocument();
    expect(within(notas).getByRole("link", { name: "Emitir a partir de uma venda" })).toHaveAttribute("href", "/dashboard/vendas");
  });

  it("vazio sem permissão de emitir não oferece o caminho de emissão", async () => {
    accessState.options = { denyActions: [["fiscal", "create"]] };
    serve({ documents: [], counters: { ...countersOf([]), environment: null } });
    mount();
    const notas = await card();
    await within(notas).findByText(/Nenhuma nota emitida ainda/u);
    expect(within(notas).queryByRole("link", { name: "Emitir a partir de uma venda" })).toBeNull();
  });

  it("erro das notas: mensagem com 'Tentar de novo', que pede de novo; a falha nunca vira zero", async () => {
    const user = userEvent.setup();
    serve();
    let failing = true;
    fake.overrides.set("GET /api/fiscal/v2/documents", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor das notas não respondeu.");
      return { success: true, data: { items: [], total: 0, counters: { ...countersOf([makeDoc({ status: "rejeitada" })]) } } };
    });
    mount();
    const notas = await card();
    expect(await within(notas).findByText("O servidor das notas não respondeu.")).toBeInTheDocument();
    expect(within(notas).queryByRole("group", { name: "Pendentes" })).toBeNull();
    failing = false;
    await user.click(within(notas).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(notas).findByRole("group", { name: "Rejeitadas" })).toHaveTextContent("1");
  });

  it("403 do servidor: explica o acesso e não oferece tentar de novo", async () => {
    serve();
    fake.overrides.set("GET /api/fiscal/v2/documents", () => {
      throw apiError(403, "FORBIDDEN", "Sem permissão.");
    });
    mount();
    const notas = await card();
    expect(await within(notas).findByText(/Você não tem acesso a este número/u)).toBeInTheDocument();
    expect(within(notas).queryByRole("button", { name: "Tentar de novo" })).toBeNull();
  });

  it("falha só nas recebidas não derruba pendentes e rejeitadas", async () => {
    serve({ documents: [makeDoc({ status: "processando" })] });
    fake.overrides.set("GET /api/fiscal/v2/received", () => {
      throw apiError(500, "INTERNAL", "Recebidas fora do ar.");
    });
    mount();
    const notas = await card();
    expect(await within(notas).findByRole("group", { name: "Pendentes" })).toHaveTextContent("1");
    expect(await within(notas).findByText("Recebidas fora do ar.")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade (cartão, erro e 390 px)", async () => {
    serve({ receivedCounters: { toManifest: 1, dueIn7Days: 1 } });
    const first = mount();
    const notas = await card();
    await within(notas).findByRole("group", { name: "A manifestar" });
    await expectNoAxeViolations(document.body);
    first.unmount();
    setViewport(390);
    serve();
    fake.overrides.set("GET /api/fiscal/v2/documents", () => {
      throw apiError(500, "INTERNAL", "Erro de teste.");
    });
    mount();
    await within(await card()).findByText("Erro de teste.");
    await expectNoAxeViolations(document.body);
  });
});
