import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { PartsPanel } from "./PartsPanel";
import {
  CONSUME_MOVEMENT_ID, ORDER_ID, PART_ITEM_ID, installFake, makeOrder, makePartMovement, makeReservation, newFake, renderOs,
  type FakeServiceOrders, type OsApiMock,
} from "./test-utils";
import type { ServiceOrderStatus } from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;

function renderPanel(status: ServiceOrderStatus = "concluida", access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  return renderOs(<PartsPanel order={makeOrder({ status })} />);
}

const returns = () => fake.bodies.filter((call) => call.method === "POST" && call.path.endsWith("/parts/returns"));

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  mocks.access.options = {};
  fake = newFake({ parts: { movements: [makePartMovement()], reservations: [] } });
  installFake(mockedApi, fake);
});

describe("PartsPanel — peças da OS no estoque (P-c)", () => {
  it("P-c: lista os movimentos do servidor com a peça, a situação e a quantidade com unidade", async () => {
    renderPanel();
    const list = await screen.findByRole("list", { name: "Movimentos das peças" });
    const row = within(list).getByRole("article", { name: /Cabo flat 14 pol\./u });
    expect(within(row).getByText("Consumida: saiu do estoque")).toBeInTheDocument();
    expect(await within(row).findByText("2 UN")).toBeInTheDocument();
    // Valor do servidor (quem vê custo): a tela só mostra.
    expect(within(row).getByText("R$ 37,77")).toBeInTheDocument();
  });

  it("P-c: reservas ativas aparecem como reservadas", async () => {
    fake.parts = { movements: [], reservations: [makeReservation()] };
    renderPanel("em_execucao");
    const list = await screen.findByRole("list", { name: "Peças reservadas" });
    const row = within(list).getByRole("article", { name: /Cabo flat 14 pol\./u });
    expect(within(row).getByText("Reservada para a execução")).toBeInTheDocument();
    expect(await within(row).findByText("2 UN")).toBeInTheDocument();
  });

  it("P-c: sem custo (o servidor omite o valor), nenhum valor em reais aparece", async () => {
    const { valueCents: _omitted, ...withoutValue } = makePartMovement();
    fake.parts = { movements: [withoutValue], reservations: [] };
    renderPanel();
    const list = await screen.findByRole("list", { name: "Movimentos das peças" });
    expect(within(list).queryByText(/R\$/u)).toBeNull();
  });

  it("P-c: devolver peça só aparece na OS concluída e para quem edita", async () => {
    const view = renderPanel("concluida");
    expect(await screen.findByRole("button", { name: /Devolver Cabo flat 14 pol\./u })).toBeInTheDocument();
    view.unmount();

    const billed = renderPanel("faturada");
    await screen.findByRole("list", { name: "Movimentos das peças" });
    expect(screen.queryByRole("button", { name: /Devolver/u })).toBeNull();
    billed.unmount();

    renderPanel("concluida", { denyActions: [["service_orders", "edit"]] });
    await screen.findByRole("list", { name: "Movimentos das peças" });
    expect(screen.queryByRole("button", { name: /Devolver/u })).toBeNull();
  });

  it("valor derivado aparece como estimado e o resultado mostra o real", async () => {
    const user = userEvent.setup();
    renderPanel();
    expect(await screen.findByText("2 UN")).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /Devolver Cabo flat 14 pol\./u }));
    const dialog = await screen.findByRole("dialog", { name: "Devolver peça ao estoque" });
    await user.clear(within(dialog).getByLabelText("Quantidade a devolver"));
    await user.type(within(dialog).getByLabelText("Quantidade a devolver"), "1");
    await user.type(within(dialog).getByLabelText("Motivo da devolução"), "Peça não foi usada");
    await user.click(within(dialog).getByRole("button", { name: "Revisar devolução" }));

    // Confirmação: o efeito no estoque e o valor como ESTIMADO (proporcional à saída, sem conta no navegador).
    const effect = within(dialog).getByRole("group", { name: "Efeito no estoque" });
    expect(within(effect).getByText(/Volta ao estoque/u)).toBeInTheDocument();
    expect(within(effect).getByText("1 UN de Cabo flat 14 pol.")).toBeInTheDocument();
    expect(within(effect).getByText(/estimado/iu)).toBeInTheDocument();
    expect(within(effect).queryByText("R$ 18,88")).toBeNull();
    expect(returns()).toHaveLength(0);

    await user.click(within(dialog).getByRole("button", { name: "Confirmar devolução" }));
    await waitFor(() => expect(returns()).toHaveLength(1));
    const sent = returns()[0]!.body as Record<string, unknown>;
    expect(sent).toMatchObject({ itemId: PART_ITEM_ID, movementId: CONSUME_MOVEMENT_ID, qtyMilli: 1000, reason: "Peça não foi usada" });
    expect(typeof sent.idempotencyKey === "string" && sent.idempotencyKey.length >= 16).toBe(true);
    expect(returns()[0]!.path).toBe(`/api/service-orders/${ORDER_ID}/parts/returns`);

    // Resultado: o valor REAL que o razão calculou.
    const done = await within(dialog).findByRole("status");
    expect(done).toHaveTextContent("Devolução registrada");
    expect(within(dialog).getByText("R$ 18,88")).toBeInTheDocument();
    expect(within(dialog).getByText(/Valor real/u)).toBeInTheDocument();
  });

  it("P-c: quantidade inválida ou motivo curto não deixam revisar", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole("button", { name: /Devolver Cabo flat 14 pol\./u }));
    const dialog = await screen.findByRole("dialog", { name: "Devolver peça ao estoque" });
    await user.clear(within(dialog).getByLabelText("Quantidade a devolver"));
    await user.type(within(dialog).getByLabelText("Quantidade a devolver"), "abc");
    await user.type(within(dialog).getByLabelText("Motivo da devolução"), "ok");
    expect(within(dialog).getByRole("button", { name: "Revisar devolução" })).toBeDisabled();
  });

  it("P-c: a recusa do servidor aparece no diálogo e nada é dado como feito", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/parts/returns`, () => {
      throw apiError(409, "SERVICE_ORDER_PART_RETURN_NOT_ALLOWED", "A devolução de peça é feita com a ordem de serviço concluída e ainda não faturada. Confira o estado da OS.");
    });
    renderPanel();
    await user.click(await screen.findByRole("button", { name: /Devolver Cabo flat 14 pol\./u }));
    const dialog = await screen.findByRole("dialog", { name: "Devolver peça ao estoque" });
    await user.type(within(dialog).getByLabelText("Motivo da devolução"), "Peça não foi usada");
    await user.click(within(dialog).getByRole("button", { name: "Revisar devolução" }));
    await user.click(within(dialog).getByRole("button", { name: "Confirmar devolução" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("concluída e ainda não faturada");
    expect(within(dialog).queryByText("Devolução registrada")).toBeNull();
  });

  it("P-c: carregando, vazio, erro com 'Tentar de novo' e sem permissão", async () => {
    let release: (value: unknown) => void = () => undefined;
    fake.forced.set(`GET /api/service-orders/${ORDER_ID}/parts`, () => new Promise((resolve) => { release = resolve; }));
    const loading = renderPanel();
    expect(await screen.findByText("Carregando as peças…")).toBeInTheDocument();
    release({ success: true, data: { parts: { movements: [], reservations: [] } } });
    expect(await screen.findByText(/Nenhuma peça reservada nem baixada ainda/u)).toBeInTheDocument();
    loading.unmount();

    fake.forced.set(`GET /api/service-orders/${ORDER_ID}/parts`, () => { throw apiError(500, "INTERNAL", "Falha SINTETICA."); });
    const failed = renderPanel();
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    failed.unmount();

    fake.forced.set(`GET /api/service-orders/${ORDER_ID}/parts`, () => { throw apiError(403, "ACCESS_DENIED", "Sem acesso."); });
    const denied = renderPanel();
    expect(await screen.findByText(/não vê as peças/u)).toBeInTheDocument();
    denied.unmount();

    renderPanel("concluida", { deny: ["service_orders"] });
    expect(screen.getByText(/não vê as peças/u)).toBeInTheDocument();
    expect(fake.calls.filter((call) => call.path.endsWith("/parts"))).toHaveLength(3);
  });

  it("P-c: sem violações de acessibilidade em 1280 e em 390 px, com o diálogo aberto", async () => {
    const user = userEvent.setup();
    fake.parts = { movements: [makePartMovement()], reservations: [makeReservation()] };
    const view = renderPanel();
    await screen.findByRole("list", { name: "Movimentos das peças" });
    await expectNoAxeViolations(view.container);
    setViewport(390);
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(view.container);
    await user.click(screen.getByRole("button", { name: /Devolver Cabo flat 14 pol\./u }));
    await screen.findByRole("dialog", { name: "Devolver peça ao estoque" });
    await expectNoAxeViolations(document.body);
  });
});
