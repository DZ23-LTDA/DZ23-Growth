/**
 * F5-E6 — apoio dos testes da agenda: dados SINTETICOS e um "servidor" falso por caminho (`/api/appointments*`, inclusive a
 * lista de profissionais da própria agenda, e pessoas). A lista de técnicos das OS não existe aqui: a agenda não a chama. Os testes trocam `@/lib/api` por `vi.fn()` e ligam `installAgendaFake` nele. Os horários livres são os do servidor
 * falso — o teste confere que a tela mostra exatamente esses e nenhum outro.
 *
 * Relógio: 15/12/2026 (terça-feira) às 09:00 de Brasília (`NOW`). Horário de Brasília = UTC−3.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { createElement, type ReactElement } from "react";
import { MemoryRouter } from "react-router";
import type { Mock } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { financeSettingsKeys } from "@/features/finance-settings/keys";
import { CompanyZoneProvider } from "@/providers/CompanyZoneProvider";
import { apiError, ok } from "@/test/parties";
import type { User } from "@/types/auth";
import type { Tenant } from "@/types/tenant";

import type { Appointment, AvailabilitySlot, TimeOff, WorkingHours } from "./api";

export const NOW = "2026-12-15T12:00:00.000Z";
export const TODAY = "2026-12-15";
export const LUCAS = "membro-tecnico-lucas";
export const LUCAS_NAME = "Lucas Pereira";
export const ANA = "membro-tecnica-ana";
export const ANA_NAME = "Ana Ribeiro";
export const ORDER_ID = "aaaaaaaa-0000-4000-8000-000000000001";
export const CUSTOMER_ID = "cccccccc-0000-4000-8000-000000000001";
export const APPOINTMENT_LUCAS = "abababab-0000-4000-8000-000000000001";
export const APPOINTMENT_ANA = "abababab-0000-4000-8000-000000000002";
export const TIME_OFF_ID = "fefefefe-0000-4000-8000-000000000001";

/** Pessoa logada (o id é o mesmo do profissional na agenda). */
export function agendaUser(id: string, name: string): User {
  return { id, name, email: `${id}@exemplo.test`, role: "manager", permissions: [] };
}

/** Instante de Brasília (UTC−3) a partir de "2026-12-15" e "09:00". */
export const br = (date: string, time: string): string => new Date(`${date}T${time}:00-03:00`).toISOString();

export function makeAppointment(overrides: Partial<Appointment> = {}): Appointment {
  return {
    id: APPOINTMENT_LUCAS,
    professionalMemberId: LUCAS,
    customerPartyId: null,
    serviceOrderId: ORDER_ID,
    businessUnitId: null,
    startsAt: br(TODAY, "09:00"),
    endsAt: br(TODAY, "10:00"),
    durationMin: 60,
    status: "agendado",
    type: "servico",
    title: "Instalação do roteador (SINTETICO)",
    notes: null,
    opportunityId: null,
    outsideWorkingHours: false,
    version: 2,
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    ...overrides,
  };
}

export function anaAppointment(overrides: Partial<Appointment> = {}): Appointment {
  return makeAppointment({
    id: APPOINTMENT_ANA, professionalMemberId: ANA, serviceOrderId: null, customerPartyId: CUSTOMER_ID, type: "visita",
    title: "Visita técnica (SINTETICO)", startsAt: br(TODAY, "14:00"), endsAt: br(TODAY, "15:00"), version: 1, ...overrides,
  });
}

export interface AgendaFake {
  appointments: Appointment[];
  professionals: Array<{ id: string; name: string }>;
  /** Horários livres por "membro|dia|duração"; sem entrada, nenhum horário livre. */
  slots: Map<string, AvailabilitySlot[]>;
  workingHours: Map<string, WorkingHours>;
  timeOff: TimeOff[];
  parties: Map<string, { name: string; phone: string | null }>;
  calls: Array<{ method: string; path: string; query?: Record<string, unknown> }>;
  bodies: Array<{ method: string; path: string; body: unknown; options?: unknown }>;
  /** Respostas forçadas por "MÉTODO caminho": devolver o valor ou lançar. */
  forced: Map<string, () => unknown>;
}

export const slotKey = (member: string, date: string, duration: number) => `${member}|${date}|${duration}`;

export function newAgendaFake(partial: Partial<AgendaFake> = {}): AgendaFake {
  return {
    appointments: partial.appointments ?? [makeAppointment(), anaAppointment()],
    professionals: partial.professionals ?? [{ id: ANA, name: ANA_NAME }, { id: LUCAS, name: LUCAS_NAME }],
    slots: partial.slots ?? new Map([
      [slotKey(LUCAS, TODAY, 60), [
        { startsAt: br(TODAY, "10:00"), endsAt: br(TODAY, "11:00") },
        { startsAt: br(TODAY, "11:00"), endsAt: br(TODAY, "12:00") },
        { startsAt: br(TODAY, "15:00"), endsAt: br(TODAY, "16:00") },
      ]],
      [slotKey(ANA, TODAY, 60), [{ startsAt: br(TODAY, "09:00"), endsAt: br(TODAY, "10:00") }]],
    ]),
    workingHours: partial.workingHours ?? new Map([
      [LUCAS, { professionalMemberId: LUCAS, timeZone: "America/Sao_Paulo", configured: true, intervals: [{ weekday: 1, startMinute: 480, endMinute: 1080 }] }],
    ]),
    timeOff: partial.timeOff ?? [{ id: TIME_OFF_ID, professionalMemberId: LUCAS, startsAt: br("2026-12-24", "00:00"), endsAt: br("2026-12-26", "00:00"), reason: "Natal (SINTETICO)" }],
    parties: partial.parties ?? new Map([[CUSTOMER_ID, { name: "Maria Souza", phone: "+5561999990000" }]]),
    calls: [],
    bodies: [],
    forced: new Map(),
  };
}

type Handler = (path: string, arg?: unknown, options?: unknown) => unknown;
export type AgendaApiMock = Record<"get" | "post" | "put" | "patch" | "delete", Mock<(path: string, ...rest: unknown[]) => Promise<unknown>>>;

const overlaps = (a: { startsAt: string; endsAt: string }, from: string, to: string) => a.startsAt < to && a.endsAt > from;

/** Liga os `vi.fn()` do `api` falso ao servidor da agenda. */
export function installAgendaFake(mockedApi: AgendaApiMock, fake: AgendaFake): void {
  const appointmentOf = (path: string): Appointment => {
    const id = /\/api\/appointments\/([^/]+)/u.exec(path)?.[1] ?? "";
    const found = fake.appointments.find((item) => item.id === id);
    if (!found) throw apiError(404, "APPOINTMENT_NOT_FOUND", "Agendamento não encontrado nesta empresa.");
    return found;
  };
  const replace = (next: Appointment) => {
    fake.appointments = fake.appointments.map((item) => (item.id === next.id ? next : item));
    return next;
  };
  const get: Handler = (path, arg) => {
    const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
    fake.calls.push({ method: "GET", path, ...(query ? { query } : {}) });
    const forced = fake.forced.get(`GET ${path}`);
    if (forced) return forced();
    if (path === "/api/appointments") {
      const from = String(query?.from);
      const to = String(query?.to);
      const rows = fake.appointments.filter((item) => overlaps(item, from, to) && (!query?.professionalMemberId || item.professionalMemberId === query.professionalMemberId));
      return ok({ appointments: rows });
    }
    if (path === "/api/appointments/availability") {
      const member = String(query?.professionalMemberId);
      const date = String(query?.date);
      const duration = Number(query?.durationMin);
      return ok({ availability: { professionalMemberId: member, date, timeZone: "America/Sao_Paulo", durationMin: duration, workingHoursConfigured: true, slots: fake.slots.get(slotKey(member, date, duration)) ?? [] } });
    }
    const hours = /^\/api\/appointments\/professionals\/([^/]+)\/working-hours$/u.exec(path);
    if (hours) {
      const member = decodeURIComponent(hours[1]!);
      return ok({ workingHours: fake.workingHours.get(member) ?? { professionalMemberId: member, timeZone: "America/Sao_Paulo", configured: false, intervals: [] } });
    }
    const off = /^\/api\/appointments\/professionals\/([^/]+)\/time-off$/u.exec(path);
    if (off) {
      const member = decodeURIComponent(off[1]!);
      return ok({ timeOff: fake.timeOff.filter((item) => item.professionalMemberId === member) });
    }
    // Contrato do Lote A (P-E6-a): a agenda tem a própria lista de profissionais (`calendar.view`), só id e nome.
    if (path === "/api/appointments/professionals") return ok({ items: fake.professionals });
    if (/^\/api\/appointments\/[^/]+$/u.test(path)) return ok({ appointment: appointmentOf(path) });
    const party = /^\/api\/parties\/([^/]+)$/u.exec(path);
    if (party) {
      const found = fake.parties.get(decodeURIComponent(party[1]!));
      if (!found) throw apiError(404, "PARTY_NOT_FOUND", "Cadastro não encontrado.");
      return ok({ id: party[1], ...found });
    }
    if (path === "/api/parties") return ok({ items: [...fake.parties].map(([id, item]) => ({ id, name: item.name })), total: fake.parties.size });
    throw new Error(`GET inesperado: ${path}`);
  };
  const post: Handler = (path, body, options) => {
    fake.bodies.push({ method: "POST", path, body, options });
    const forced = fake.forced.get(`POST ${path}`);
    if (forced) return forced();
    const input = body as Record<string, unknown>;
    if (path === "/api/appointments") {
      const created = makeAppointment({
        id: "abababab-0000-4000-8000-0000000000aa", professionalMemberId: String(input.professionalMemberId), startsAt: String(input.startsAt),
        endsAt: new Date(Date.parse(String(input.startsAt)) + Number(input.durationMin) * 60_000).toISOString(), durationMin: Number(input.durationMin),
        title: String(input.title), type: input.type as Appointment["type"], serviceOrderId: (input.serviceOrderId as string | undefined) ?? null, version: 1,
      });
      fake.appointments = [...fake.appointments, created];
      return ok({ appointment: created, replayed: false });
    }
    if (/\/reschedule$/u.test(path)) {
      const current = appointmentOf(path);
      if (input.expectedVersion !== current.version) throw apiError(409, "APPOINTMENT_CONCURRENT_UPDATE", "Outra pessoa alterou este agendamento agora há pouco. Atualize a agenda e refaça a alteração.");
      const startsAt = String(input.startsAt);
      return ok({ appointment: replace({ ...current, startsAt, endsAt: new Date(Date.parse(startsAt) + Number(input.durationMin) * 60_000).toISOString(), version: current.version + 1 }), replayed: false });
    }
    if (/\/status$/u.test(path)) {
      const current = appointmentOf(path);
      return ok({ appointment: replace({ ...current, status: input.status as Appointment["status"], version: current.version + 1 }), replayed: false });
    }
    // Contrato do Lote A (P-E6-b): a mesma oportunidade repetida é o mesmo resultado; outra é 409.
    if (/\/opportunity$/u.test(path)) {
      const current = appointmentOf(path);
      const opportunityId = String(input.opportunityId);
      if (current.opportunityId === opportunityId) return ok({ appointment: current, replayed: true });
      if (current.opportunityId !== null) throw apiError(409, "APPOINTMENT_OPPORTUNITY_LINKED", "Este agendamento já está ligado a outra oportunidade.");
      if (input.expectedVersion !== current.version) throw apiError(409, "APPOINTMENT_CONCURRENT_UPDATE", "Outra pessoa alterou este agendamento agora há pouco. Atualize a agenda e refaça a alteração.");
      return ok({ appointment: replace({ ...current, opportunityId, version: current.version + 1 }), replayed: false });
    }
    const off = /^\/api\/appointments\/professionals\/([^/]+)\/time-off$/u.exec(path);
    if (off) {
      const created: TimeOff = { id: "fefefefe-0000-4000-8000-0000000000aa", professionalMemberId: decodeURIComponent(off[1]!), startsAt: String(input.startsAt), endsAt: String(input.endsAt), reason: (input.reason as string | undefined) ?? null };
      fake.timeOff = [...fake.timeOff, created];
      return ok({ timeOff: created, replayed: false });
    }
    throw new Error(`POST inesperado: ${path}`);
  };
  const put: Handler = (path, body) => {
    fake.bodies.push({ method: "PUT", path, body });
    const forced = fake.forced.get(`PUT ${path}`);
    if (forced) return forced();
    const hours = /^\/api\/appointments\/professionals\/([^/]+)\/working-hours$/u.exec(path);
    if (hours) {
      const member = decodeURIComponent(hours[1]!);
      const input = body as { intervals: WorkingHours["intervals"] };
      const next: WorkingHours = { professionalMemberId: member, timeZone: "America/Sao_Paulo", configured: input.intervals.length > 0, intervals: input.intervals };
      fake.workingHours.set(member, next);
      return ok({ workingHours: next });
    }
    throw new Error(`PUT inesperado: ${path}`);
  };
  const remove: Handler = (path) => {
    fake.bodies.push({ method: "DELETE", path, body: null });
    const forced = fake.forced.get(`DELETE ${path}`);
    if (forced) return forced();
    const id = /^\/api\/appointments\/time-off\/([^/]+)$/u.exec(path)?.[1];
    const found = fake.timeOff.find((item) => item.id === id);
    if (!found) throw apiError(404, "APPOINTMENT_TIME_OFF_NOT_FOUND", "Folga não encontrada nesta empresa.");
    fake.timeOff = fake.timeOff.filter((item) => item.id !== id);
    return ok({ timeOff: found });
  };
  const patch: Handler = (path) => {
    throw new Error(`PATCH inesperado: ${path}`);
  };
  const wiring = { get, post, put, patch, delete: remove };
  for (const method of ["get", "post", "put", "patch", "delete"] as const) {
    mockedApi[method].mockImplementation(async (path: string, arg?: unknown, options?: unknown) => wiring[method](path, arg, options));
  }
}

const TENANT = {
  company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;
const tenantValue: TenantContextValue = { tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined };

/** Monta com React Query (sem nova tentativa), empresa A (fuso já lido; padrão São Paulo) e roteador de memória. */
export function renderAgenda(ui: ReactElement, url = "/dashboard/agenda", options: { timeZone?: string | null } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const timeZone = options.timeZone === undefined ? "America/Sao_Paulo" : options.timeZone;
  if (timeZone !== null) client.setQueryData(financeSettingsKeys.timezone("empresa-a"), { businessTimezone: timeZone });
  const view = render(
    createElement(QueryClientProvider, { client },
      createElement(TenantContext.Provider, { value: tenantValue },
        createElement(CompanyZoneProvider, null,
          createElement(MemoryRouter, { initialEntries: [url] }, ui)))),
  );
  return { client, ...view };
}
