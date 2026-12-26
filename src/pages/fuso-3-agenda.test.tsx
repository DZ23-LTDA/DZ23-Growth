import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LUCAS, LUCAS_NAME, agendaUser, installAgendaFake, makeAppointment, newAgendaFake, renderAgenda, slotKey, type AgendaApiMock, type AgendaFake } from "@/features/appointments/test-utils";
import { WorkingHoursSettings } from "@/features/appointments/WorkingHoursSettings";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { setViewport } from "@/test/parties";

import { CalendarPage } from "./CalendarPage";

/*
 * FUSO-3 (P-F6-01): a Agenda vale no fuso da EMPRESA. O compromisso está gravado como instante e não muda: a tela só o escreve no
 * relógio da empresa e, fora de Brasília, continua mostrando a hora que mostrava antes, com o nome dela. Dados SINTETICO.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({}) };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const listHolidays = vi.hoisted(() => vi.fn((_year: number) => Promise.resolve([])));
vi.mock("@/services/public-apis/holidays.service", async (original) => ({ ...(await original<typeof import("@/services/public-apis/holidays.service")>()), listHolidays }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => ({}) }));
vi.mock("@/services/hooks", () => ({ useCreateTask: () => ({ mutateAsync: vi.fn(), isPending: false }) }));

const mockedApi = api as unknown as AgendaApiMock;
let fake: AgendaFake;
const originalTz = process.env.TZ;

/** 12:00Z = 09:00 em Brasília: o compromisso que já estava marcado. */
const MARCADO = "2026-12-10T12:00:00.000Z";
const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z", meiaNoite: "2026-12-10T02:00:00.000Z", hora: "10:00 às 11:00", brasilia: true },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z", meiaNoite: "2026-12-10T03:00:00.000Z", hora: "09:00 às 10:00", brasilia: false },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z", meiaNoite: "2026-12-10T04:00:00.000Z", hora: "08:00 às 09:00", brasilia: true },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z", meiaNoite: "2026-12-10T05:00:00.000Z", hora: "07:00 às 08:00", brasilia: true },
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  setViewport(1280);
  useAuthStore.setState({ user: agendaUser("usuario-dono", "Dona SINTETICO") });
  fake = newAgendaFake({ appointments: [makeAppointment({ startsAt: MARCADO, endsAt: "2026-12-10T13:00:00.000Z", serviceOrderId: null })], timeOff: [] });
  installAgendaFake(mockedApi, fake);
});
afterEach(() => {
  vi.useRealTimers();
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const listQuery = () => fake.calls.filter((call) => call.path === "/api/appointments").at(-1)?.query;

describe("Agenda no fuso da empresa", () => {
  for (const { zone, antes, depois, meiaNoite, hora, brasilia } of FUSOS) {
    it(`${zone}: às 23h30 a agenda é de 09/12 e às 00h30 é de 10/12; o período pedido vai de meia-noite a meia-noite da empresa`, async () => {
      vi.setSystemTime(new Date(antes));
      const view = renderAgenda(<CalendarPage />, undefined, { timeZone: zone });
      expect(await screen.findByRole("heading", { name: "Quarta-feira, 09/12/2026" })).toBeInTheDocument();
      await waitFor(() => expect(listQuery()).toMatchObject({ to: meiaNoite }));
      view.unmount();
      vi.setSystemTime(new Date(depois));
      renderAgenda(<CalendarPage />, undefined, { timeZone: zone });
      expect(await screen.findByRole("heading", { name: "Quinta-feira, 10/12/2026" })).toBeInTheDocument();
      await waitFor(() => expect(listQuery()).toMatchObject({ from: meiaNoite }));
    });

    it(`${zone}: o compromisso já marcado aparece como ${hora}${brasilia ? ", com a hora de Brasília que aparecia antes" : ", sem nada novo na tela"}; abrir não grava`, async () => {
      vi.setSystemTime(new Date(depois));
      renderAgenda(<CalendarPage />, undefined, { timeZone: zone });
      const column = await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
      const card = await within(column).findByRole("article");
      expect(card).toHaveTextContent(hora);
      if (brasilia) expect(card).toHaveTextContent("09:00 às 10:00 em Brasília");
      else expect(card).not.toHaveTextContent("Brasília");
      await userEvent.setup().click(within(card).getByRole("button"));
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent(`das ${hora}`);
      if (brasilia) expect(dialog).toHaveTextContent("No horário de Brasília: das 09:00 às 10:00");
      else expect(screen.queryByText(/Brasília/u)).toBeNull();
      expect(fake.bodies).toEqual([]);
      expect(fake.appointments[0]).toMatchObject({ startsAt: MARCADO, version: 2 });
    });
  }

  it("os feriados pedidos são só os do ano mostrado", async () => {
    vi.setSystemTime(new Date("2026-12-10T14:00:00Z"));
    renderAgenda(<CalendarPage />, undefined, { timeZone: "America/Manaus" });
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await waitFor(() => expect(listHolidays).toHaveBeenCalled());
    expect([...new Set(listHolidays.mock.calls.map(([year]) => year))]).toEqual([2026]);
  });

  it("fora de Brasília a agenda avisa da troca de relógio; quem leu dispensa e o aviso não volta", async () => {
    vi.setSystemTime(new Date("2026-12-10T14:00:00Z"));
    const first = renderAgenda(<CalendarPage />, undefined, { timeZone: "America/Manaus" });
    const notice = await screen.findByRole("note", { name: "Horário da agenda" });
    expect(notice).toHaveTextContent("um compromisso que aparecia às 09:00 agora aparece às 08:00");
    await userEvent.setup().click(within(notice).getByRole("button", { name: "Entendi" }));
    expect(screen.queryByRole("note", { name: "Horário da agenda" })).toBeNull();
    first.unmount();
    renderAgenda(<CalendarPage />, undefined, { timeZone: "America/Manaus" });
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    expect(screen.queryByRole("note", { name: "Horário da agenda" })).toBeNull();
  });

  it("Manaus: marcar pelo horário livre grava o instante que o servidor ofereceu, mostrado na hora de Manaus, com o computador na Nova Zelândia", async () => {
    process.env.TZ = "Pacific/Auckland";
    vi.setSystemTime(new Date("2026-12-10T14:00:00Z"));
    fake.slots.set(slotKey(LUCAS, "2026-12-10", 60), [{ startsAt: "2026-12-10T18:00:00.000Z", endsAt: "2026-12-10T19:00:00.000Z" }]);
    renderAgenda(<CalendarPage />, undefined, { timeZone: "America/Manaus" });
    const user = userEvent.setup();
    await screen.findByRole("region", { name: `Agenda de ${LUCAS_NAME}` });
    await user.click(screen.getByRole("button", { name: `Agendar para ${LUCAS_NAME}` }));
    const dialog = await screen.findByRole("dialog", { name: "Novo agendamento" });
    await user.type(within(dialog).getByLabelText("Título"), "Visita SINTETICO");
    await user.click(await within(dialog).findByRole("button", { name: "14:00 às 15:00" }));
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(fake.bodies).toHaveLength(1));
    expect(fake.bodies[0]!.body).toMatchObject({ startsAt: "2026-12-10T18:00:00.000Z" });
  });

  it("folga digitada em Manaus é a hora de Manaus", async () => {
    vi.setSystemTime(new Date("2026-12-10T14:00:00Z"));
    renderAgenda(<WorkingHoursSettings />, undefined, { timeZone: "America/Manaus" });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Início da folga"), "2026-12-31T08:00");
    await user.type(screen.getByLabelText("Fim da folga"), "2026-12-31T12:00");
    await user.click(screen.getByRole("button", { name: "Incluir folga" }));
    await waitFor(() => expect(fake.bodies).toHaveLength(1));
    expect(fake.bodies[0]!.body).toMatchObject({ startsAt: "2026-12-31T12:00:00.000Z", endsAt: "2026-12-31T16:00:00.000Z" });
    expect(await screen.findByText("31/12/2026 08:00 até 31/12/2026 12:00")).toBeInTheDocument();
  });

  it("fuso da empresa com erro: a agenda não abre num dia chutado; avisa e deixa tentar de novo", async () => {
    vi.setSystemTime(new Date("2026-12-10T14:00:00Z"));
    renderAgenda(<CalendarPage />, undefined, { timeZone: null });
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    expect(screen.getByText("Não foi possível ler o fuso horário da empresa")).toBeInTheDocument();
    expect(fake.calls.filter((call) => call.path === "/api/appointments")).toEqual([]);
    // sem o dia da empresa também não há ano: a data de reserva (1970) nunca vira pedido de feriados
    expect(listHolidays).not.toHaveBeenCalled();
  });
});