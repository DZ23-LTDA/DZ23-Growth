import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";

import { ANA, ANA_NAME, LUCAS, LUCAS_NAME, NOW, TIME_OFF_ID, agendaUser, br, installAgendaFake, newAgendaFake, renderAgenda, type AgendaApiMock, type AgendaFake } from "./test-utils";
import { WorkingHoursSettings } from "./WorkingHoursSettings";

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
          profileId: "perfil-tecnico", profileName: "Técnico", isOwner: false,
          grants: [{ resource: "calendar", actions: ["view", "edit"], ownOnly: true }],
          scopes: { bankAccountIds: "all", costCenterIds: "all" },
        },
      };
    },
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const mockedApi = api as unknown as AgendaApiMock;
let fake: AgendaFake;
const puts = () => fake.bodies.filter((entry) => entry.method === "PUT");

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  setViewport(1280);
  mocks.access.options = {};
  mocks.access.ownOnly = false;
  useAuthStore.setState({ user: agendaUser("usuario-dono", "Dona da empresa") });
  fake = newAgendaFake();
  installAgendaFake(mockedApi, fake);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Expediente e folgas (Configurações › Agenda, F5-E6)", () => {
  it("mostra o expediente do servidor e salva a semana inteira em minutos do dia", async () => {
    const user = userEvent.setup();
    renderAgenda(<WorkingHoursSettings />);
    await user.selectOptions(await screen.findByLabelText("Profissional"), LUCAS);
    expect(await screen.findByLabelText("Início 1 de Segunda-feira")).toHaveValue("08:00");
    expect(screen.getByLabelText("Fim 1 de Segunda-feira")).toHaveValue("18:00");
    await user.click(screen.getByRole("button", { name: "Adicionar intervalo em Sábado" }));
    fireEvent.change(screen.getByLabelText("Início 1 de Sábado"), { target: { value: "09:00" } });
    fireEvent.change(screen.getByLabelText("Fim 1 de Sábado"), { target: { value: "13:00" } });
    await user.click(screen.getByRole("button", { name: "Salvar expediente" }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.path).toBe(`/api/appointments/professionals/${LUCAS}/working-hours`);
    expect(puts()[0]!.body).toEqual({ intervals: [{ weekday: 1, startMinute: 480, endMinute: 1080 }, { weekday: 6, startMinute: 540, endMinute: 780 }] });
  });

  it("erro do servidor no expediente aparece com a mensagem dele", async () => {
    fake.forced.set(`PUT /api/appointments/professionals/${ANA}/working-hours`, () => {
      throw apiError(422, "APPOINTMENT_WORKING_HOURS_INVALID", "Expediente fora das regras: dia da semana de 0 a 6, início antes do fim (minutos de 0 a 1440) e sem intervalos sobrepostos no mesmo dia.");
    });
    const user = userEvent.setup();
    renderAgenda(<WorkingHoursSettings />);
    expect(await screen.findByLabelText("Profissional")).toHaveDisplayValue(ANA_NAME);
    await user.click(await screen.findByRole("button", { name: "Adicionar intervalo em Segunda-feira" }));
    await user.click(screen.getByRole("button", { name: "Salvar expediente" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Expediente fora das regras/u);
  });

  it("lista as folgas, inclui uma nova (com chave de repetição) e remove", async () => {
    const user = userEvent.setup();
    renderAgenda(<WorkingHoursSettings />);
    await user.selectOptions(await screen.findByLabelText("Profissional"), LUCAS);
    const list = await screen.findByRole("list", { name: "Folgas marcadas" });
    expect(within(list).getByText(/24\/12\/2026 00:00 até 26\/12\/2026 00:00 · Natal \(SINTETICO\)/u)).toBeInTheDocument();
    const timeOffCall = fake.calls.find((call) => /time-off$/u.test(call.path));
    expect(timeOffCall?.query).toEqual({ from: br("2026-12-15", "00:00"), to: br("2027-02-15", "00:00") });

    fireEvent.change(screen.getByLabelText("Início da folga"), { target: { value: "2026-12-31T08:00" } });
    fireEvent.change(screen.getByLabelText("Fim da folga"), { target: { value: "2026-12-31T18:00" } });
    await user.type(screen.getByLabelText("Motivo (opcional)"), "Curso");
    await user.click(screen.getByRole("button", { name: "Incluir folga" }));
    const posted = await waitFor(() => {
      const found = fake.bodies.find((entry) => entry.method === "POST" && /time-off$/u.test(entry.path));
      expect(found).toBeDefined();
      return found!;
    });
    expect(posted.body).toMatchObject({ startsAt: br("2026-12-31", "08:00"), endsAt: br("2026-12-31", "18:00"), reason: "Curso" });
    expect(String((posted.body as { idempotencyKey: string }).idempotencyKey)).toMatch(/^[A-Za-z0-9._:-]{16,128}$/u);

    await user.click(within(list).getByRole("button", { name: /Remover a folga de 24\/12\/2026/u }));
    await waitFor(() => expect(fake.bodies.some((entry) => entry.method === "DELETE" && entry.path === `/api/appointments/time-off/${TIME_OFF_ID}`)).toBe(true));
  });

  it("'só os seus' mexe só no próprio expediente (sem a lista da equipe)", async () => {
    mocks.access.ownOnly = true;
    useAuthStore.setState({ user: agendaUser(LUCAS, LUCAS_NAME) });
    renderAgenda(<WorkingHoursSettings />);
    const select = await screen.findByLabelText("Profissional");
    expect(select).toBeDisabled();
    expect(select).toHaveDisplayValue(LUCAS_NAME);
    expect(await screen.findByLabelText("Início 1 de Segunda-feira")).toHaveValue("08:00");
    expect(fake.calls.some((call) => call.path === "/api/service-orders/technicians")).toBe(false);
    expect(fake.calls.some((call) => call.path === "/api/appointments/professionals")).toBe(false);
  });

  it("sem calendar.edit: vê o expediente, sem botões de gravar", async () => {
    mocks.access.options = { denyActions: [["calendar", "edit"]] };
    renderAgenda(<WorkingHoursSettings />);
    expect(await screen.findByText("Você pode ver o expediente, mas não alterar.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Salvar expediente" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Incluir folga" })).toBeNull();
  });

  it("sem ninguém na equipe: explica e leva às configurações da equipe", async () => {
    fake.professionals = [];
    renderAgenda(<WorkingHoursSettings />);
    expect(await screen.findByRole("heading", { name: "Nenhum profissional ainda" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir configurações da equipe" })).toHaveAttribute("href", "/dashboard/configuracoes?section=equipe");
  });

  it("sem violações de acessibilidade", async () => {
    const user = userEvent.setup();
    const view = renderAgenda(<WorkingHoursSettings />);
    await user.selectOptions(await screen.findByLabelText("Profissional"), LUCAS);
    await screen.findByRole("list", { name: "Folgas marcadas" });
    await expectNoAxeViolations(view.container);
  });
});
