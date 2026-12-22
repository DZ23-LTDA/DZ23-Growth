import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";

import { AvailabilityPicker } from "./AvailabilityPicker";
import { LUCAS, TODAY, br, installAgendaFake, newAgendaFake, renderAgenda, slotKey, type AgendaApiMock, type AgendaFake } from "./test-utils";

/**
 * G-32 (correção da onda 8, Lote D) — o motivo da recusa do servidor (conflito) fica visível enquanto existir, mesmo quando o
 * horário recusado some da lista depois de "Ver os horários livres de novo"; `disabled` vale também para os botões de recarregar.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mockedApi = api as unknown as AgendaApiMock;
let fake: AgendaFake;

const CONFLICT = { message: "Lucas Pereira já tem atendimento das 10:00 às 11:00. Escolha outro horário livre." };
const availabilityCalls = () => fake.calls.filter((call) => call.path === "/api/appointments/availability");

beforeEach(() => {
  vi.clearAllMocks();
  fake = newAgendaFake();
  installAgendaFake(mockedApi, fake);
});

describe("AvailabilityPicker: o conflito não some com a recarga (G-32)", () => {
  it("o horário recusado sai da lista na recarga e a mensagem continua", async () => {
    const user = userEvent.setup();
    renderAgenda(<AvailabilityPicker professionalMemberId={LUCAS} date={TODAY} durationMin={60} value={br(TODAY, "10:00")} onChange={vi.fn()} problem={CONFLICT} />);
    const area = await screen.findByRole("region", { name: "Horários livres" });
    expect(await within(area).findByRole("button", { name: "10:00 às 11:00" })).toHaveAttribute("aria-pressed", "true");
    expect(within(area).getByRole("alert")).toHaveTextContent(CONFLICT.message);

    // Outra pessoa ocupou o horário: o servidor não o devolve mais.
    fake.slots.set(slotKey(LUCAS, TODAY, 60), [{ startsAt: br(TODAY, "15:00"), endsAt: br(TODAY, "16:00") }]);
    await user.click(within(area).getByRole("button", { name: "Ver os horários livres de novo" }));
    await waitFor(() => expect(within(area).queryByRole("button", { name: "10:00 às 11:00" })).toBeNull());
    expect(within(area).getByRole("button", { name: "15:00 às 16:00" })).toBeInTheDocument();
    expect(within(area).getByRole("alert")).toHaveTextContent(CONFLICT.message);
    expect(within(area).getByRole("button", { name: "Ver os horários livres de novo" })).toBeInTheDocument();
  });

  it("sem nenhum horário livre depois da recarga, a mensagem continua", async () => {
    const user = userEvent.setup();
    renderAgenda(<AvailabilityPicker professionalMemberId={LUCAS} date={TODAY} durationMin={60} value={br(TODAY, "10:00")} onChange={vi.fn()} problem={CONFLICT} />);
    const area = await screen.findByRole("region", { name: "Horários livres" });
    await within(area).findByRole("button", { name: "10:00 às 11:00" });
    fake.slots.set(slotKey(LUCAS, TODAY, 60), []);
    await user.click(within(area).getByRole("button", { name: "Ver os horários livres de novo" }));
    expect(await within(area).findByText(/Nenhum horário livre neste dia/u)).toBeInTheDocument();
    expect(within(area).getByRole("alert")).toHaveTextContent(CONFLICT.message);
  });

  it("disabled vale para os botões de recarregar (em andamento não pede de novo)", async () => {
    renderAgenda(<AvailabilityPicker professionalMemberId={LUCAS} date={TODAY} durationMin={60} value={br(TODAY, "10:00")} onChange={vi.fn()} problem={CONFLICT} disabled />);
    const area = await screen.findByRole("region", { name: "Horários livres" });
    await within(area).findByRole("button", { name: "10:00 às 11:00" });
    expect(within(area).getByRole("button", { name: "Ver os horários livres de novo" })).toBeDisabled();
    expect(availabilityCalls()).toHaveLength(1);
  });

  it("erro ao carregar: 'Tentar de novo' também respeita disabled", async () => {
    fake.forced.set("GET /api/appointments/availability", () => { throw new Error("falha SINTETICA"); });
    renderAgenda(<AvailabilityPicker professionalMemberId={LUCAS} date={TODAY} durationMin={60} value={null} onChange={vi.fn()} disabled />);
    const area = await screen.findByRole("region", { name: "Horários livres" });
    expect(await within(area).findByRole("button", { name: "Tentar de novo" })).toBeDisabled();
  });
});
