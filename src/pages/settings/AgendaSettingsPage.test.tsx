import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ANA_NAME, NOW, agendaUser, installAgendaFake, newAgendaFake, renderAgenda, type AgendaApiMock } from "@/features/appointments/test-utils";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { AgendaSettingsPage } from "./AgendaSettingsPage";

/**
 * F5-E6 — Configurações › Agenda: a página monta o cabeçalho e o expediente/folgas atrás do acesso `calendar.view` (o mesmo da
 * rota). A entrada no menu de Configurações e a rota são da junção (relatório da E6).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const title = vi.hoisted(() => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/usePageTitle", () => title);
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const mockedApi = api as unknown as AgendaApiMock;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  accessState.options = {};
  setViewport(1280);
  useAuthStore.setState({ user: agendaUser("usuario-dono", "Dona da empresa") });
  installAgendaFake(mockedApi, newAgendaFake());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Configurações › Agenda (F5-E6)", () => {
  it("mostra o título, o expediente e as folgas do profissional", async () => {
    const { container } = renderAgenda(<AgendaSettingsPage />, "/dashboard/configuracoes/agenda");
    expect(screen.getByRole("heading", { level: 1, name: "Configurações da agenda" })).toBeInTheDocument();
    expect(title.usePageTitle).toHaveBeenCalledWith("Configurações › Agenda");
    expect(await screen.findByLabelText("Profissional")).toHaveDisplayValue(ANA_NAME);
    expect(await screen.findByRole("heading", { name: "Expediente" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Folgas" })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("sem calendar.view: pede acesso e não lê nada do servidor", async () => {
    accessState.options = { deny: ["calendar"] };
    renderAgenda(<AgendaSettingsPage />, "/dashboard/configuracoes/agenda");
    expect(await screen.findByText(/Peça acesso a quem administra a empresa/u)).toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });

  it("em 390 px continua utilizável (campos em coluna)", async () => {
    setViewport(390);
    const { container } = renderAgenda(<AgendaSettingsPage />, "/dashboard/configuracoes/agenda");
    expect(await screen.findByRole("heading", { name: "Expediente" })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
