import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";
import type { WaMessageStatus } from "@/types/sofia";

import {
  ANA_NAME,
  APPOINTMENT_ANA,
  APPOINTMENT_LUCAS,
  CUSTOMER_ID,
  LUCAS,
  LUCAS_NAME,
  NOW,
  ORDER_ID,
  TODAY,
  agendaUser,
  br,
  installAgendaFake,
  newAgendaFake,
  renderAgenda,
  type AgendaApiMock,
  type AgendaFake,
} from "@/features/appointments/test-utils";

import { CalendarPage } from "./CalendarPage";

/**
 * F5-E6 — Agenda por profissional (dia e semana), com horários livres do servidor, conflito no próprio horário, "só os seus",
 * lista no celular, teclado e a ligação com a OS. Substitui o antigo `CalendarPage.test.tsx` (lista de correspondência no README
 * da evidência E6): nenhuma asserção antiga se perdeu.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
type WhatsappContract = { startConversation: (phone: string, name?: string, provider?: "meta_whatsapp" | "evolution") => Promise<string | null>; sendMessage: (conversationId: string, body: string) => Promise<WaMessageStatus | false> };
const mocks = vi.hoisted(() => ({
  access: { options: {} as FakeAccessOptions, ownOnly: false },
  // G-34: com o tipo do contrato da loja do WhatsApp (`WaMessageStatus | false`): nada de valor inventado no teste.
  startConversation: vi.fn<WhatsappContract["startConversation"]>(),
  sendMessage: vi.fn<WhatsappContract["sendMessage"]>(),
  createOpportunity: vi.fn(),
  getOpportunity: vi.fn(),
  createTask: vi.fn(),
  taskPending: false,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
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
          grants: [{ resource: "calendar", actions: ["view", "create", "edit"], ownOnly: true }],
          scopes: { bankAccountIds: "all", costCenterIds: "all" },
        },
      };
    },
  };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/services/hooks/useHolidays", () => ({ useHolidays: () => ({ data: [] }) }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => ({ crm: true, inbox: true, whatsapp: true }) }));
vi.mock("@/stores/whatsappStore", () => ({
  useWhatsappStore: (selector: (state: { startConversation: typeof mocks.startConversation; sendMessage: typeof mocks.sendMessage }) => unknown) =>
    selector({ startConversation: mocks.startConversation, sendMessage: mocks.sendMessage }),
}));
vi.mock("@/stores/whatsappChannelPreferenceStore", () => ({ useWhatsAppChannelPreferenceStore: (selector: (state: { provider: null }) => unknown) => selector({ provider: null }) }));
vi.mock("@/features/crm/api", () => ({
  createOpportunity: (...args: unknown[]) => mocks.createOpportunity(...args),
  getOpportunity: (...args: unknown[]) => mocks.getOpportunity(...args),
}));
vi.mock("@/services/hooks", () => ({ useCreateTask: () => ({ mutateAsync: mocks.createTask, isPending: mocks.taskPending }) }));
vi.mock("sonner", () => ({
  toast: { success: (...args: unknown[]) => mocks.toastSuccess(...args), error: (...args: unknown[]) => mocks.toastError(...args), info: vi.fn(), warning: vi.fn() },
}));

const mockedApi = api as unknown as AgendaApiMock;
let fake: AgendaFake;

function renderPage(access: FakeAccessOptions = {}, url?: string) {
  mocks.access.options = access;
  return renderAgenda(<CalendarPage />, url);
}

const listCalls = () => fake.calls.filter((call) => call.path === "/api/appointments");
const lastListQuery = () => listCalls().at(-1)?.query ?? {};
const postsTo = (path: string) => fake.bodies.filter((entry) => entry.method === "POST" && entry.path === path);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  setViewport(1280);
  mocks.access.options = {};
  mocks.access.ownOnly = false;
  mocks.taskPending = false;
  useAuthStore.setState({ user: agendaUser("usuario-dono", "Dona da empresa") });
  fake = newAgendaFake();
  installAgendaFake(mockedApi, fake);
});

afterEach(() => {
  vi.useRealTimers();
});

async function openNewDialog() {
  const user = userEvent.setup();
  await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
  await user.click(screen.getByRole("button", { name: "Novo agendamento" }));
  const dialog = await screen.findByRole("dialog", { name: "Novo agendamento" });
  return { user, dialog };
}

async function chooseLucasAt(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, slot: string) {
  await user.type(within(dialog).getByLabelText("Título"), "Troca de tela (SINTETICO)");
  await user.selectOptions(within(dialog).getByLabelText("Profissional"), LUCAS);
  await user.click(await within(dialog).findByRole("button", { name: slot }));
}

describe("Agenda por profissional (F5-E6)", () => {
  it("visão do dia: uma coluna por profissional com os agendamentos dele, no horário de Brasília", async () => {
    renderPage();
    const lucas = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    expect(within(lucas).getByRole("article", { name: "09:00 às 10:00 — Instalação do roteador (SINTETICO)" })).toBeInTheDocument();
    const ana = screen.getByRole("region", { name: `Agenda de ${ANA_NAME}` });
    expect(within(ana).getByRole("article", { name: "14:00 às 15:00 — Visita técnica (SINTETICO)" })).toBeInTheDocument();
    expect(within(ana).queryByText(/Instalação do roteador/u)).toBeNull();
    expect(screen.getByRole("heading", { name: "Terça-feira, 15/12/2026" })).toBeInTheDocument();
    expect(lastListQuery()).toEqual({ from: br(TODAY, "00:00"), to: br("2026-12-16", "00:00") });
  });

  it("agendamento ligado à OS abre a OS", async () => {
    renderPage();
    const lucas = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    expect(within(lucas).getByRole("link", { name: "Abrir a OS de Instalação do roteador (SINTETICO)" })).toHaveAttribute("href", `/dashboard/ordens-de-servico/${ORDER_ID}`);
    const user = userEvent.setup();
    await user.click(within(lucas).getByRole("button", { name: /Instalação do roteador/u }));
    const detail = await screen.findByRole("dialog", { name: "Instalação do roteador (SINTETICO)" });
    expect(within(detail).getByRole("link", { name: "Abrir a ordem de serviço" })).toHaveAttribute("href", `/dashboard/ordens-de-servico/${ORDER_ID}`);
  });

  it("mostra só horários livres do servidor", async () => {
    renderPage();
    const { user, dialog } = await openNewDialog();
    await user.selectOptions(within(dialog).getByLabelText("Profissional"), LUCAS);
    const slots = await within(dialog).findByRole("list", { name: "Horários livres" });
    expect(within(slots).getAllByRole("button").map((button) => button.textContent)).toEqual(["10:00 às 11:00", "11:00 às 12:00", "15:00 às 16:00"]);
    // Não há campo de hora livre: só os horários do servidor.
    expect(dialog.querySelector('input[type="time"], input[type="datetime-local"]')).toBeNull();
    expect(fake.calls.filter((call) => call.path === "/api/appointments/availability").at(-1)?.query).toEqual({ professionalMemberId: LUCAS, date: TODAY, durationMin: "60" });

    await user.type(within(dialog).getByLabelText("Título"), "Troca de tela (SINTETICO)");
    await user.click(within(slots).getByRole("button", { name: "10:00 às 11:00" }));
    expect(within(slots).getByRole("button", { name: "10:00 às 11:00" })).toHaveAttribute("aria-pressed", "true");
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(postsTo("/api/appointments")).toHaveLength(1));
    const body = postsTo("/api/appointments")[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ professionalMemberId: LUCAS, startsAt: br(TODAY, "10:00"), durationMin: 60, title: "Troca de tela (SINTETICO)", type: "reuniao" });
    expect(String(body.idempotencyKey)).toMatch(/^[A-Za-z0-9._:-]{16,128}$/u);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Novo agendamento" })).toBeNull());
  });

  it("conflito aparece no horário com o nome", async () => {
    fake.forced.set("POST /api/appointments", () => {
      throw apiError(409, "APPOINTMENT_PROFESSIONAL_CONFLICT", "Este profissional já tem um agendamento em 15/12/2026 das 09:00 às 10:00. Escolha um dos horários livres.", {
        conflictsWith: { startsAt: br(TODAY, "09:00"), endsAt: br(TODAY, "10:00") },
      });
    });
    renderPage();
    const { user, dialog } = await openNewDialog();
    await chooseLucasAt(user, dialog, "10:00 às 11:00");
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));

    // G-32: o motivo fica na área dos horários livres (acima da lista), não preso ao botão do horário.
    const slotsArea = within(dialog).getByRole("region", { name: "Horários livres" });
    const alert = await within(slotsArea).findByRole("alert");
    expect(alert).toHaveTextContent("Lucas Pereira já tem atendimento das 09:00 às 10:00. Escolha outro horário livre.");
    expect(screen.getByRole("dialog", { name: "Novo agendamento" })).toBeInTheDocument();

    // Repetir o MESMO pedido leva a MESMA chave (o servidor devolve o mesmo resultado, sem duplicar).
    fake.forced.clear();
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(postsTo("/api/appointments")).toHaveLength(2));
    const [first, second] = postsTo("/api/appointments").map((entry) => (entry.body as { idempotencyKey: string }).idempotencyKey);
    expect(second).toBe(first);
  });

  it("fora do expediente: avisa no horário e reenvia com allowOutsideHours só quando a pessoa decide", async () => {
    fake.forced.set("POST /api/appointments", () => {
      throw apiError(422, "APPOINTMENT_OUTSIDE_WORKING_HOURS", "O horário fica fora do expediente do profissional. Confirme para agendar mesmo assim ou escolha um horário livre.");
    });
    renderPage();
    const { user, dialog } = await openNewDialog();
    await chooseLucasAt(user, dialog, "15:00 às 16:00");
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));
    const slotsArea = within(dialog).getByRole("region", { name: "Horários livres" });
    expect(await within(slotsArea).findByRole("alert")).toHaveTextContent(/fora do expediente/u);
    expect((postsTo("/api/appointments")[0]!.body as Record<string, unknown>).allowOutsideHours).toBeUndefined();
    fake.forced.clear();
    await user.click(within(slotsArea).getByRole("button", { name: "Agendar mesmo assim" }));
    await waitFor(() => expect(postsTo("/api/appointments")).toHaveLength(2));
    const [first, second] = postsTo("/api/appointments").map((entry) => entry.body as { allowOutsideHours?: boolean; idempotencyKey: string });
    expect(second!.allowOutsideHours).toBe(true);
    // G-34: o corpo mudou (agora com allowOutsideHours), então a chave de repetição é OUTRA — repetir a primeira seria 409.
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
    expect(postsTo("/api/appointments")[1]!.options).toMatchObject({ idempotencyKey: second!.idempotencyKey });
  });

  it("técnico vê só a própria coluna", async () => {
    mocks.access.ownOnly = true;
    useAuthStore.setState({ user: agendaUser(LUCAS, LUCAS_NAME) });
    renderPage();
    const own = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    expect(within(own).getByRole("article", { name: /Instalação do roteador/u })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: `Agenda de ${ANA_NAME}` })).toBeNull();
    expect(screen.queryByText(/Visita técnica/u)).toBeNull();
    expect(lastListQuery().professionalMemberId).toBe(LUCAS);
    expect(fake.calls.some((call) => call.path === "/api/service-orders/technicians")).toBe(false);
    expect(fake.calls.some((call) => call.path === "/api/appointments/professionals")).toBe(false);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Novo agendamento" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo agendamento" });
    const professional = within(dialog).getByLabelText("Profissional");
    expect(professional).toBeDisabled();
    expect(professional).toHaveDisplayValue(LUCAS_NAME);
  });

  it("390 px vira lista", async () => {
    setViewport(390);
    renderPage();
    const list = await screen.findByRole("list", { name: "Agenda" });
    expect(screen.queryByRole("region", { name: `Agenda de ${LUCAS_NAME}` })).toBeNull();
    const card = within(list).getByRole("article", { name: "09:00 às 10:00 — Instalação do roteador (SINTETICO)" });
    expect(within(card).getByText(LUCAS_NAME)).toBeInTheDocument();
    expect(within(list).getByRole("article", { name: /Visita técnica/u })).toHaveTextContent(ANA_NAME);
  });

  it("teclado: as setas mudam o dia", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    screen.getByRole("region", { name: "Agenda" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(await screen.findByRole("heading", { name: "Quarta-feira, 16/12/2026" })).toBeInTheDocument();
    await waitFor(() => expect(lastListQuery().from).toBe(br("2026-12-16", "00:00")));
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(await screen.findByRole("heading", { name: "Segunda-feira, 14/12/2026" })).toBeInTheDocument();
    await waitFor(() => expect(lastListQuery().from).toBe(br("2026-12-14", "00:00")));
  });

  it("semana: os 7 dias de um profissional (domingo a sábado)", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await user.click(screen.getByRole("button", { name: "Semana" }));
    await user.selectOptions(screen.getByLabelText("Profissional da semana"), LUCAS);
    await waitFor(() => expect(lastListQuery()).toEqual({ from: br("2026-12-13", "00:00"), to: br("2026-12-20", "00:00"), professionalMemberId: LUCAS }));
    const tuesday = await screen.findByRole("region", { name: "Terça-feira, 15/12/2026" });
    expect(await within(tuesday).findByRole("article", { name: /Instalação do roteador/u })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Domingo, 13/12/2026" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Sábado, 19/12/2026" })).toBeInTheDocument();
  });

  it("arrastar para a coluna do profissional mostra só os horários livres e remarca com a versão", async () => {
    const user = userEvent.setup();
    renderPage();
    const lucas = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    const card = within(lucas).getByRole("article", { name: /Instalação do roteador/u });
    expect(card).toHaveAttribute("draggable", "true");
    const dataTransfer = { setData: vi.fn(), getData: () => APPOINTMENT_LUCAS, dropEffect: "", effectAllowed: "" };
    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.dragOver(lucas, { dataTransfer });
    fireEvent.drop(lucas, { dataTransfer });
    const dialog = await screen.findByRole("dialog", { name: "Remarcar agendamento" });
    const slots = await within(dialog).findByRole("list", { name: "Horários livres" });
    expect(within(slots).getAllByRole("button").map((button) => button.textContent)).toEqual(["10:00 às 11:00", "11:00 às 12:00", "15:00 às 16:00"]);
    await user.click(within(slots).getByRole("button", { name: "11:00 às 12:00" }));
    await user.click(within(dialog).getByRole("button", { name: "Remarcar" }));
    await waitFor(() => expect(postsTo(`/api/appointments/${APPOINTMENT_LUCAS}/reschedule`)).toHaveLength(1));
    expect(postsTo(`/api/appointments/${APPOINTMENT_LUCAS}/reschedule`)[0]!.body).toMatchObject({ startsAt: br(TODAY, "11:00"), durationMin: 60, expectedVersion: 2 });
  });

  it("arrastar para a coluna de outro profissional não troca o profissional", async () => {
    renderPage();
    const lucas = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    const ana = screen.getByRole("region", { name: `Agenda de ${ANA_NAME}` });
    const dataTransfer = { setData: vi.fn(), getData: () => APPOINTMENT_LUCAS, dropEffect: "", effectAllowed: "" };
    fireEvent.dragStart(within(lucas).getByRole("article", { name: /Instalação do roteador/u }), { dataTransfer });
    fireEvent.drop(ana, { dataTransfer });
    expect(mocks.toastError).toHaveBeenCalledWith("O agendamento continua com o mesmo profissional.", expect.anything());
    expect(screen.queryByRole("dialog", { name: "Remarcar agendamento" })).toBeNull();
  });

  it("mudar o estado manda a versão do agendamento", async () => {
    const user = userEvent.setup();
    renderPage();
    const lucas = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await user.click(within(lucas).getByRole("button", { name: /Instalação do roteador/u }));
    const detail = await screen.findByRole("dialog", { name: "Instalação do roteador (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Concluir" }));
    await waitFor(() => expect(postsTo(`/api/appointments/${APPOINTMENT_LUCAS}/status`)).toHaveLength(1));
    expect(postsTo(`/api/appointments/${APPOINTMENT_LUCAS}/status`)[0]!.body).toMatchObject({ status: "concluido", expectedVersion: 2 });
    expect(await within(detail).findByText("Concluído")).toBeInTheDocument();
  });

  it("confirma pelo WhatsApp e só marca confirmado depois do aceite do provedor", async () => {
    mocks.startConversation.mockResolvedValue("conversa-1");
    mocks.sendMessage.mockResolvedValue("sent");
    const user = userEvent.setup();
    renderPage();
    const ana = await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(within(ana).getByRole("button", { name: /Visita técnica/u }));
    const detail = await screen.findByRole("dialog", { name: "Visita técnica (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Confirmar pelo WhatsApp" }));
    await waitFor(() => expect(mocks.startConversation).toHaveBeenCalledWith("+5561999990000", "Maria Souza"));
    expect(mocks.sendMessage).toHaveBeenCalledWith("conversa-1", expect.stringContaining("Confirmando seu agendamento: Visita técnica (SINTETICO)"));
    await waitFor(() => expect(postsTo(`/api/appointments/${APPOINTMENT_ANA}/status`)).toHaveLength(1));
    expect(postsTo(`/api/appointments/${APPOINTMENT_ANA}/status`)[0]!.body).toMatchObject({ status: "confirmado", expectedVersion: 1 });
  });

  it("WhatsApp recusado pelo provedor não confirma o agendamento", async () => {
    mocks.startConversation.mockResolvedValue("conversa-1");
    mocks.sendMessage.mockResolvedValue("failed");
    const user = userEvent.setup();
    renderPage();
    const ana = await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(within(ana).getByRole("button", { name: /Visita técnica/u }));
    const detail = await screen.findByRole("dialog", { name: "Visita técnica (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Confirmar pelo WhatsApp" }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("O provedor recusou a confirmação do agendamento."));
    expect(postsTo(`/api/appointments/${APPOINTMENT_ANA}/status`)).toHaveLength(0);
  });

  it("G-34: o servidor não aceitou a mensagem (`false`, o valor do contrato) — não confirma o agendamento", async () => {
    mocks.startConversation.mockResolvedValue("conversa-1");
    mocks.sendMessage.mockResolvedValue(false);
    const user = userEvent.setup();
    renderPage();
    const ana = await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(within(ana).getByRole("button", { name: /Visita técnica/u }));
    const detail = await screen.findByRole("dialog", { name: "Visita técnica (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Confirmar pelo WhatsApp" }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("A confirmação não foi enviada pelo WhatsApp."));
    expect(postsTo(`/api/appointments/${APPOINTMENT_ANA}/status`)).toHaveLength(0);
  });

  it("G-30: falha ao ler o cadastro do cliente mostra o erro do servidor, não 'sem telefone'", async () => {
    fake.forced.set(`GET /api/parties/${CUSTOMER_ID}`, () => { throw apiError(403, "ACCESS_ACTION_DENIED", "O seu perfil não pode ver o cadastro deste cliente (SINTETICO)."); });
    const user = userEvent.setup();
    renderPage();
    const ana = await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(within(ana).getByRole("button", { name: /Visita técnica/u }));
    const detail = await screen.findByRole("dialog", { name: "Visita técnica (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Confirmar pelo WhatsApp" }));
    expect(await within(detail).findByRole("alert")).toHaveTextContent("O seu perfil não pode ver o cadastro deste cliente (SINTETICO).");
    expect(mocks.toastError).not.toHaveBeenCalledWith("Cliente sem telefone cadastrado para WhatsApp.");
    expect(mocks.startConversation).not.toHaveBeenCalled();
  });

  it("G-30: cadastro lido e sem telefone continua dizendo 'sem telefone'", async () => {
    fake.parties.set(CUSTOMER_ID, { name: "Maria Souza", phone: null });
    const user = userEvent.setup();
    renderPage();
    const ana = await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(within(ana).getByRole("button", { name: /Visita técnica/u }));
    const detail = await screen.findByRole("dialog", { name: "Visita técnica (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Confirmar pelo WhatsApp" }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Cliente sem telefone cadastrado para WhatsApp."));
    expect(mocks.startConversation).not.toHaveBeenCalled();
  });

  it("'Oportunidade' cria no funil com o cliente do agendamento e uma chave por agendamento", async () => {
    mocks.createOpportunity.mockResolvedValue({ id: "opp-1", title: "Visita técnica (SINTETICO)" });
    const user = userEvent.setup();
    renderPage();
    const ana = await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(within(ana).getByRole("button", { name: /Visita técnica/u }));
    const detail = await screen.findByRole("dialog", { name: "Visita técnica (SINTETICO)" });
    await within(detail).findByText("Maria Souza");
    await user.click(within(detail).getByRole("button", { name: "Oportunidade" }));
    await waitFor(() => expect(mocks.createOpportunity).toHaveBeenCalledTimes(1));
    const [body, key] = mocks.createOpportunity.mock.calls[0]!;
    expect(body).toEqual({ title: "Visita técnica (SINTETICO)", partyId: CUSTOMER_ID, contactName: "Maria Souza", notes: "Criada pela Agenda." });
    expect(key).toBe(`agenda:${APPOINTMENT_ANA}:oportunidade`);
  });

  it("P-E6-b: depois de criar a oportunidade, grava o vínculo no agendamento e mostra 'Oportunidade: título' no lugar do botão", async () => {
    mocks.createOpportunity.mockResolvedValue({ id: "opp-1", title: "Visita técnica (SINTETICO)" });
    const user = userEvent.setup();
    renderPage();
    const ana = await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(within(ana).getByRole("button", { name: /Visita técnica/u }));
    const detail = await screen.findByRole("dialog", { name: "Visita técnica (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Oportunidade" }));
    await waitFor(() => expect(postsTo(`/api/appointments/${APPOINTMENT_ANA}/opportunity`)).toHaveLength(1));
    const sent = postsTo(`/api/appointments/${APPOINTMENT_ANA}/opportunity`)[0]!;
    expect(sent.body).toMatchObject({ opportunityId: "opp-1", expectedVersion: 1 });
    const key = (sent.body as { idempotencyKey: string }).idempotencyKey;
    expect(key).toMatch(/^[A-Za-z0-9._:-]{16,128}$/u);
    expect(sent.options).toMatchObject({ idempotencyKey: key });
    const link = await within(detail).findByRole("link", { name: "Oportunidade: Visita técnica (SINTETICO)" });
    expect(link).toHaveAttribute("href", "/dashboard/funil?registro=opp-1");
    expect(within(detail).queryByRole("button", { name: "Oportunidade" })).toBeNull();
  });

  it("P-E6-b: agendamento já ligado a uma oportunidade mostra o vínculo e não oferece criar outra", async () => {
    fake.appointments = fake.appointments.map((item) => (item.id === APPOINTMENT_ANA ? { ...item, opportunityId: "opp-9" } : item));
    mocks.getOpportunity.mockResolvedValue({ opportunity: { id: "opp-9", title: "Contrato anual (SINTETICO)" }, history: [] });
    const user = userEvent.setup();
    renderPage();
    const ana = await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(within(ana).getByRole("button", { name: /Visita técnica/u }));
    const detail = await screen.findByRole("dialog", { name: "Visita técnica (SINTETICO)" });
    const link = await within(detail).findByRole("link", { name: "Oportunidade: Contrato anual (SINTETICO)" });
    expect(link).toHaveAttribute("href", "/dashboard/funil?registro=opp-9");
    expect(mocks.getOpportunity).toHaveBeenCalledWith("opp-9");
    expect(within(detail).queryByRole("button", { name: "Oportunidade" })).toBeNull();
    expect(mocks.createOpportunity).not.toHaveBeenCalled();
  });

  it("P-E6-b: o vínculo recusado pelo servidor mostra o motivo e mantém o botão (repetir é seguro: mesma chave)", async () => {
    mocks.createOpportunity.mockResolvedValue({ id: "opp-1", title: "Visita técnica (SINTETICO)" });
    fake.forced.set(`POST /api/appointments/${APPOINTMENT_ANA}/opportunity`, () => {
      throw apiError(409, "APPOINTMENT_OPPORTUNITY_LINKED", "Este agendamento já está ligado a outra oportunidade (SINTETICO).");
    });
    const user = userEvent.setup();
    renderPage();
    const ana = await screen.findByRole("region", { name: `Agenda de ${ANA_NAME}` });
    await user.click(within(ana).getByRole("button", { name: /Visita técnica/u }));
    const detail = await screen.findByRole("dialog", { name: "Visita técnica (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Oportunidade" }));
    expect(await within(detail).findByRole("alert")).toHaveTextContent("Este agendamento já está ligado a outra oportunidade (SINTETICO).");
    expect(within(detail).queryByRole("link", { name: /^Oportunidade:/u })).toBeNull();
    expect(within(detail).getByRole("button", { name: "Oportunidade" })).toBeEnabled();
  });

  it("G-27: tarefa recusada pelo servidor (403) mostra o erro e nunca 'Tarefa criada.'", async () => {
    mocks.createTask.mockRejectedValue(apiError(403, "ACCESS_ACTION_DENIED", "O seu perfil não pode criar tarefas (SINTETICO)."));
    const user = userEvent.setup();
    renderPage();
    const lucas = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await user.click(within(lucas).getByRole("button", { name: /Instalação do roteador/u }));
    const detail = await screen.findByRole("dialog", { name: "Instalação do roteador (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Criar tarefa" }));
    expect(await within(detail).findByRole("alert")).toHaveTextContent("O seu perfil não pode criar tarefas (SINTETICO).");
    expect(mocks.toastSuccess).not.toHaveBeenCalledWith("Tarefa criada.");
  });

  it("G-27: tarefa criada só confirma depois da resposta do servidor", async () => {
    mocks.createTask.mockResolvedValue({ id: "tarefa-1" });
    const user = userEvent.setup();
    renderPage();
    const lucas = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await user.click(within(lucas).getByRole("button", { name: /Instalação do roteador/u }));
    const detail = await screen.findByRole("dialog", { name: "Instalação do roteador (SINTETICO)" });
    await user.click(within(detail).getByRole("button", { name: "Criar tarefa" }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Tarefa criada."));
    expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({ title: "Preparar: Instalação do roteador (SINTETICO)", owner: LUCAS_NAME, dueAt: br(TODAY, "09:00") }));
  });

  it("G-27: sem permissão para criar tarefa, o botão não aparece; em andamento, fica desabilitado", async () => {
    renderPage({ denyActions: [["tasks", "create"]] });
    const user = userEvent.setup();
    const lucas = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await user.click(within(lucas).getByRole("button", { name: /Instalação do roteador/u }));
    const detail = await screen.findByRole("dialog", { name: "Instalação do roteador (SINTETICO)" });
    expect(within(detail).queryByRole("button", { name: "Criar tarefa" })).toBeNull();
    await user.click(within(detail).getByRole("button", { name: "Fechar" }));

    mocks.taskPending = true;
    mocks.access.options = {};
    await user.click(within(lucas).getByRole("button", { name: /Instalação do roteador/u }));
    const again = await screen.findByRole("dialog", { name: "Instalação do roteador (SINTETICO)" });
    expect(within(again).getByRole("button", { name: "Criar tarefa" })).toBeDisabled();
  });

  it("equipe fora do ar: avisa, leva às configurações da equipe e não deixa salvar", async () => {
    fake.forced.set("GET /api/appointments/professionals", () => { throw apiError(500, "INTERNAL", "Falha SINTETICA."); });
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("region", { name: "Agenda" });
    await screen.findByText(/Não foi possível carregar os nomes da equipe/u);
    await user.click(screen.getByRole("button", { name: "Novo agendamento" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo agendamento" });
    expect(within(dialog).getByText("Não foi possível carregar a equipe")).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Abrir configurações da equipe" })).toHaveAttribute("href", "/dashboard/configuracoes?section=equipe");
    expect(within(dialog).getByRole("button", { name: "Salvar" })).toBeDisabled();
  });

  it("carrega os profissionais da lista do servidor (pelo nome) antes de deixar agendar", async () => {
    renderPage();
    const { dialog } = await openNewDialog();
    const professional = within(dialog).getByLabelText("Profissional");
    expect(within(professional).getAllByRole("option").map((option) => option.textContent)).toEqual([ANA_NAME, LUCAS_NAME]);
    expect(within(dialog).getByRole("button", { name: "Salvar" })).toBeDisabled();
    expect(screen.queryByText(/API|store local/iu)).toBeNull();
  });

  it("'Expediente e folgas' leva a Configurações › Agenda", async () => {
    renderPage();
    expect(await screen.findByRole("link", { name: "Expediente e folgas" })).toHaveAttribute("href", "/dashboard/configuracoes/agenda");
  });

  it("carregando: mostra que está carregando", async () => {
    fake.forced.set("GET /api/appointments", () => new Promise(() => undefined));
    renderPage();
    await waitFor(() => expect(screen.getAllByRole("status").some((node) => /Carregando a agenda/u.test(node.textContent ?? ""))).toBe(true));
  });

  it("vazio: explica e oferece o primeiro agendamento", async () => {
    fake.appointments = [];
    fake.professionals = [];
    renderPage();
    expect(await screen.findByRole("heading", { name: "Nenhum agendamento ainda" })).toBeInTheDocument();
    const user = userEvent.setup();
    const empty = screen.getByRole("heading", { name: "Nenhum agendamento ainda" }).closest("[role=status]") as HTMLElement;
    await user.click(within(empty).getByRole("button", { name: "Novo agendamento" }));
    expect(await screen.findByRole("dialog", { name: "Novo agendamento" })).toBeInTheDocument();
  });

  it("erro do servidor mostra a mensagem e 'Tentar de novo'", async () => {
    fake.forced.set("GET /api/appointments", () => { throw apiError(500, "INTERNAL", "Falha SINTETICA no servidor."); });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole("heading", { name: "Não foi possível carregar a agenda" })).toBeInTheDocument();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` })).toBeInTheDocument();
  });

  it("sem permissão no perfil: pede acesso e nem consulta o servidor", async () => {
    renderPage({ deny: ["calendar"] });
    expect(await screen.findByText(/Peça acesso a quem administra a empresa/u)).toBeInTheDocument();
    expect(listCalls()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Novo agendamento" })).toBeNull();
  });

  it("403 do servidor: mostra a mensagem de acesso", async () => {
    fake.forced.set("GET /api/appointments", () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem permissão."); });
    renderPage();
    expect(await screen.findByText(/Peça acesso a quem administra a empresa/u)).toBeInTheDocument();
  });

  it("sem permissão para criar, não oferece 'Novo agendamento' nem '+ Agendar'", async () => {
    renderPage({ denyActions: [["calendar", "create"]] });
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    expect(screen.queryByRole("button", { name: "Novo agendamento" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Novo agendamento para/u })).toBeNull();
  });

  it("sem violações de acessibilidade (dia, semana, lista, diálogo com horários e conflito)", async () => {
    const user = userEvent.setup();
    const day = renderPage();
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await expectNoAxeViolations(day.container);
    await user.click(screen.getByRole("button", { name: "Semana" }));
    await screen.findByRole("region", { name: "Terça-feira, 15/12/2026" });
    await expectNoAxeViolations(day.container);
    day.unmount();

    setViewport(390);
    const narrow = renderPage();
    await screen.findByRole("list", { name: "Agenda" });
    await expectNoAxeViolations(narrow.container);
    narrow.unmount();

    setViewport(1280);
    fake.forced.set("POST /api/appointments", () => {
      throw apiError(409, "APPOINTMENT_PROFESSIONAL_CONFLICT", "Conflito.", { conflictsWith: { startsAt: br(TODAY, "09:00"), endsAt: br(TODAY, "10:00") } });
    });
    const withDialog = renderPage();
    const opened = await openNewDialog();
    await chooseLucasAt(opened.user, opened.dialog, "10:00 às 11:00");
    await opened.user.click(within(opened.dialog).getByRole("button", { name: "Salvar" }));
    await within(opened.dialog).findByRole("alert");
    await expectNoAxeViolations(withDialog.container);
  });
});

describe("Agenda: correção da onda 8 (Lote D)", () => {
  it("G-26: na semana, 'Próxima semana' e 'Semana anterior' andam 7 dias (botões e setas do teclado)", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    expect(screen.getByRole("button", { name: "Próximo dia" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Semana" }));
    await waitFor(() => expect(lastListQuery().from).toBe(br("2026-12-13", "00:00")));
    expect(screen.queryByRole("button", { name: "Próximo dia" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Próxima semana" }));
    await waitFor(() => expect(lastListQuery()).toMatchObject({ from: br("2026-12-20", "00:00"), to: br("2026-12-27", "00:00") }));
    expect(await screen.findByRole("region", { name: "Domingo, 20/12/2026" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Semana anterior" }));
    await user.click(screen.getByRole("button", { name: "Semana anterior" }));
    await waitFor(() => expect(lastListQuery().from).toBe(br("2026-12-06", "00:00")));

    screen.getByRole("region", { name: "Agenda" }).focus();
    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(lastListQuery().from).toBe(br("2026-12-13", "00:00")));
  });

  it("P-E6-a: perfil só de agenda lê os profissionais da rota da agenda e nunca a lista de técnicos das OS", async () => {
    renderPage({ deny: ["service_orders"] });
    const lucas = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    expect(within(lucas).getByRole("article", { name: /Instalação do roteador/u })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: `Agenda de ${ANA_NAME}` })).toBeInTheDocument();
    expect(fake.calls.filter((call) => call.path === "/api/appointments/professionals")).toHaveLength(1);
    expect(fake.calls.some((call) => call.path === "/api/service-orders/technicians")).toBe(false);
    expect(screen.queryByText(/Não foi possível carregar os nomes da equipe/u)).toBeNull();
  });

  it("G-29: sem agendamento e com a equipe fora do ar, mostra o erro com 'Tentar de novo' (não 'Nenhum agendamento ainda')", async () => {
    fake.appointments = [];
    fake.forced.set("GET /api/appointments/professionals", () => { throw apiError(0, "NETWORK", "Falha de rede SINTETICA."); });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole("heading", { name: "Não foi possível carregar a equipe" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Nenhum agendamento ainda" })).toBeNull();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` })).toBeInTheDocument();
  });

  it("P-E6-c: ?registro= de outro dia busca pelo id, vai ao dia dele e abre o detalhe", async () => {
    const other = "abababab-0000-4000-8000-0000000000cc";
    fake.appointments = [...fake.appointments, {
      ...fake.appointments[0]!, id: other, title: "Revisão anual (SINTETICO)", serviceOrderId: null,
      startsAt: br("2027-01-20", "10:00"), endsAt: br("2027-01-20", "11:00"),
    }];
    renderPage({}, `/dashboard/agenda?registro=${other}`);
    const detail = await screen.findByRole("dialog", { name: "Revisão anual (SINTETICO)" });
    expect(within(detail).getByText(LUCAS_NAME)).toBeInTheDocument();
    expect(fake.calls.some((call) => call.path === `/api/appointments/${other}`)).toBe(true);
    expect(screen.getByRole("heading", { name: "Quarta-feira, 20/01/2027" })).toBeInTheDocument();
    await waitFor(() => expect(lastListQuery().from).toBe(br("2027-01-20", "00:00")));
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("P-E6-c: ?registro= que o servidor não mostra (404) diz 'Não encontramos' sem abrir nada", async () => {
    renderPage({}, "/dashboard/agenda?registro=abababab-0000-4000-8000-0000000000dd");
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Não encontramos esse registro", expect.anything()));
    expect(fake.calls.some((call) => call.path === "/api/appointments/abababab-0000-4000-8000-0000000000dd")).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: "Terça-feira, 15/12/2026" })).toBeInTheDocument();
  });

  it("P-E6-c: ?registro= recusado (403) também diz só 'Não encontramos'", async () => {
    const id = "abababab-0000-4000-8000-0000000000ee";
    fake.forced.set(`GET /api/appointments/${id}`, () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem permissão (SINTETICO)."); });
    renderPage({}, `/dashboard/agenda?registro=${id}`);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Não encontramos esse registro", expect.anything()));
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/Sem permissão \(SINTETICO\)/u)).toBeNull();
  });
});
