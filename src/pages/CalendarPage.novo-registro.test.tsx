import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";

import {
  ANA,
  ANA_NAME,
  APPOINTMENT_LUCAS,
  LUCAS,
  LUCAS_NAME,
  NOW,
  agendaUser,
  installAgendaFake,
  newAgendaFake,
  renderAgenda,
  type AgendaApiMock,
} from "@/features/appointments/test-utils";

import { CalendarPage } from "./CalendarPage";

/**
 * F5-E6 — a Agenda nova continua abrindo o que a paleta e o menu "Novo" pedem (F1-G3): `?novo=1` abre o formulário de novo
 * agendamento (só para quem pode criar) e `?registro=<id>` abre o agendamento achado. O formulário de novo agendamento usa o
 * rascunho único (F1-H1): fechar sem mudar não pergunta; mudar e cancelar pergunta antes de descartar.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ denyCreate: false }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.denyCreate ? { denyActions: [["calendar", "create"]] } : {}) };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/services/hooks/useHolidays", () => ({ useHolidays: () => ({ data: [] }) }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => ({}) }));
vi.mock("@/services/hooks", () => ({ useCreateTask: () => ({ mutate: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));
vi.mock("@/features/drafts/useDraftForm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/drafts/useDraftForm")>();
  return { ...actual, useDraftScope: () => ({ tenantId: "t", companyId: "empresa-a", userId: "u" }) };
});

const mockedApi = api as unknown as AgendaApiMock;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  window.localStorage.clear();
  accessState.denyCreate = false;
  useAuthStore.setState({ user: agendaUser("usuario-dono", "Dona da empresa") });
  installAgendaFake(mockedApi, newAgendaFake());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Agenda abre o que a paleta e o menu Novo pedem (F1-G3, F5-E6)", () => {
  it("?novo=1 abre o formulário de novo agendamento", async () => {
    renderAgenda(<CalendarPage />, "/dashboard/agenda?novo=1");
    expect(await screen.findByRole("dialog", { name: "Novo agendamento" })).toBeInTheDocument();
  });

  it("?novo=1 sem permissão para criar não abre o formulário", async () => {
    accessState.denyCreate = true;
    renderAgenda(<CalendarPage />, "/dashboard/agenda?novo=1");
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    expect(screen.queryByRole("dialog", { name: "Novo agendamento" })).toBeNull();
  });

  it("?registro=<id> abre o agendamento achado", async () => {
    renderAgenda(<CalendarPage />, `/dashboard/agenda?registro=${APPOINTMENT_LUCAS}`);
    const dialog = await screen.findByRole("dialog", { name: "Instalação do roteador (SINTETICO)" });
    expect(within(dialog).getByText(LUCAS_NAME)).toBeInTheDocument();
  });

  it("formulário com rascunho: fechar sem mudar não pergunta; mudar e cancelar pergunta antes de descartar", async () => {
    const user = userEvent.setup();
    renderAgenda(<CalendarPage />, "/dashboard/agenda");
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await user.click(screen.getByRole("button", { name: "Novo agendamento" }));
    let dialog = await screen.findByRole("dialog", { name: "Novo agendamento" });
    await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Novo agendamento" })).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Novo agendamento" }));
    dialog = await screen.findByRole("dialog", { name: "Novo agendamento" });
    await user.type(within(dialog).getByLabelText("Título"), "Visita no cliente");
    await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
  });

  it("G-31: o rascunho do novo agendamento é por dia e profissional — o de um não reabre no horário do outro", async () => {
    const user = userEvent.setup();
    const first = renderAgenda(<CalendarPage />, "/dashboard/agenda");
    await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(screen.getByRole("button", { name: `Novo agendamento para ${ANA_NAME}` }));
    let dialog = await screen.findByRole("dialog", { name: "Novo agendamento" });
    expect(within(dialog).getByLabelText("Profissional")).toHaveValue(ANA);
    await user.type(within(dialog).getByLabelText("Título"), "Rascunho da Ana (SINTETICO)");
    // Sai da tela sem descartar: o rascunho fica guardado.
    first.unmount();

    renderAgenda(<CalendarPage />, "/dashboard/agenda");
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await user.click(screen.getByRole("button", { name: `Novo agendamento para ${LUCAS_NAME}` }));
    dialog = await screen.findByRole("dialog", { name: "Novo agendamento" });
    expect(within(dialog).getByLabelText("Profissional")).toHaveValue(LUCAS);
    expect(within(dialog).getByLabelText("Título")).toHaveValue("");
    await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Novo agendamento" })).toBeNull());

    // O rascunho da Ana continua para a Ana.
    await user.click(screen.getByRole("button", { name: `Novo agendamento para ${ANA_NAME}` }));
    dialog = await screen.findByRole("dialog", { name: "Novo agendamento" });
    expect(within(dialog).getByLabelText("Profissional")).toHaveValue(ANA);
    expect(within(dialog).getByLabelText("Título")).toHaveValue("Rascunho da Ana (SINTETICO)");
  });
});
