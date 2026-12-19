import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { LaborTimer } from "./LaborTimer";
import { CATALOG_SERVICE_ID, ORDER_ID, TECHNICIAN, TECHNICIAN_2, installFake, makeLabor, makeOrder, newFake, renderOs, type FakeServiceOrders, type OsApiMock } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions, ownOnly: false } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return {
    useAccess: () => {
      const base = fakeAccess(mocks.access.options);
      if (!mocks.access.ownOnly) return base;
      return {
        ...base,
        access: {
          profileId: "p-tecnico", profileName: "Técnico", isOwner: false,
          grants: [{ resource: "service_orders", actions: ["view", "create", "edit"], ownOnly: true }],
          scopes: { bankAccountIds: "all", costCenterIds: "all" },
        },
      };
    },
  };
});

const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;

function renderTimer(status: "em_execucao" | "concluida" = "em_execucao", access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  return renderOs(<LaborTimer order={makeOrder({ status })} />);
}

const posts = (suffix: string) => fake.bodies.filter((call) => call.method === "POST" && call.path.endsWith(suffix));

async function pickService(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Serviço de mão de obra"), "Troca");
  await user.click(await screen.findByRole("button", { name: /Troca de tela/u }));
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  mocks.access.options = {};
  mocks.access.ownOnly = false;
  fake = newFake({ labor: [makeLabor()] });
  installFake(mockedApi, fake);
});

describe("LaborTimer — apontamento de mão de obra (F5-E5)", () => {
  it("mostra os minutos, o valor hora e o total que o servidor calculou (95 min a R$ 120,00/h = R$ 190,00)", async () => {
    renderTimer();
    const list = await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    const row = within(list).getAllByRole("listitem")[0]!;
    expect(within(row).getByText("95 min")).toBeInTheDocument();
    expect(within(row).getByText("R$ 120,00 por hora")).toBeInTheDocument();
    expect(within(row).getByText("R$ 190,00")).toBeInTheDocument();
  });

  it("G-22: liga o cronômetro com o serviço do catálogo e o técnico da OS, e para pelo relógio do servidor (os minutos do stop aparecem)", async () => {
    const user = userEvent.setup();
    // O apontamento anterior tem 30 min: os "95 min" só podem vir da resposta do stop.
    fake.labor = [makeLabor({ minutes: 30, totalCents: 6000 })];
    renderTimer();
    const list = await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    expect(within(list).queryByText("95 min")).toBeNull();
    await pickService(user);
    await user.click(screen.getByRole("button", { name: "Iniciar cronômetro" }));
    await waitFor(() => expect(posts("/labor/start")).toHaveLength(1));
    const sent = posts("/labor/start")[0]!.body as Record<string, unknown>;
    expect(sent).toMatchObject({ serviceProductId: CATALOG_SERVICE_ID, technicianMemberId: TECHNICIAN });
    expect(typeof sent.idempotencyKey === "string" && sent.idempotencyKey.length >= 16).toBe(true);
    await user.click(await screen.findByRole("button", { name: "Parar cronômetro" }));
    await waitFor(() => expect(posts("/stop")).toHaveLength(1));
    expect(posts("/stop")[0]!.path).toBe(`/api/service-orders/${ORDER_ID}/labor/11111111-0000-4000-8000-0000000000aa/stop`);
    const after = await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    await waitFor(() => expect(within(after).getAllByRole("listitem")).toHaveLength(2));
    expect(await within(after).findAllByText("95 min")).toHaveLength(1);
    expect(within(after).getAllByText("30 min")).toHaveLength(1);
    expect(within(after).queryByText("Cronômetro correndo")).toBeNull();
  });

  it("G-18: 'Cancelar' de apontamento lançado só aparece para quem aprova; o cronômetro correndo segue cancelável por quem edita", async () => {
    fake.labor = [makeLabor(), makeLabor({ id: "11111111-0000-4000-8000-0000000000cc", status: "em_andamento", endedAt: null, minutes: null, totalCents: null, itemId: null })];
    renderTimer("em_execucao", { denyActions: [["service_orders", "approve"]] });
    await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    expect(screen.queryByRole("button", { name: "Cancelar apontamento de 95 min" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancelar apontamento de cronômetro correndo" })).toBeInTheDocument();
  });

  it("P-b: o apontamento mostra o nome do técnico e o seletor escolhe pelo nome", async () => {
    const user = userEvent.setup();
    renderTimer();
    const list = await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    expect(await within(list).findByText(/Lucas Pereira/u)).toBeInTheDocument();
    expect(within(list).queryByText(new RegExp(TECHNICIAN, "u"))).toBeNull();
    await pickService(user);
    const select = screen.getByLabelText("Técnico");
    await within(select).findByRole("option", { name: "Ana Ribeiro" });
    await user.selectOptions(select, "Ana Ribeiro");
    await user.click(screen.getByRole("button", { name: "Iniciar cronômetro" }));
    await waitFor(() => expect(posts("/labor/start")).toHaveLength(1));
    expect((posts("/labor/start")[0]!.body as Record<string, unknown>).technicianMemberId).toBe(TECHNICIAN_2);
  });

  it("P-b: 'só os seus' aponta só a própria mão de obra (sem escolher outro técnico)", async () => {
    const user = userEvent.setup();
    mocks.access.ownOnly = true;
    renderTimer();
    await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    expect(screen.getByLabelText("Técnico")).toBeDisabled();
    await pickService(user);
    await user.click(screen.getByRole("button", { name: "Iniciar cronômetro" }));
    await waitFor(() => expect(posts("/labor/start")).toHaveLength(1));
    expect(posts("/labor/start")[0]!.body).not.toHaveProperty("technicianMemberId");
  });

  it("lança horas manualmente com início e fim", async () => {
    const user = userEvent.setup();
    renderTimer();
    await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    await pickService(user);
    await user.click(screen.getByRole("button", { name: "Lançar horas manualmente" }));
    fireEvent.change(screen.getByLabelText("Início"), { target: { value: "2026-12-15T09:00" } });
    fireEvent.change(screen.getByLabelText("Fim"), { target: { value: "2026-12-15T10:35" } });
    await user.click(screen.getByRole("button", { name: "Lançar horas" }));
    await waitFor(() => expect(posts("/labor/manual")).toHaveLength(1));
    const sent = posts("/labor/manual")[0]!.body as { startedAt: string; endedAt: string; serviceProductId: string };
    expect(sent.serviceProductId).toBe(CATALOG_SERVICE_ID);
    // O servidor pede instantes com fuso (ISO); o minuto de diferença é dele, a tela só manda os dois.
    expect(new Date(sent.endedAt).getTime() - new Date(sent.startedAt).getTime()).toBe(95 * 60_000);
    expect(sent.startedAt).toMatch(/Z$/u);
  });

  it("dois apontamentos abertos do mesmo técnico na mesma OS: mostra o 409 do servidor", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/labor/start`, () => {
      throw apiError(409, "SERVICE_ORDER_LABOR_OVERLAP", "Este técnico já tem um apontamento aberto nesta ordem de serviço. Pare o cronômetro antes de ligar outro.");
    });
    renderTimer();
    await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    await pickService(user);
    await user.click(screen.getByRole("button", { name: "Iniciar cronômetro" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("já tem um apontamento aberto");
  });

  it("fora da execução não liga cronômetro e diz por quê", async () => {
    renderTimer("concluida");
    await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    expect(screen.queryByRole("button", { name: "Iniciar cronômetro" })).toBeNull();
    expect(screen.getByText(/só liga com a OS em execução/u)).toBeInTheDocument();
  });

  it("cancelar um apontamento pede o motivo", async () => {
    const user = userEvent.setup();
    renderTimer();
    await user.click(await screen.findByRole("button", { name: "Cancelar apontamento de 95 min" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar o apontamento" });
    expect(within(dialog).getByRole("button", { name: "Cancelar o apontamento" })).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Motivo"), "Lançado na OS errada");
    await user.click(within(dialog).getByRole("button", { name: "Cancelar o apontamento" }));
    await waitFor(() => expect(posts("/cancel")).toHaveLength(1));
    expect(posts("/cancel")[0]!.body).toMatchObject({ reason: "Lançado na OS errada" });
  });

  it("sem permissão de editar a OS, só lê os apontamentos", async () => {
    renderTimer("em_execucao", { denyActions: [["service_orders", "edit"]] });
    await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    expect(screen.queryByRole("button", { name: "Iniciar cronômetro" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Cancelar apontamento/u })).toBeNull();
  });

  it("sem apontamentos mostra o vazio com o passo seguinte", async () => {
    fake.labor = [];
    renderTimer();
    expect(await screen.findByText("Nenhuma hora lançada ainda. Ligue o cronômetro ou lance as horas à mão.")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade em 1280 e em 390 px", async () => {
    const view = renderTimer();
    await screen.findByRole("list", { name: "Apontamentos de mão de obra" });
    await expectNoAxeViolations(view.container);
    setViewport(390);
    await expectNoAxeViolations(view.container);
  });
});
