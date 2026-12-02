import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const listTeam = vi.fn();
const startConversation = vi.fn();
const sendMessage = vi.fn();
const updateAppointment = vi.fn();
const createOpportunity = vi.fn();
let calendarItems: Array<Record<string, unknown>> = [];

vi.mock("@/config/runtime", () => ({ runtime: { USE_REST_API: true } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/services/team.service", () => ({ TeamApiClient: { list: (...args: unknown[]) => listTeam(...args) } }));
vi.mock("@/stores/teamStore", () => ({ useTeamStore: (selector: (state: { members: [] }) => unknown) => selector({ members: [] }) }));
vi.mock("@/stores/modulesStore", () => ({ useModulesStore: (selector: (state: { isActive: () => boolean }) => unknown) => selector({ isActive: () => true }) }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => ({ crm: true, inbox: true, whatsapp: true }) }));
vi.mock("@/stores/whatsappStore", () => ({ useWhatsappStore: (selector: (state: { startConversation: ReturnType<typeof vi.fn>; sendMessage: ReturnType<typeof vi.fn> }) => unknown) => selector({ startConversation, sendMessage }) }));
vi.mock("@/services/hooks/useEntityCrud", () => ({ useEntityCrud: () => ({ items: calendarItems, create: vi.fn(), update: updateAppointment, remove: vi.fn() }) }));
// F2-I4: cliente, serviço e oportunidade vêm de pessoas, catálogo e funil novos.
vi.mock("@/features/parties/lookups", () => ({ usePartyClients: () => ({ data: [{ id: "contact-1", name: "Cliente Teste", phone: "+5561999990000", status: "Ativo", tags: [], createdAt: "" }] }) }));
vi.mock("@/features/catalog/lookups", () => ({ useCatalogProducts: () => ({ data: [] }) }));
vi.mock("@/features/crm/lookups", () => ({ useOpportunityOptions: () => ({ data: [] }) }));
vi.mock("@/features/crm/api", () => ({ createOpportunity: (...args: unknown[]) => createOpportunity(...args) }));
vi.mock("@/services/hooks/useHolidays", () => ({ useHolidays: () => ({ data: [] }) }));
// F1-B7: o botão "Novo agendamento" só aparece para quem pode criar na agenda.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
// F1-B7: a lista da agenda (a mesma consulta do useEntityCrud) decide o estado da tela.
vi.mock("@/services/hooks", () => ({ useCalendarHooks: { useList: () => ({ data: calendarItems, isSuccess: true }) }, useCreateTask: () => ({ mutate: vi.fn() }) }));

import { toLocalDateTimeInput } from "@/lib/date-fields";
import { CalendarPage } from "./CalendarPage";

describe("CalendarPage team dependency", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calendarItems = [];
    listTeam.mockResolvedValue([
      { id: "user-1", name: "Ana Souza", email: "ana@example.com", role: "Administrador", status: "Ativo" },
      { id: "user-2", name: "Pessoa Pendente", email: "pending@example.com", role: "Atendente", status: "Pendente" },
    ]);
  });

  it("renders ISO instants as local datetime input values", () => {
    const instant = new Date("2026-08-13T21:00:00.000Z");
    const pad = (value: number) => String(value).padStart(2, "0");
    expect(toLocalDateTimeInput(instant.toISOString())).toBe(
      `${instant.getFullYear()}-${pad(instant.getMonth() + 1)}-${pad(instant.getDate())}T${pad(instant.getHours())}:${pad(instant.getMinutes())}`,
    );
  });

  it("loads active professionals from the real team API before allowing an appointment", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><CalendarPage /></MemoryRouter>);

    await waitFor(() => expect(listTeam).toHaveBeenCalledTimes(1));
    await user.click(screen.getAllByRole("button", { name: "Novo agendamento" })[0]!);
    const dialog = screen.getByRole("dialog", { name: "Novo agendamento" });
    const professional = within(dialog).getAllByRole("combobox")[0]!;
    expect(professional).toHaveTextContent("Ana Souza");
    expect(screen.queryByText("Pessoa Pendente")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Salvar" })).toBeEnabled();
    expect(screen.queryByText("Confirmação automática indisponível")).not.toBeInTheDocument();
    expect(screen.queryByText(/API|store local/i)).not.toBeInTheDocument();
  });

  it("sends a real WhatsApp confirmation and confirms the appointment only after provider success", async () => {
    const user = userEvent.setup();
    calendarItems = [{
      id: "appointment-1",
      title: "Demonstração DZ23",
      professional: "Ana Souza",
      startAt: new Date().toISOString(),
      durationMin: 30,
      status: "agendado",
      type: "demo",
      origin: "manual",
      clientId: "contact-1",
    }];
    startConversation.mockResolvedValue("conversation-1");
    sendMessage.mockResolvedValue(true);

    render(<MemoryRouter><CalendarPage /></MemoryRouter>);
    await waitFor(() => expect(listTeam).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "Confirmar" }));

    await waitFor(() => expect(startConversation).toHaveBeenCalledWith("+5561999990000", "Cliente Teste"));
    expect(sendMessage).toHaveBeenCalledWith("conversation-1", expect.stringContaining("Confirmando seu agendamento: Demonstração DZ23"));
    expect(updateAppointment).toHaveBeenCalledWith("appointment-1", { status: "confirmado" });
  });

  it("F2-I4: \"Oportunidade\" cria no funil novo com o cliente da agenda e vincula ao agendamento", async () => {
    const user = userEvent.setup();
    calendarItems = [{
      id: "appointment-1", title: "Demonstração DZ23", professional: "Ana Souza", startAt: new Date().toISOString(),
      durationMin: 30, status: "agendado", type: "demo", origin: "manual", clientId: "contact-1",
    }];
    createOpportunity.mockResolvedValue({ id: "opp-1" });
    render(<MemoryRouter><CalendarPage /></MemoryRouter>);
    await waitFor(() => expect(listTeam).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "Oportunidade" }));
    await waitFor(() => expect(createOpportunity).toHaveBeenCalledTimes(1));
    const [body, key] = createOpportunity.mock.calls[0]!;
    expect(body).toEqual({ title: "Demonstração DZ23", partyId: "contact-1", contactName: "Cliente Teste", notes: "Criada pela Agenda." });
    expect(typeof key).toBe("string");
    await waitFor(() => expect(updateAppointment).toHaveBeenCalledWith("appointment-1", { dealId: "opp-1" }));
  });

  it("anticipates the missing-team dependency and keeps save disabled", async () => {
    const user = userEvent.setup();
    listTeam.mockRejectedValueOnce(new Error("TEAM_UNAVAILABLE"));
    render(<MemoryRouter><CalendarPage /></MemoryRouter>);

    await waitFor(() => expect(listTeam).toHaveBeenCalledTimes(1));
    await user.click(screen.getAllByRole("button", { name: "Novo agendamento" })[0]!);
    const dialog = screen.getByRole("dialog", { name: "Novo agendamento" });

    expect(within(dialog).getByText("Não foi possível carregar a equipe")).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Abrir configurações da equipe" })).toHaveAttribute(
      "href",
      "/dashboard/configuracoes?section=equipe",
    );
    expect(within(dialog).getByRole("button", { name: "Salvar" })).toBeDisabled();
  });
});
