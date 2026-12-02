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

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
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
// F1-B7: a lista da agenda (a mesma consulta do useEntityCrud) decide o estado da tela.
vi.mock("@/services/hooks", () => ({ useCalendarHooks: { useList: () => ({ data: calendarItems, isSuccess: true }) }, useCreateTask: () => ({ mutate: vi.fn() }) }));

vi.mock("@/features/drafts/useDraftForm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/drafts/useDraftForm")>();
  return { ...actual, useDraftScope: () => ({ tenantId: "t", companyId: "empresa-a", userId: "u" }) };
});

import { CalendarPage } from "./CalendarPage";

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><CalendarPage /></MemoryRouter>);

describe("Agenda abre o que a paleta e o menu Novo pedem (F1-G3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    calendarItems = [{
      id: "ag-1", title: "Visita técnica", professional: "Ana Souza", professionalId: "user-1",
      startAt: new Date().toISOString(), durationMin: 30, status: "agendado", type: "reuniao", origin: "manual",
    }];
    listTeam.mockResolvedValue([{ id: "user-1", name: "Ana Souza", email: "ana@example.com", role: "Administrador", status: "Ativo" }]);
  });

  it("?novo=1 abre o formulário de novo compromisso", async () => {
    renderAt("/dashboard/agenda?novo=1");
    await waitFor(() => expect(listTeam).toHaveBeenCalled());
    expect(await screen.findByRole("dialog", { name: "Novo agendamento" })).toBeInTheDocument();
  });

  it("?registro=<id> abre o compromisso para editar", async () => {
    renderAt("/dashboard/agenda?registro=ag-1");
    const dialogo = await screen.findByRole("dialog", { name: "Editar agendamento" });
    expect(within(dialogo).getByDisplayValue("Visita técnica")).toBeInTheDocument();
  });

  it("formulário com rascunho: fechar sem mudar não pergunta; mudar e cancelar pergunta antes de descartar", async () => {
    const user = userEvent.setup();
    renderAt("/dashboard/agenda?registro=ag-1");
    let dialogo = await screen.findByRole("dialog", { name: "Editar agendamento" });
    await user.click(within(dialogo).getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog", { name: "Editar agendamento" })).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await user.click(screen.getAllByRole("button", { name: "Editar" })[0]!);
    dialogo = await screen.findByRole("dialog", { name: "Editar agendamento" });
    const titulo = within(dialogo).getByDisplayValue("Visita técnica");
    await user.type(titulo, " no cliente");
    await user.click(within(dialogo).getByRole("button", { name: "Cancelar" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
  });
});
