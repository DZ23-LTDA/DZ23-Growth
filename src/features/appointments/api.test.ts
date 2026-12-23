import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { toLocalDateTimeInput } from "@/lib/date-fields";
import { ok } from "@/test/parties";

import {
  addDays,
  brLocalToIso,
  conflictText,
  dayLabel,
  dayOf,
  getAppointment,
  isoToBrLocal,
  linkAppointmentOpportunity,
  listProfessionals,
  longDayLabel,
  timeBr,
  timeToMinute,
  weekOf,
} from "./api";
import { appointmentKeys } from "./keys";
import { makeAppointment, type AgendaApiMock } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mockedApi = api as unknown as AgendaApiMock;

beforeEach(() => {
  vi.clearAllMocks();
});

/** Correção da onda 8 (Lote D) — rotas da agenda que a tela consome (contrato do Lote A). */
describe("cliente da agenda: rotas novas (F5-O8, Lote D)", () => {
  it("P-E6-a: os profissionais vêm da rota da própria agenda, não da lista de técnicos das OS", async () => {
    mockedApi.get.mockResolvedValue(ok({ items: [{ id: "membro-1", name: "Lucas Pereira" }] }));
    await expect(listProfessionals()).resolves.toEqual([{ id: "membro-1", name: "Lucas Pereira" }]);
    expect(mockedApi.get).toHaveBeenCalledTimes(1);
    expect(mockedApi.get.mock.calls[0]![0]).toBe("/api/appointments/professionals");
  });

  it("P-E6-c: um agendamento pelo id (GET /api/appointments/:id)", async () => {
    const appointment = makeAppointment();
    mockedApi.get.mockResolvedValue(ok({ appointment }));
    await expect(getAppointment(appointment.id)).resolves.toEqual(appointment);
    expect(mockedApi.get.mock.calls[0]![0]).toBe(`/api/appointments/${appointment.id}`);
  });

  it("P-E6-b: ligar a oportunidade manda a versão e a chave de repetição", async () => {
    const appointment = makeAppointment({ opportunityId: "opp-1", version: 3 });
    mockedApi.post.mockResolvedValue(ok({ appointment, replayed: false }));
    const body = { opportunityId: "opp-1", expectedVersion: 2, idempotencyKey: "agenda-oportunidade-0123456789" };
    await expect(linkAppointmentOpportunity(appointment.id, body)).resolves.toEqual({ appointment, replayed: false });
    expect(mockedApi.post.mock.calls[0]![0]).toBe(`/api/appointments/${appointment.id}/opportunity`);
    expect(mockedApi.post.mock.calls[0]![1]).toEqual(body);
    expect(mockedApi.post.mock.calls[0]![2]).toMatchObject({ idempotencyKey: body.idempotencyKey });
  });

  it("G-33: sem chave de cache sem uso (a busca de cliente é a de Vendas)", () => {
    expect(Object.keys(appointmentKeys)).not.toContain("customers");
  });
});

/** F5-E6 — datas da agenda sempre no horário de Brasília (UTC−3), não no do aparelho. */
describe("datas da agenda no horário de Brasília (F5-E6)", () => {
  it("instante → hora e dia de Brasília, inclusive perto da meia-noite", () => {
    expect(timeBr("2026-12-15T12:00:00.000Z", "America/Sao_Paulo")).toBe("09:00");
    expect(dayOf("2026-12-16T02:30:00.000Z", "America/Sao_Paulo")).toBe("2026-12-15");
    expect(timeBr("2026-12-16T02:30:00.000Z", "America/Sao_Paulo")).toBe("23:30");
  });

  it("campo de data e hora lido como Brasília → instante, e o caminho de volta", () => {
    expect(brLocalToIso("2026-12-31T08:00", "America/Sao_Paulo")).toBe("2026-12-31T11:00:00.000Z");
    expect(isoToBrLocal("2026-12-31T11:00:00.000Z", "America/Sao_Paulo")).toBe("2026-12-31T08:00");
    expect(brLocalToIso("2026-12-31T25:00", "America/Sao_Paulo")).toBeNull();
    expect(brLocalToIso("", "America/Sao_Paulo")).toBeNull();
  });

  it("semana de domingo a sábado e nomes dos dias", () => {
    expect(weekOf("2026-12-15")).toEqual(["2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19"]);
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(dayLabel("2026-12-15")).toBe("ter, 15/12");
    expect(longDayLabel("2026-12-15")).toBe("Terça-feira, 15/12/2026");
  });

  it("hora do expediente: 08:30 = 510 minutos; 24:00 vale como fim do dia", () => {
    expect(timeToMinute("08:30")).toBe(510);
    expect(timeToMinute("24:00")).toBe(1440);
    expect(timeToMinute("8:30")).toBeNull();
    expect(timeToMinute("10:75")).toBeNull();
  });

  it("conflito do servidor dito com o nome e o horário de Brasília", () => {
    expect(conflictText("Lucas", { startsAt: "2026-12-15T12:00:00.000Z", endsAt: "2026-12-15T13:00:00.000Z" }, "America/Sao_Paulo")).toBe("Lucas já tem atendimento das 09:00 às 10:00.");
    expect(conflictText("Lucas", { startsAt: "2026-12-15T23:00:00.000Z", endsAt: "2026-12-16T04:00:00.000Z" }, "America/Sao_Paulo")).toBe("Lucas já tem atendimento das 20:00 às 16/12/2026 01:00.");
    expect(conflictText("Lucas", null, "America/Sao_Paulo")).toBe("Lucas já tem atendimento neste horário.");
  });

  it("(asserção mantida do teste antigo) o campo datetime-local genérico continua mostrando o instante na hora do aparelho", () => {
    const instant = new Date("2026-08-13T21:00:00.000Z");
    const pad = (value: number) => String(value).padStart(2, "0");
    expect(toLocalDateTimeInput(instant.toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(
      `${instant.getFullYear()}-${pad(instant.getMonth() + 1)}-${pad(instant.getDate())}T${pad(instant.getHours())}:${pad(instant.getMinutes())}`,
    );
  });
});
